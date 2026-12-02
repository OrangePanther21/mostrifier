import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
      port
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
    expect(health.relaysConnected).toBe(1);
    expect(db.getSchemaVersion()).toBe(1);

    const nodes = await (await fetch(`${baseUrl}/api/nodes`)).json();
    expect(nodes.length).toBeGreaterThanOrEqual(2);

    const status = await (await fetch(`${baseUrl}/api/status`)).json();
    expect(status.botEnabled).toBe(false);
    expect(status.counts.discoveredNodes).toBeGreaterThanOrEqual(2);
  });

  it('updates config via PATCH /api/config and toggles bot via POST /api/bot/toggle', async () => {
    const patchRes = await fetch(`${baseUrl}/api/config`, {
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

    const toggleRes = await fetch(`${baseUrl}/api/bot/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true })
    });
    const toggled = await toggleRes.json();
    expect(toggled.botEnabled).toBe(true);
  });

  it('renders a daily summary preview via POST /api/summary/preview', async () => {
    const res = await fetch(`${baseUrl}/api/summary/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'ES', currencies: ['EUR'] })
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.whatsappText).toContain('Resumen Diario Mostro');
    expect(data.telegramHtml).toContain('<b>Resumen Diario Mostro');
  });
});
