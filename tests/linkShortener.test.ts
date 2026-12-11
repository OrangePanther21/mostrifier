import { EventEmitter } from 'events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import { ChannelRegistry } from '../src/channels/registry.js';
import { NotificationChannel, NotificationPayload, SendReceipt } from '../src/channels/types.js';
import { AppConfig, LinkShortenerConfig, LinkShortenerConfigSchema, RouteRule } from '../src/config/schema.js';
import { ConfigStore } from '../src/config/store.js';
import { MockMostroMonitor } from '../src/nostr/mockMonitor.js';
import { MostroOrder } from '../src/nostr/types.js';
import { PriceService } from '../src/pricing/priceService.js';
import { OrderDispatcher } from '../src/routing/dispatcher.js';
import { DailySummaryScheduler } from '../src/scheduler/dailySummary.js';
import { AppDatabase } from '../src/storage/db.js';
import { OrderRepository } from '../src/storage/orderRepo.js';
import { ShortLinkRepository } from '../src/storage/shortLinkRepo.js';
import { StatsRepository } from '../src/storage/statsRepo.js';
import {
  LinkShortenerService,
  resolveExternalApiKey,
  sanitizeShortUrl,
  validateShortenerConfig
} from '../src/utils/linkShortener.js';
import { WebServer } from '../src/web/server.js';

function makeOrder(overrides: Partial<MostroOrder> = {}): MostroOrder {
  const pubkey = 'a'.repeat(64);
  const orderId = overrides.orderId || '6826a5b0-9dee-4cb3-ab99-1ebf0a7dcb73';
  return {
    orderKey: `${pubkey}:${orderId}`,
    orderId,
    nodePubkey: pubkey,
    nodeNpub: 'npub1example',
    kind: 'sell',
    status: 'pending',
    fiatCode: 'EUR',
    fiatAmount: 100,
    minAmount: null,
    maxAmount: null,
    isRange: false,
    satsAmount: 0,
    premium: 2,
    paymentMethods: ['SEPA'],
    rating: null,
    expiresAt: Date.now() + 3600_000,
    eventCreatedAt: Date.now(),
    eventId: 'evt-1',
    ...overrides
  };
}

class CaptureChannel extends EventEmitter implements NotificationChannel {
  readonly id = 'whatsapp' as const;
  readonly sent: NotificationPayload[] = [];
  isReady(): boolean {
    return true;
  }
  getStatus() {
    return { id: 'whatsapp' as const, enabled: true, state: 'connected' as const };
  }
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async send(_route: RouteRule, payload: NotificationPayload): Promise<SendReceipt> {
    this.sent.push(payload);
    return { targetKey: 'group@g.us', messageRef: `msg-${this.sent.length}` };
  }
  async deleteMessage(): Promise<boolean> {
    return true;
  }
}

describe('Link Shortener', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('creates, deduplicates, resolves, and expires built-in short links', () => {
    const db = new AppDatabase(':memory:');
    try {
      const repo = new ShortLinkRepository(db);
      const longUrl = 'https://app.mostro.network/#/order_link?link=mostro%3Aabc';
      const now = 1_700_000_000_000;

      const first = repo.getOrCreate('node:ord1', longUrl, 60_000, now);
      const second = repo.getOrCreate('node:ord1', longUrl, 60_000, now + 5_000);
      expect(second.code).toBe(first.code);
      expect(second.expires_at).toBe(now + 65_000);

      expect(repo.resolve(first.code, now + 10_000)?.target_url).toBe(longUrl);
      expect(repo.resolve(first.code.toUpperCase(), now + 10_000)?.target_url).toBe(longUrl);
      expect(repo.resolve('invalid!code', now + 10_000)).toBeNull();
      expect(repo.resolve(first.code, now + 70_000)).toBeNull();

      expect(repo.cleanupExpired(now + 70_000)).toBe(1);
      expect(repo.countActive(now)).toBe(0);
    } finally {
      db.close();
    }
  });

  it('validates privacy acknowledgement and provider requirements', () => {
    const base = LinkShortenerConfigSchema.parse({});
    expect(validateShortenerConfig(base)).toBeNull();

    expect(
      validateShortenerConfig({ ...base, mode: 'builtin', builtinBaseUrl: '' })
    ).toMatch(/public base URL/i);

    expect(
      validateShortenerConfig({ ...base, mode: 'builtin', builtinBaseUrl: 'https://go.example.com' })
    ).toBeNull();

    expect(
      validateShortenerConfig({
        ...base,
        mode: 'builtin',
        builtinBaseUrl: 'https://go.example.com/subpath'
      })
    ).toMatch(/bare domain origin/i);

    expect(
      validateShortenerConfig({
        ...base,
        mode: 'external',
        externalProvider: 'isgd',
        privacyWarningAccepted: false
      })
    ).toMatch(/privacy notice/i);

    expect(
      validateShortenerConfig({
        ...base,
        mode: 'external',
        externalProvider: 'shlink',
        externalApiUrl: 'https://s.example.com',
        externalApiKey: '',
        privacyWarningAccepted: true
      })
    ).toMatch(/API key/i);

    expect(
      validateShortenerConfig({
        ...base,
        mode: 'external',
        externalProvider: 'isgd',
        privacyWarningAccepted: true
      })
    ).toBeNull();
  });

  it('shortens URLs via built-in mode and external Shlink/is.gd/custom providers with safe fallback', async () => {
    const db = new AppDatabase(':memory:');
    try {
      const repo = new ShortLinkRepository(db);
      const service = new LinkShortenerService(repo);
      const longUrl = 'https://app.mostro.network/#/order_link?link=mostro%3Aorder-123';

      // Built-in mode
      const builtinCfg = LinkShortenerConfigSchema.parse({
        mode: 'builtin',
        builtinBaseUrl: 'https://go.example.com/',
        builtinTtlDays: 7
      });
      const builtinUrl = await service.shorten(longUrl, 'node:order-123', builtinCfg);
      expect(builtinUrl).toMatch(/^https:\/\/go\.example\.com\/o\/[a-z0-9]{7}$/);

      // External Shlink mode
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ shortUrl: 'https://s.example.com/xyz123' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      );
      const shlinkCfg: LinkShortenerConfig = LinkShortenerConfigSchema.parse({
        mode: 'external',
        externalProvider: 'shlink',
        externalApiUrl: 'https://s.example.com',
        externalApiKey: 'secret-key-123',
        privacyWarningAccepted: true
      });
      const shlinkUrl = await service.shorten(longUrl, 'node:order-123', shlinkCfg);
      expect(shlinkUrl).toBe('https://s.example.com/xyz123');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Cached on second call
      const cachedUrl = await service.shorten(longUrl, 'node:order-123', shlinkCfg);
      expect(cachedUrl).toBe('https://s.example.com/xyz123');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Safe fallback to original URL on upstream error
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('boom', { status: 500 }));
      const isgdCfg = LinkShortenerConfigSchema.parse({
        mode: 'external',
        externalProvider: 'isgd',
        privacyWarningAccepted: true
      });
      const fallbackUrl = await service.shorten(longUrl, 'node:order-123', isgdCfg);
      expect(fallbackUrl).toBe(longUrl);
    } finally {
      db.close();
    }
  });

  it('dispatcher uses shortened built-in URL in outgoing order messages', async () => {
    const db = new AppDatabase(':memory:');
    try {
      const configStore = new ConfigStore(db);
      const orderRepo = new OrderRepository(db);
      const statsRepo = new StatsRepository(db);
      const shortLinkRepo = new ShortLinkRepository(db);
      const shortener = new LinkShortenerService(shortLinkRepo);
      const channels = new ChannelRegistry();
      const wa = new CaptureChannel();
      channels.register(wa);
      const priceService = new PriceService();
      const dispatcher = new OrderDispatcher(
        configStore,
        orderRepo,
        statsRepo,
        channels,
        priceService,
        shortener,
        shortLinkRepo
      );

      configStore.update({
        botEnabled: true,
        nodeMonitorMode: 'all',
        linkShortener: {
          mode: 'builtin',
          builtinBaseUrl: 'https://go.example.com',
          builtinTtlDays: 7,
          externalProvider: 'shlink',
          externalApiUrl: '',
          externalApiKey: '',
          externalDomain: '',
          privacyWarningAccepted: false
        },
        routes: [
          {
            id: 'r1',
            name: 'WA EUR',
            enabled: true,
            channel: 'whatsapp',
            whatsappTarget: { kind: 'group', groupJid: '123@g.us' },
            currencies: ['EUR'],
            nodes: [],
            side: 'all',
            language: 'EN',
            deleteInactive: true,
            dailySummary: false
          }
        ]
      });

      await dispatcher.handleOrderEvent(makeOrder());
      expect(wa.sent).toHaveLength(1);
      const match = wa.sent[0].text.match(/https:\/\/go\.example\.com\/o\/([a-z0-9]{7})/);
      expect(match).not.toBeNull();
      const code = match![1];
      const resolved = shortLinkRepo.resolve(code);
      expect(resolved?.target_url).toContain('https://app.mostro.network/#/order_link?link=');
    } finally {
      db.close();
    }
  });

  it('rejects short URLs containing whitespace/control characters (message injection)', () => {
    expect(sanitizeShortUrl('https://s.example.com/abc')).toBe('https://s.example.com/abc');
    expect(sanitizeShortUrl('  https://s.example.com/abc\n')).toBe('https://s.example.com/abc');
    expect(sanitizeShortUrl('https://s.example.com/abc\nSend BTC to evil')).toBeNull();
    expect(sanitizeShortUrl('https://s.example.com/a bc')).toBeNull();
    expect(sanitizeShortUrl('https://s.exa\tmple.com/abc')).toBeNull();
    expect(sanitizeShortUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeShortUrl('https://user:pw@s.example.com/abc')).toBeNull();
    expect(sanitizeShortUrl(`https://s.example.com/${'a'.repeat(3000)}`)).toBeNull();
    expect(sanitizeShortUrl(42)).toBeNull();
  });

  it('only carries a saved API key over while provider and API URL are unchanged', () => {
    const current = LinkShortenerConfigSchema.parse({
      mode: 'external',
      externalProvider: 'shlink',
      externalApiUrl: 'https://s.example.com',
      externalApiKey: 'saved-secret',
      privacyWarningAccepted: true
    });
    expect(resolveExternalApiKey(current, {})).toBe('saved-secret');
    expect(resolveExternalApiKey(current, { externalApiUrl: 'https://s.example.com/' })).toBe('saved-secret');
    expect(resolveExternalApiKey(current, { externalApiKey: 'new-key' })).toBe('new-key');
    expect(resolveExternalApiKey(current, { externalApiUrl: 'https://evil.example.net' })).toBe('');
    expect(resolveExternalApiKey(current, { externalProvider: 'custom' })).toBe('');
  });

  it('falls back to the original URL when built-in storage fails or sheds oversized/invalid responses', async () => {
    const db = new AppDatabase(':memory:');
    try {
      const repo = new ShortLinkRepository(db);
      const service = new LinkShortenerService(repo);
      const longUrl = 'https://app.mostro.network/#/order_link?link=mostro%3Aorder-1';

      vi.spyOn(repo, 'getOrCreate').mockImplementation(() => {
        throw new Error('database is locked');
      });
      const builtinCfg = LinkShortenerConfigSchema.parse({
        mode: 'builtin',
        builtinBaseUrl: 'https://go.example.com'
      });
      await expect(service.shorten(longUrl, 'k:1', builtinCfg)).resolves.toBe(longUrl);

      const customCfg = LinkShortenerConfigSchema.parse({
        mode: 'external',
        externalProvider: 'custom',
        externalApiUrl: 'https://short.example.com/api',
        privacyWarningAccepted: true
      });

      // Injected newline in returned URL is rejected -> original URL kept
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ shortUrl: 'https://s.example.com/a\nPay me' }), { status: 200 })
      );
      await expect(service.shorten(longUrl, 'k:2', customCfg)).resolves.toBe(longUrl);

      // Oversized declared body is aborted -> original URL kept
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('x'.repeat(200 * 1024), { status: 200 })
      );
      const other = LinkShortenerConfigSchema.parse({ ...customCfg, externalApiUrl: 'https://short2.example.com/api' });
      await expect(service.shorten(longUrl, 'k:3', other)).resolves.toBe(longUrl);

      // Malformed JSON is handled without throwing
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('<html>nope</html>', { status: 200 }));
      const third = LinkShortenerConfigSchema.parse({ ...customCfg, externalApiUrl: 'https://short3.example.com/api' });
      await expect(service.shorten(longUrl, 'k:4', third)).resolves.toBe(longUrl);
    } finally {
      db.close();
    }
  });

  it('does not shorten (or contact a shortener) for Telegram routes', async () => {
    const db = new AppDatabase(':memory:');
    try {
      const configStore = new ConfigStore(db);
      const orderRepo = new OrderRepository(db);
      const statsRepo = new StatsRepository(db);
      const shortLinkRepo = new ShortLinkRepository(db);
      const shortener = new LinkShortenerService(shortLinkRepo);
      const shortenSpy = vi.spyOn(shortener, 'shorten');
      const channels = new ChannelRegistry();
      const tg = new CaptureChannel() as CaptureChannel & { id: string };
      (tg as unknown as { id: string }).id = 'telegram';
      channels.register(tg as unknown as NotificationChannel);
      const dispatcher = new OrderDispatcher(
        configStore, orderRepo, statsRepo, channels, new PriceService(), shortener, shortLinkRepo
      );
      configStore.update({
        botEnabled: true,
        nodeMonitorMode: 'all',
        channels: {
          whatsapp: { enabled: false },
          telegram: { enabled: true, botToken: 'x' },
          signal: { enabled: false }
        } as unknown as AppConfig['channels'],
        linkShortener: { mode: 'builtin', builtinBaseUrl: 'https://go.example.com' } as LinkShortenerConfig,
        routes: [
          {
            id: 'r1', name: 'TG EUR', enabled: true, channel: 'telegram',
            telegramTarget: { chatId: '-100123' }, currencies: ['EUR'], nodes: [], side: 'all',
            language: 'EN', deleteInactive: true, dailySummary: false
          } as unknown as RouteRule
        ]
      });
      await dispatcher.handleOrderEvent(makeOrder());
      expect(tg.sent).toHaveLength(1);
      expect(shortenSpy).not.toHaveBeenCalled();
      expect(tg.sent[0].button?.url).toContain('https://app.mostro.network/#/order_link?link=');
    } finally {
      db.close();
    }
  });

  it('does not forward a saved API key to a changed endpoint and rejects invalid shortener input', async () => {
    const db = new AppDatabase(':memory:');
    const port = 18772;
    const baseUrl = `http://127.0.0.1:${port}`;
    const authToken = 'test-shortener-token-32-characters';
    const authorization = `Basic ${Buffer.from(`mostrifier:${authToken}`).toString('base64')}`;
    const configStore = new ConfigStore(db);
    const orderRepo = new OrderRepository(db);
    const statsRepo = new StatsRepository(db);
    const channels = new ChannelRegistry();
    const priceService = new PriceService();
    const monitor = new MockMostroMonitor(orderRepo, statsRepo);
    const summaryScheduler = new DailySummaryScheduler(configStore, orderRepo, statsRepo, channels, priceService);
    const webServer = new WebServer({
      configStore, orderRepo, statsRepo, channels, monitor, priceService, summaryScheduler,
      host: '127.0.0.1', port, authToken
    });
    await webServer.start();
    const call = (path: string, method: string, body: unknown) =>
      fetch(`${baseUrl}${path}`, {
        method,
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });

    try {
      const save = await call('/api/config', 'PATCH', {
        linkShortener: {
          mode: 'external', externalProvider: 'custom',
          externalApiUrl: 'https://short.example.com/api',
          externalApiKey: 'saved-secret', privacyWarningAccepted: true
        }
      });
      expect(save.status).toBe(200);

      // A test against a different endpoint (key omitted) must not carry the saved key
      const sent: Array<Record<string, string>> = [];
      const upstream = http.createServer((req, res) => {
        sent.push(req.headers as Record<string, string>);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ shortUrl: 'https://s.example.com/ok' }));
      });
      await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
      const upstreamPort = (upstream.address() as { port: number }).port;
      try {
        const test = await call('/api/shortener/test', 'POST', {
          mode: 'external', externalProvider: 'custom',
          externalApiUrl: `http://127.0.0.1:${upstreamPort}/api`, privacyWarningAccepted: true
        });
        expect(test.status).toBe(200);
        expect(sent).toHaveLength(1);
        expect(sent[0].authorization).toBeUndefined();
      } finally {
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
      }

      // Switching endpoint via PATCH without a new key drops the saved key
      const move = await call('/api/config', 'PATCH', {
        linkShortener: { externalApiUrl: 'https://other.example.com/api' }
      });
      expect(move.status).toBe(200);
      expect(configStore.get().linkShortener.externalApiKey).toBe('');

      // Schema violations are rejected instead of being persisted
      const badTtl = await call('/api/config', 'PATCH', { linkShortener: { builtinTtlDays: 100000 } });
      expect(badTtl.status).toBe(400);
      const badMode = await call('/api/config', 'PATCH', { linkShortener: { mode: 'sideways' } });
      expect(badMode.status).toBe(400);
      const notObject = await call('/api/config', 'PATCH', { linkShortener: 'builtin' });
      expect(notObject.status).toBe(400);
      const badTest = await call('/api/shortener/test', 'POST', { mode: 'sideways' });
      expect(badTest.status).toBe(400);
      expect(configStore.get().linkShortener.builtinTtlDays).toBe(7);
    } finally {
      await webServer.stop();
      db.close();
    }
  });

  it('serves public /o/:code redirects without auth, allows configured short host only for /o/:code, and hides API key in GET /api/config', async () => {
    const db = new AppDatabase(':memory:');
    const port = 18771;
    const baseUrl = `http://127.0.0.1:${port}`;
    const authToken = 'test-shortener-token-32-characters';
    const authorization = `Basic ${Buffer.from(`mostrifier:${authToken}`).toString('base64')}`;

    const configStore = new ConfigStore(db);
    const orderRepo = new OrderRepository(db);
    const statsRepo = new StatsRepository(db);
    const shortLinkRepo = new ShortLinkRepository(db);
    const channels = new ChannelRegistry();
    const priceService = new PriceService();
    const monitor = new MockMostroMonitor(orderRepo, statsRepo);
    const summaryScheduler = new DailySummaryScheduler(
      configStore,
      orderRepo,
      statsRepo,
      channels,
      priceService
    );
    const webServer = new WebServer({
      configStore,
      orderRepo,
      statsRepo,
      shortLinkRepo,
      channels,
      monitor,
      priceService,
      summaryScheduler,
      host: '127.0.0.1',
      port,
      authToken
    });
    await webServer.start();

    const rawHttpGet = (path: string, hostHeader: string): Promise<{ status: number; headers: http.IncomingHttpHeaders }> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          { hostname: '127.0.0.1', port, path, method: 'GET', headers: { Host: hostHeader } },
          (res) => {
            res.resume();
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
          }
        );
        req.on('error', reject);
        req.end();
      });

    try {
      // Enable built-in shortener with custom host go.example.com
      const patchRes = await fetch(`${baseUrl}/api/config`, {
        method: 'PATCH',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          linkShortener: {
            mode: 'builtin',
            builtinBaseUrl: 'https://go.example.com',
            builtinTtlDays: 7,
            externalApiKey: 'super-secret-shortener-key'
          }
        })
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as {
        config: AppConfig & { linkShortener: { hasExternalApiKey?: boolean; externalApiKey?: string } };
      };
      expect(patched.config.linkShortener.hasExternalApiKey).toBe(true);
      expect(patched.config.linkShortener.externalApiKey).toBeUndefined();

      // Create a short link via /api/shortener/test
      const testRes = await fetch(`${baseUrl}/api/shortener/test`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'builtin', builtinBaseUrl: 'https://go.example.com' })
      });
      expect(testRes.status).toBe(200);
      const tested = (await testRes.json()) as { ok: boolean; shortUrl: string };
      expect(tested.ok).toBe(true);
      const code = tested.shortUrl.split('/o/')[1];
      expect(code).toMatch(/^[a-z0-9]{7}$/);

      // Unauthenticated GET /o/:code with short domain Host redirects 302
      const redirect = await rawHttpGet(`/o/${code}`, 'go.example.com');
      expect(redirect.status).toBe(302);
      expect(redirect.headers.location).toContain('https://app.mostro.network/#/order_link?link=');
      expect(redirect.headers['referrer-policy']).toBe('no-referrer');
      expect(redirect.headers['cache-control']).toBe('no-store');

      // Short domain Host MUST still be rejected on Web UI / API paths (421)
      const apiWithShortHost = await rawHttpGet('/api/status', 'go.example.com');
      expect(apiWithShortHost.status).toBe(421);
      const rootWithShortHost = await rawHttpGet('/', 'go.example.com');
      expect(rootWithShortHost.status).toBe(421);

      // Unknown code returns 404
      const missing = await rawHttpGet('/o/zzzzzzz', 'go.example.com');
      expect(missing.status).toBe(404);

      // Reject built-in base URL with a path prefix
      const badPathRes = await fetch(`${baseUrl}/api/config`, {
        method: 'PATCH',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          linkShortener: {
            mode: 'builtin',
            builtinBaseUrl: 'https://go.example.com/mostro'
          }
        })
      });
      expect(badPathRes.status).toBe(400);

      // Clear saved external API key explicitly via clearExternalApiKey
      const clearKeyRes = await fetch(`${baseUrl}/api/config`, {
        method: 'PATCH',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          linkShortener: { clearExternalApiKey: true }
        })
      });
      expect(clearKeyRes.status).toBe(200);
      const cleared = (await clearKeyRes.json()) as {
        config: AppConfig & { linkShortener: { hasExternalApiKey?: boolean } };
      };
      expect(cleared.config.linkShortener.hasExternalApiKey).toBe(false);

      // Disabling built-in mode stops serving redirects
      const disableRes = await fetch(`${baseUrl}/api/config`, {
        method: 'PATCH',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ linkShortener: { mode: 'none' } })
      });
      expect(disableRes.status).toBe(200);
      const disabledRedirect = await rawHttpGet(`/o/${code}`, `127.0.0.1:${port}`);
      expect(disabledRedirect.status).toBe(404);
    } finally {
      await webServer.stop();
      db.close();
    }
  });
});
