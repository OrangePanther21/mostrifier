import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import { ChannelRegistry } from '../src/channels/registry.js';
import { ConfigStore } from '../src/config/store.js';
import { MockMostroMonitor } from '../src/nostr/mockMonitor.js';
import { PriceService } from '../src/pricing/priceService.js';
import { DailySummaryScheduler } from '../src/scheduler/dailySummary.js';
import { AppDatabase } from '../src/storage/db.js';
import { OrderRepository } from '../src/storage/orderRepo.js';
import { StatsRepository } from '../src/storage/statsRepo.js';
import { WebServer } from '../src/web/server.js';

describe('Web Server API Integration', () => {
  let db: AppDatabase;
  let webServer: WebServer;
  let monitor: MockMostroMonitor;
  const port = 18765;
  const baseUrl = `http://127.0.0.1:${port}`;
  const authToken = 'test-web-auth-token-32-characters';
  const authorization = `Basic ${Buffer.from(`mostrifier:${authToken}`).toString('base64')}`;
  const apiFetch = (path: string, options: RequestInit = {}) =>
    fetch(`${baseUrl}${path}`, {
      ...options,
      headers: { Authorization: authorization, ...(options.headers || {}) }
    });

  beforeAll(async () => {
    db = new AppDatabase(':memory:');
    const configStore = new ConfigStore(db);
    const orderRepo = new OrderRepository(db);
    const statsRepo = new StatsRepository(db);
    const channels = new ChannelRegistry();
    const priceService = new PriceService();
    monitor = new MockMostroMonitor(orderRepo, statsRepo);
    const summaryScheduler = new DailySummaryScheduler(
      configStore,
      orderRepo,
      statsRepo,
      channels,
      priceService
    );

    await monitor.start();
    webServer = new WebServer({
      configStore,
      orderRepo,
      statsRepo,
      channels,
      monitor,
      priceService,
      summaryScheduler,
      host: '127.0.0.1',
      port,
      authToken
    });
    await webServer.start();
  });

  afterAll(async () => {
    await monitor.stop();
    await webServer.stop();
    db.close();
  });

  it('serves /api/health, /api/status, /api/nodes, and /api/config', async () => {
    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    expect(health.status).toBe('ok');
    expect(health.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(health.relaysConnected).toBeUndefined();
    expect(db.getSchemaVersion()).toBe(2);

    const nodes = await (await apiFetch('/api/nodes')).json();
    expect(nodes.length).toBeGreaterThanOrEqual(2);

    const status = await (await apiFetch('/api/status')).json();
    expect(status.botEnabled).toBe(false);
    expect(status.counts.discoveredNodes).toBeGreaterThanOrEqual(2);
  });

  it('updates config via PATCH /api/config and toggles bot via POST /api/bot/toggle', async () => {
    const patchRes = await apiFetch('/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reconcileIntervalMinutes: 10,
        orderLinkTemplate: 'https://example.org/order/{orderId}'
      })
    });
    expect(patchRes.status).toBe(200);
    const patched = await patchRes.json();
    expect(patched.config.reconcileIntervalMinutes).toBe(10);
    expect(patched.config.orderLinkTemplate).toBe('https://example.org/order/{orderId}');

    const toggleRes = await apiFetch('/api/bot/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true })
    });
    const toggled = await toggleRes.json();
    expect(toggled.botEnabled).toBe(true);
  });

  it('renders a daily summary preview via POST /api/summary/preview', async () => {
    const res = await apiFetch('/api/summary/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'ES', currencies: ['EUR'] })
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.whatsappText).toContain('Resumen Diario Mostro');
    expect(data.telegramHtml).toContain('<b>Resumen Diario Mostro');
  });

  it('requires authentication and rejects unrecognized Host headers', async () => {
    const unauthenticated = await fetch(`${baseUrl}/api/config`);
    expect(unauthenticated.status).toBe(401);

    const reboundStatus = await new Promise<number>((resolve, reject) => {
      const request = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/config',
          headers: { Authorization: authorization, Host: 'attacker.example:12598' }
        },
        (response) => {
          response.resume();
          response.on('end', () => resolve(response.statusCode || 0));
        }
      );
      request.on('error', reject);
      request.end();
    });
    expect(reboundStatus).toBe(421);

    const response = await apiFetch('/api/config');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });

  it('rejects cross-site and form-compatible mutations even with credentials', async () => {
    const crossSite = await apiFetch('/api/maintenance/clear-orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://attacker.example',
        'Sec-Fetch-Site': 'cross-site'
      },
      body: ''
    });
    expect(crossSite.status).toBe(403);

    const mixedCase = await apiFetch('/API/maintenance/clear-orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://attacker.example',
        'Sec-Fetch-Site': 'cross-site'
      },
      body: ''
    });
    expect(mixedCase.status).toBe(403);

    const formPost = await apiFetch('/api/channels/whatsapp/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: ''
    });
    expect(formPost.status).toBe(415);

    const emptyToggle = await apiFetch('/api/bot/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    expect(emptyToggle.status).toBe(400);
  });

  it('accepts same-origin JSON and never returns full or partial Telegram tokens', async () => {
    const token = '123456789:abcdefghijklmnopqrstuvwxyz123456789';
    const updated = await apiFetch('/api/config', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
        'Sec-Fetch-Site': 'same-origin'
      },
      body: JSON.stringify({ channels: { telegram: { enabled: false, botToken: token } } })
    });
    expect(updated.status).toBe(200);

    const config = await (await apiFetch('/api/config')).json();
    expect(config.channels.telegram.hasBotToken).toBe(true);
    expect(config.channels.telegram.botToken).toBeUndefined();
    expect(config.channels.telegram.botTokenMasked).toBeUndefined();
    expect(JSON.stringify(config)).not.toContain(token);
  });

  it('preserves saved summary settings when preview fields are omitted', async () => {
    const saved = await apiFetch('/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dailySummary: {
          closingMode: 'fixed',
          closingMessage: 'Preserve this closing message',
          sections: { btcPrice: false }
        }
      })
    });
    expect(saved.status).toBe(200);

    const preview = await apiFetch('/api/summary/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dailySummary: { enabled: true, sections: { offerStats: false } } })
    });
    expect(preview.status).toBe(200);
    const data = await preview.json();
    expect(data.whatsappText).toContain('Preserve this closing message');
    expect(data.whatsappText).not.toContain('BTC Price');
  });

  it('bounds preview currencies and rejects invalid link schemes', async () => {
    const preview = await apiFetch('/api/summary/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currencies: Array.from({ length: 11 }, (_, i) => `C${i}`) })
    });
    expect(preview.status).toBe(400);

    const patch = await apiFetch('/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderLinkTemplate: 'javascript:alert(1)' })
    });
    expect(patch.status).toBe(400);

    const badRelays = await apiFetch('/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relays: 'wss://relay.example.com' })
    });
    expect(badRelays.status).toBe(400);
  });

  it('allows loopback /api/health even when WEB_ALLOWED_HOSTS omits 127.0.0.1', async () => {
    const customPort = 18766;
    const customDb = new AppDatabase(':memory:');
    const customConfigStore = new ConfigStore(customDb);
    const customOrderRepo = new OrderRepository(customDb);
    const customStatsRepo = new StatsRepository(customDb);
    const customChannels = new ChannelRegistry();
    const customPriceService = new PriceService();
    const customMonitor = new MockMostroMonitor(customOrderRepo, customStatsRepo);
    const customSummary = new DailySummaryScheduler(
      customConfigStore,
      customOrderRepo,
      customStatsRepo,
      customChannels,
      customPriceService
    );
    const customServer = new WebServer({
      configStore: customConfigStore,
      orderRepo: customOrderRepo,
      statsRepo: customStatsRepo,
      channels: customChannels,
      monitor: customMonitor,
      priceService: customPriceService,
      summaryScheduler: customSummary,
      host: '127.0.0.1',
      port: customPort,
      authToken,
      allowedHosts: ['mostrifier.example.onion']
    });
    await customServer.start();
    try {
      const health = await fetch(`http://127.0.0.1:${customPort}/api/health`);
      expect(health.status).toBe(200);

      const apiBlocked = await fetch(`http://127.0.0.1:${customPort}/api/config`, {
        headers: { Authorization: authorization }
      });
      expect(apiBlocked.status).toBe(421);
    } finally {
      await customServer.stop();
      customDb.close();
    }
  });

  it('bounds shutdown when an HTTP handler is stuck', async () => {
    vi.spyOn(monitor, 'reconcileNow').mockImplementation(() => new Promise<void>(() => {}));
    const request = apiFetch('/api/reconcile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    }).catch((err) => err as Error);
    await vi.waitFor(() => expect(monitor.reconcileNow).toHaveBeenCalledTimes(1));

    const started = Date.now();
    await webServer.stop();
    expect(Date.now() - started).toBeLessThan(3500);
    expect(await request).toBeInstanceOf(Error);
  });
});
