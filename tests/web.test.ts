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
  let configStore: ConfigStore;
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
    configStore = new ConfigStore(db);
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
    expect(db.getSchemaVersion()).toBe(4);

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
      body: JSON.stringify({
        language: 'ES',
        currencies: ['EUR'],
        dailySummary: { premiumSource: 'completed_only' }
      })
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.whatsappText).toContain('Resumen Diario Mostro');
    expect(data.telegramHtml).toContain('<b>Resumen Diario Mostro');
  });

  it('requires authentication and rejects unrecognized Host headers', async () => {
    const unauthenticated = await fetch(`${baseUrl}/api/config`);
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get('www-authenticate')).toBeNull();

    const loginPage = await fetch(`${baseUrl}/`);
    expect(loginPage.status).toBe(200);
    expect(await loginPage.text()).toContain('id="auth-form"');

    const sessionBefore = await (await fetch(`${baseUrl}/api/auth/session`)).json();
    expect(sessionBefore.authenticated).toBe(false);

    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'wrong-token' })
    });
    expect(badLogin.status).toBe(401);

    const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: authToken })
    });
    expect(goodLogin.status).toBe(200);
    const setCookie = goodLogin.headers.get('set-cookie') || '';
    expect(setCookie).toContain('mostrifier_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');

    const cookiePair = setCookie.split(';')[0];
    const cookieAuthed = await fetch(`${baseUrl}/api/config`, {
      headers: { Cookie: cookiePair }
    });
    expect(cookieAuthed.status).toBe(200);

    // Env-managed WEB_AUTH_TOKEN cannot be changed via UI
    const blockedChange = await fetch(`${baseUrl}/api/auth/password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair },
      body: JSON.stringify({
        currentPassword: authToken,
        newPassword: 'NewStrongPassword!99',
        confirmPassword: 'NewStrongPassword!99'
      })
    });
    expect(blockedChange.status).toBe(403);

    const logout = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair },
      body: '{}'
    });
    expect(logout.status).toBe(200);

    const afterLogout = await fetch(`${baseUrl}/api/config`, {
      headers: { Cookie: cookiePair }
    });
    expect(afterLogout.status).toBe(401);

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

  it('supports first-run password setup, login, and password rotation in SQLite when WEB_AUTH_TOKEN is unset', async () => {
    const setupPort = 18767;
    const setupBaseUrl = `http://127.0.0.1:${setupPort}`;
    const setupDb = new AppDatabase(':memory:');
    const setupConfigStore = new ConfigStore(setupDb);
    const setupOrderRepo = new OrderRepository(setupDb);
    const setupStatsRepo = new StatsRepository(setupDb);
    const setupChannels = new ChannelRegistry();
    const setupPriceService = new PriceService();
    const setupMonitor = new MockMostroMonitor(setupOrderRepo, setupStatsRepo);
    const setupSummary = new DailySummaryScheduler(
      setupConfigStore,
      setupOrderRepo,
      setupStatsRepo,
      setupChannels,
      setupPriceService
    );

    const setupServer = new WebServer({
      configStore: setupConfigStore,
      orderRepo: setupOrderRepo,
      statsRepo: setupStatsRepo,
      channels: setupChannels,
      monitor: setupMonitor,
      priceService: setupPriceService,
      summaryScheduler: setupSummary,
      host: '127.0.0.1',
      port: setupPort,
      authToken: ''
    });
    await setupServer.start();
    try {
      const initialSession = await (await fetch(`${setupBaseUrl}/api/auth/session`)).json();
      expect(initialSession.authenticated).toBe(false);
      expect(initialSession.setupRequired).toBe(true);
      expect(initialSession.canChangePassword).toBe(true);

      // Protected endpoints remain closed before setup
      expect((await fetch(`${setupBaseUrl}/api/config`)).status).toBe(401);

      // Weak password rejected
      const weak = await fetch(`${setupBaseUrl}/api/auth/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'short', confirmPassword: 'short' })
      });
      expect(weak.status).toBe(400);

      // Mismatch rejected
      const mismatch = await fetch(`${setupBaseUrl}/api/auth/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'StrongPassword!123', confirmPassword: 'DifferentPassword!123' })
      });
      expect(mismatch.status).toBe(400);

      // Valid setup succeeds and issues a session cookie
      const firstPassword = 'StrongPassword!123';
      const setupRes = await fetch(`${setupBaseUrl}/api/auth/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: firstPassword, confirmPassword: firstPassword })
      });
      expect(setupRes.status).toBe(200);
      const firstCookie = (setupRes.headers.get('set-cookie') || '').split(';')[0];
      expect(firstCookie).toContain('mostrifier_session=');

      // Repeat setup is permanently blocked
      const repeatSetup = await fetch(`${setupBaseUrl}/api/auth/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'AnotherPassword!456', confirmPassword: 'AnotherPassword!456' })
      });
      expect(repeatSetup.status).toBe(409);

      // Second browser logs in with the created password
      const secondLogin = await fetch(`${setupBaseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: firstPassword })
      });
      expect(secondLogin.status).toBe(200);
      const secondCookie = (secondLogin.headers.get('set-cookie') || '').split(';')[0];

      // Change password from first browser: rotates cookie and invalidates other sessions
      const secondPassword = 'EvenStrongerPass#987';
      const wrongCurrent = await fetch(`${setupBaseUrl}/api/auth/password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: firstCookie },
        body: JSON.stringify({
          currentPassword: 'WrongPassword!123',
          newPassword: secondPassword,
          confirmPassword: secondPassword
        })
      });
      expect(wrongCurrent.status).toBe(401);

      const changed = await fetch(`${setupBaseUrl}/api/auth/password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: firstCookie },
        body: JSON.stringify({
          currentPassword: firstPassword,
          newPassword: secondPassword,
          confirmPassword: secondPassword
        })
      });
      expect(changed.status).toBe(200);
      const rotatedCookie = (changed.headers.get('set-cookie') || '').split(';')[0];

      // Rotated cookie works; previous cookies from both browsers are invalidated
      expect((await fetch(`${setupBaseUrl}/api/config`, { headers: { Cookie: rotatedCookie } })).status).toBe(200);
      expect((await fetch(`${setupBaseUrl}/api/config`, { headers: { Cookie: firstCookie } })).status).toBe(401);
      expect((await fetch(`${setupBaseUrl}/api/config`, { headers: { Cookie: secondCookie } })).status).toBe(401);

      // Old password rejected, new password accepted
      const oldLogin = await fetch(`${setupBaseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: firstPassword })
      });
      expect(oldLogin.status).toBe(401);

      const newLogin = await fetch(`${setupBaseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: secondPassword })
      });
      expect(newLogin.status).toBe(200);
    } finally {
      await setupServer.stop();
      setupDb.close();
    }
  });

  it('updates Signal channel config via PATCH /api/config and exposes Signal API endpoints', async () => {
    const patchRes = await apiFetch('/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channels: {
          signal: {
            enabled: true,
            apiUrl: 'http://signal-api:8080',
            phoneNumber: '+595981123456'
          }
        }
      })
    });
    expect(patchRes.status).toBe(200);
    const patched = await patchRes.json();
    expect(patched.config.channels.signal).toEqual({
      enabled: true,
      apiUrl: 'http://signal-api:8080',
      phoneNumber: '+595981123456'
    });

    const badUrlRes = await apiFetch('/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channels: {
          signal: {
            enabled: true,
            apiUrl: 'ftp://bad-scheme:8080'
          }
        }
      })
    });
    expect(badUrlRes.status).toBe(400);

    const credSignalUrlRes = await apiFetch('/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channels: {
          signal: {
            enabled: true,
            apiUrl: 'http://user:secret@signal-api:8080'
          }
        }
      })
    });
    expect(credSignalUrlRes.status).toBe(400);

    // Tor proxy credentials are masked in GET /api/config and /api/status, and preserved on PATCH round-trip
    const torSaveRes = await apiFetch('/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tor: {
          enabled: false,
          proxyUrl: 'socks5h://toruser:torsecret@127.0.0.1:9050'
        }
      })
    });
    expect(torSaveRes.status).toBe(200);
    const torSaved = await torSaveRes.json();
    expect(torSaved.config.tor.proxyUrl).toBe('socks5h://127.0.0.1:9050');
    expect(torSaved.config.tor.hasCredentials).toBe(true);
    expect(JSON.stringify(torSaved)).not.toContain('torsecret');

    const statusAfterTor = await (await apiFetch('/api/status')).json();
    expect(statusAfterTor.tor.proxyUrl).toBe('socks5h://127.0.0.1:9050');
    expect(statusAfterTor.tor.hasCredentials).toBe(true);
    expect(JSON.stringify(statusAfterTor)).not.toContain('torsecret');

    // Echoing back the masked proxyUrl while toggling another Tor flag preserves stored credentials
    const torRoundTripRes = await apiFetch('/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tor: {
          proxyUrl: 'socks5h://127.0.0.1:9050',
          routePrices: false
        }
      })
    });
    expect(torRoundTripRes.status).toBe(200);
    expect(configStore.get().tor.proxyUrl).toBe('socks5h://toruser:torsecret@127.0.0.1:9050');

    const groupsRes = await apiFetch('/api/channels/signal/groups');
    expect(groupsRes.status).toBe(200);
    expect(await groupsRes.json()).toEqual([]);

    const linkRes = await apiFetch('/api/channels/signal/link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: 'Mostrifier' })
    });
    expect(linkRes.status).toBe(404);
  });

  it('blocks auth brute-force across /api/auth/session, /api/auth/login, persists logout revocation, and closes SSE on logout', async () => {
    const secPort = 18768;
    const secBaseUrl = `http://127.0.0.1:${secPort}`;
    const longToken = 'x'.repeat(300); // > 256 chars must still work for WEB_AUTH_TOKEN
    const secDb = new AppDatabase(':memory:');
    const makeServer = () => {
      const cfg = new ConfigStore(secDb);
      const repo = new OrderRepository(secDb);
      const stats = new StatsRepository(secDb);
      const chans = new ChannelRegistry();
      const price = new PriceService();
      const mon = new MockMostroMonitor(repo, stats);
      const sched = new DailySummaryScheduler(cfg, repo, stats, chans, price);
      return new WebServer({
        configStore: cfg,
        orderRepo: repo,
        statsRepo: stats,
        channels: chans,
        monitor: mon,
        priceService: price,
        summaryScheduler: sched,
        host: '127.0.0.1',
        port: secPort,
        authToken: longToken
      });
    };

    let srv = makeServer();
    await srv.start();
    try {
      // 1. /api/auth/session must NOT validate Basic auth credentials (no password oracle)
      const basicHeader = `Basic ${Buffer.from(`mostrifier:${longToken}`).toString('base64')}`;
      const sessionWithBasic = await (
        await fetch(`${secBaseUrl}/api/auth/session`, { headers: { Authorization: basicHeader } })
      ).json();
      expect(sessionWithBasic.authenticated).toBe(false);

      // 2. Long (>256 char) WEB_AUTH_TOKEN must still authenticate via login
      const loginRes = await fetch(`${secBaseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: longToken })
      });
      expect(loginRes.status).toBe(200);
      const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];

      // 3. Open an SSE stream using the session cookie, then log out -> SSE must close
      const sseClosed = new Promise<boolean>((resolve) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: secPort,
            path: '/api/events',
            headers: { Cookie: cookie }
          },
          (res) => {
            expect(res.statusCode).toBe(200);
            res.on('data', () => {});
            res.on('end', () => resolve(true));
            res.on('close', () => resolve(true));
          }
        );
        req.end();
      });

      // Wait briefly so SSE client registers
      await new Promise((r) => setTimeout(r, 40));

      const logoutRes = await fetch(`${secBaseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, Connection: 'close' },
        body: '{}'
      });
      expect(logoutRes.status).toBe(200);
      await expect(
        Promise.race([sseClosed, new Promise<boolean>((r) => setTimeout(() => r(false), 1000))])
      ).resolves.toBe(true);

      // 4. Restart server against the same DB on a fresh port -> revoked cookie must remain invalid
      await srv.stop();
      const restartPort = 18769;
      const restartBaseUrl = `http://127.0.0.1:${restartPort}`;
      const makeRestartedServer = () => {
        const cfg = new ConfigStore(secDb);
        const repo = new OrderRepository(secDb);
        const stats = new StatsRepository(secDb);
        const chans = new ChannelRegistry();
        const price = new PriceService();
        const mon = new MockMostroMonitor(repo, stats);
        const sched = new DailySummaryScheduler(cfg, repo, stats, chans, price);
        return new WebServer({
          configStore: cfg,
          orderRepo: repo,
          statsRepo: stats,
          channels: chans,
          monitor: mon,
          priceService: price,
          summaryScheduler: sched,
          host: '127.0.0.1',
          port: restartPort,
          authToken: longToken
        });
      };
      srv = makeRestartedServer();
      await srv.start();

      const afterRestart = await fetch(`${restartBaseUrl}/api/config`, {
        headers: { Cookie: cookie }
      });
      expect(afterRestart.status).toBe(401);

      // 5. Exhaust auth failure limiter (20 failures), then verify even the CORRECT password is rejected with 429
      for (let i = 0; i < 20; i++) {
        await fetch(`${restartBaseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: `wrong-${i}` })
        });
      }
      const blockedValidLogin = await fetch(`${restartBaseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: longToken })
      });
      expect(blockedValidLogin.status).toBe(429);
    } finally {
      await srv.stop();
      secDb.close();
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
