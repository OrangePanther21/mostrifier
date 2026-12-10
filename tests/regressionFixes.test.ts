import { EventEmitter } from 'events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChannelRegistry } from '../src/channels/registry.js';
import { SignalChannel, normalizeSignalApiUrl } from '../src/channels/signal/signalChannel.js';
import { ChannelMessagePayload, ChannelStatus, NotificationChannel, SentMessageReceipt } from '../src/channels/types.js';
import { AppConfigSchema, RouteRule } from '../src/config/schema.js';
import { redactSecrets } from '../src/utils/logger.js';
import { maskTorProxyUrl, normalizeTorProxyUrl, TorProxyManager } from '../src/utils/tor.js';
import { NostrRelayPool } from '../src/nostr/relayPool.js';
import { createFailureLimiter } from '../src/web/security.js';
import { AppDatabase } from '../src/storage/db.js';
import { StatsRepository } from '../src/storage/statsRepo.js';
import type { MostroOrder } from '../src/nostr/types.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const groupRoute: RouteRule = {
  id: 'r1',
  name: 'Signal group',
  enabled: true,
  channel: 'signal',
  signalTarget: { kind: 'group', groupName: 'Mostro' },
  currencies: [],
  nodes: [],
  side: 'all',
  language: 'EN',
  deleteInactive: true,
  dailySummary: false
};
const contactRoute: RouteRule = { ...groupRoute, signalTarget: { kind: 'contact', recipient: '+420123456789' } };

afterEach(() => vi.useRealTimers());

describe('Tor proxy hardening', () => {
  it('rejects malformed percent-escapes in proxy credentials instead of crashing configure()', () => {
    const url = 'socks5h://user:p%ssword@127.0.0.1:9050';
    expect(() => normalizeTorProxyUrl(url)).toThrow(/percent-escape/i);

    const manager = new TorProxyManager();
    expect(() =>
      manager.configure({
        enabled: true,
        proxyUrl: url,
        routeNostr: true,
        routePrices: true,
        routeTelegram: true,
        routeWhatsApp: false
      })
    ).not.toThrow();
    expect(manager.getConfigError()).toMatch(/percent-escape/i);
    // Fail closed: enabled targets must not silently fall back to clearnet.
    expect(() => manager.getAgentFor('nostr')).toThrow();
    manager.destroy();
  });

  it('masks Tor proxy credentials and returns friendly configError from testConnection()', async () => {
    expect(maskTorProxyUrl('socks5h://user:secretpass@127.0.0.1:9050')).toBe('socks5h://127.0.0.1:9050');
    expect(maskTorProxyUrl('socks5h://127.0.0.1:9050')).toBe('socks5h://127.0.0.1:9050');

    const manager = new TorProxyManager();
    manager.configure({
      enabled: true,
      proxyUrl: 'socks5h://user:p%ss@127.0.0.1:9050',
      routeNostr: true,
      routePrices: true,
      routeTelegram: true,
      routeWhatsApp: false
    });
    const res = await manager.testConnection();
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/percent-escape/i);
    expect(res.error).not.toContain('p%ss');
    manager.destroy();
  });

  it('keeps the shared agent when only a per-target route flag changes', () => {
    const manager = new TorProxyManager();
    const base = {
      enabled: true,
      proxyUrl: 'socks5h://127.0.0.1:9050',
      routeNostr: true,
      routePrices: true,
      routeTelegram: true,
      routeWhatsApp: false
    };
    manager.configure(base);
    const first = manager.getAgentFor('nostr');
    manager.configure({ ...base, routePrices: false });
    expect(manager.getAgentFor('nostr')).toBe(first);
    manager.configure({ ...base, proxyUrl: 'socks5h://127.0.0.1:9150' });
    expect(manager.getAgentFor('nostr')).not.toBe(first);
    manager.destroy();
  });

  it('never dials an .onion relay without Tor and never lets NIP-65 override a bootstrap relay', () => {
    const pool = new NostrRelayPool(new TorProxyManager()); // Tor disabled
    pool.setRelays(['wss://examplemostrorelay1234567890abcdef.onion'], 'bootstrap', false);
    const [onion] = pool.getStatuses();
    expect(onion.connected).toBe(false);
    expect(onion.lastError).toMatch(/onion.*Tor/i);
    pool.removeOnionRelays();
    expect(pool.getStatuses()).toHaveLength(0);

    pool.addRelay('wss://relay.example.com', 'bootstrap', true);
    pool.setRelays([], 'nip65', false);
    pool.setRelays(['wss://relay.example.com'], 'nip65', false);
    pool.setRelays([], 'nip65', false);
    expect(pool.getStatuses().map((r) => r.url)).toEqual(['wss://relay.example.com']);
    pool.closeAll();
  });
});

describe('secret redaction', () => {
  it('redacts Telegram tokens embedded in Bot API URLs and unparseable proxy URLs', () => {
    const out = redactSecrets('request to https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/getMe failed');
    expect(out).not.toContain('AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw');
    expect(redactSecrets('proxy socks5h://user:hunter2@127.0.0.1:9050) died')).not.toContain('hunter2');
    expect(redactSecrets('bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw')).not.toContain('AAH');
  });
});

describe('channel registry recovery', () => {
  class FakeChannel extends EventEmitter implements NotificationChannel {
    readonly name = 'fake';
    state: ChannelStatus['state'] = 'error';
    starts = 0;
    constructor(readonly id: 'signal' | 'telegram') {
      super();
    }
    async start() {
      this.starts++;
      this.state = 'connected';
    }
    async stop() {}
    isReady() {
      return this.state === 'connected';
    }
    getStatus(): ChannelStatus {
      return { id: this.id, name: this.name, enabled: true, state: this.state };
    }
    configure() {
      return { changed: false };
    }
    async send(): Promise<SentMessageReceipt> {
      return { targetKey: 't', messageRef: '1' };
    }
    async deleteMessage() {
      return true;
    }
    async pinMessage() {
      return true;
    }
    async sendTest() {}
  }

  it('does not restart a channel that is waiting for a QR scan, but recovers one stuck in error', async () => {
    const registry = new ChannelRegistry();
    const signal = new FakeChannel('signal');
    registry.register(signal as unknown as NotificationChannel);
    const cfg = AppConfigSchema.parse({ channels: { signal: { enabled: true } } });

    signal.state = 'qr_required';
    await registry.syncWithConfig(cfg);
    expect(signal.starts).toBe(0);

    signal.state = 'error';
    await registry.syncWithConfig(cfg);
    expect(signal.starts).toBe(1);
  });

  it('retries failed channels from the recovery loop using the latest config', async () => {
    vi.useFakeTimers();
    const registry = new ChannelRegistry();
    const signal = new FakeChannel('signal');
    const seenUrls: string[] = [];
    signal.configure = ((_enabled: boolean, apiUrl: string) => {
      seenUrls.push(apiUrl);
      return { changed: false };
    }) as never;
    registry.register(signal as unknown as NotificationChannel);
    const cfg1 = AppConfigSchema.parse({ channels: { signal: { enabled: true, apiUrl: 'http://signal-1:8080' } } });
    const cfg2 = AppConfigSchema.parse({ channels: { signal: { enabled: true, apiUrl: 'http://signal-2:8080' } } });
    signal.state = 'connected';
    await registry.syncWithConfig(cfg1);
    signal.state = 'error'; // sidecar went away / was not up yet
    registry.startRecoveryLoop(1000);
    await registry.syncWithConfig(cfg2);
    signal.state = 'error';
    await vi.advanceTimersByTimeAsync(1500);
    expect(signal.starts).toBe(2);
    expect(seenUrls[seenUrls.length - 1]).toBe('http://signal-2:8080');
    registry.stopRecoveryLoop();
  });
});

describe('Signal channel correctness', () => {
  function makeChannel(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => handler(String(input), init));
    const channel = new SignalChannel({ fetchImpl: fetchMock as unknown as typeof fetch });
    return { channel, fetchMock };
  }

  it('treats per-recipient failures in an HTTP 201 send response as a failed send (contact and uncached groupId)', async () => {
    const { channel } = makeChannel((url) => {
      if (url.endsWith('/v1/accounts')) return jsonResponse(['+420111222333']);
      if (url.includes('/v1/groups/')) return jsonResponse([]);
      if (url.endsWith('/v2/send')) {
        return jsonResponse([{ timestamp: '1700000000000', errors: { recipients: [{ reason: 'UNREGISTERED_FAILURE' }] } }], 201);
      }
      return new Response('nope', { status: 404 });
    });
    channel.configure(true, 'http://signal-api:8080', '');
    await channel.start();
    await expect(channel.send(contactRoute, { text: 'hi' } as ChannelMessagePayload)).rejects.toThrow(/UNREGISTERED_FAILURE/);

    const groupByIdRoute: RouteRule = {
      ...groupRoute,
      signalTarget: { kind: 'group', groupId: 'group.UNCACHED' }
    };
    await expect(channel.send(groupByIdRoute, { text: 'hi' } as ChannelMessagePayload)).rejects.toThrow(
      /UNREGISTERED_FAILURE/
    );
  });

  it('does not report a remote delete as done on a bare 404 and does not fabricate timestamps', async () => {
    const { channel } = makeChannel((url, init) => {
      if (url.endsWith('/v1/accounts')) return jsonResponse(['+420111222333']);
      if (url.endsWith('/v2/send')) return jsonResponse([{ message: 'no timestamp' }], 201);
      if (init?.method === 'DELETE') return new Response('Not found', { status: 404 });
      return new Response('nope', { status: 404 });
    });
    channel.configure(true, 'http://signal-api:8080', '');
    await channel.start();
    const receipt = await channel.send(contactRoute, { text: 'hi' } as ChannelMessagePayload);
    expect(receipt.messageRef).toBe('unknown');
    expect(await channel.deleteMessage('+420123456789', '1700000000000')).toBe(false);
  });

  it('rejects an invalid configured phone instead of silently using another account', async () => {
    const { channel } = makeChannel((url) => (url.endsWith('/v1/accounts') ? jsonResponse(['+420111222333']) : new Response('', { status: 404 })));
    channel.configure(true, 'http://signal-api:8080', 'abc');
    await channel.start();
    expect(channel.getStatus().state).toBe('error');
    expect(channel.isReady()).toBe(false);
  });

  it('rejects API URLs with credentials and never echoes them in status text', async () => {
    expect(() => normalizeSignalApiUrl('http://user:secret@signal-api:8080')).toThrow(/credentials/i);
    const { channel } = makeChannel(() => new Response('', { status: 500 }));
    channel.configure(true, 'http://user:secret@signal-api:8080', '');
    await channel.start();
    const status = channel.getStatus();
    expect(status.state).toBe('error');
    expect(JSON.stringify(status)).not.toContain('secret');
  });

  it('refuses to restart linking while connected and uses the group cache for name lookups', async () => {
    const { channel, fetchMock } = makeChannel((url) => {
      if (url.endsWith('/v1/accounts')) return jsonResponse(['+420111222333']);
      if (url.includes('/v1/groups/')) {
        return jsonResponse([
          { id: 'group.AAA', name: 'Mostro', members: ['a', 'b'], blocked: true },
          { id: 'group.BBB', name: 'Mostro', members: ['a', 'b'] }
        ]);
      }
      if (url.endsWith('/v2/send')) return jsonResponse([{ timestamp: '1700000000001' }], 201);
      return new Response('nope', { status: 404 });
    });
    channel.configure(true, 'http://signal-api:8080', '');
    await channel.start();
    await expect(channel.requestLinkQr()).rejects.toThrow(/already linked/i);

    await channel.send(groupRoute, { text: 'one' } as ChannelMessagePayload);
    await channel.send(groupRoute, { text: 'two' } as ChannelMessagePayload);
    const groupCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes('/v1/groups/')).length;
    expect(groupCalls).toBe(1); // blocked duplicate ignored + cache reused
    const sendBody = JSON.parse(String(fetchMock.mock.calls.find(([u]) => String(u).endsWith('/v2/send'))![1]!.body));
    expect(sendBody.recipients).toEqual(['group.BBB']);
  });
});

describe('login brute-force limiter', () => {
  it('reserves attempts atomically so a parallel burst cannot exceed the cap', () => {
    const limiter = createFailureLimiter({ prefix: 't', windowMs: 60_000, max: 3 });
    const req = { socket: { remoteAddress: '10.0.0.1' } } as never;
    const makeRes = () => {
      const res = { statusCode: 200, setHeader: vi.fn(), status(c: number) { this.statusCode = c; return this; }, json: vi.fn() };
      return res as never as import('express').Response & { statusCode: number };
    };
    const results = Array.from({ length: 10 }, () => limiter.reserve(req, makeRes()));
    expect(results.filter(Boolean)).toHaveLength(3);
    limiter.release(req);
    expect(limiter.reserve(req, makeRes())).toBe(true);
  });
});

describe('24h stats bucketing', () => {
  function order(overrides: Partial<MostroOrder>): MostroOrder {
    return {
      orderKey: `${'a'.repeat(64)}:o1`, orderId: 'o1', nodePubkey: 'a'.repeat(64), nodeNpub: 'npub', kind: 'sell',
      status: 'pending', fiatCode: 'EUR', fiatAmount: 10, minAmount: null, maxAmount: null, isRange: false,
      satsAmount: 1000, premium: 1, paymentMethods: [], rating: null, network: 'mainnet', layer: 'lightning',
      publishedAt: 0, expiresAt: null, expiration: null, eventCreatedAt: 0, ...overrides
    };
  }

  it('buckets by event time, so replayed old orders do not count, and moves settled trades to their settlement hour', () => {
    const db = new AppDatabase(':memory:');
    try {
      const stats = new StatsRepository(db);
      const nowSec = Math.floor(Date.now() / 1000);

      // 36h-old order replayed by reconciliation after a restart: must NOT appear in 24h stats.
      stats.recordOffer(order({ orderKey: `${'a'.repeat(64)}:old`, orderId: 'old', eventCreatedAt: nowSec - 36 * 3600 }), 1000);
      expect(stats.get24hStats().offersByCurrency.EUR).toBeUndefined();

      // Listed 30h ago, settled 1h ago: counts as a completed trade of the last 24h.
      const key = `${'a'.repeat(64)}:slow`;
      stats.recordOffer(order({ orderKey: key, orderId: 'slow', eventCreatedAt: nowSec - 30 * 3600 }), 1000);
      stats.recordOffer(order({ orderKey: key, orderId: 'slow', status: 'success', eventCreatedAt: nowSec - 3600 }), 1000);
      const eur = stats.get24hStats().offersByCurrency.EUR;
      expect(eur.completedSellCount).toBe(1);
      expect(eur.completedPremiums?.sell.median).toBe(1);

      // A future-dated event is clamped to now rather than hidden/inflated.
      stats.recordOffer(order({ orderKey: `${'a'.repeat(64)}:future`, orderId: 'future', eventCreatedAt: nowSec + 7 * 86400 }), 1000);
      expect(stats.get24hStats().offersByCurrency.EUR.sellCount).toBe(2);
    } finally {
      db.close();
    }
  });
});
