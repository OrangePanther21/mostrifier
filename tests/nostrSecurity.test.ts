import { afterEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, type Event as NostrEvent } from 'nostr-tools';
import {
  isValidNostrEvent,
  MOSTRO_KINDS,
  parseExchangeRatesEvent,
  parseHealthEvent,
  parseNodeInfoEvent,
  parseNodeProfileEvent,
  parseOrderEvent,
  parseRelayListEvent,
  sanitizeRelayUrl
} from '../src/nostr/parser.js';
import { createValidatingLookup, NostrRelayPool } from '../src/nostr/relayPool.js';
import { PriceService } from '../src/pricing/priceService.js';

function signedEvent(kind: number, tags: string[][], content = '', createdAt = Math.floor(Date.now() / 1000)): NostrEvent {
  return finalizeEvent({ kind, tags, content, created_at: createdAt }, generateSecretKey());
}

function orderEvent(createdAt = Math.floor(Date.now() / 1000)): NostrEvent {
  return signedEvent(MOSTRO_KINDS.ORDER, [
    ['d', 'security-order'],
    ['k', 'sell'],
    ['f', 'USD'],
    ['s', 'pending'],
    ['fa', '100'],
    ['y', 'mostro'],
    ['z', 'order']
  ], '', createdAt);
}

function payload(nodePubkey: string, publishedAt: number, rates: Record<string, number>) {
  return { nodePubkey, publishedAt, source: 'test', rates };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Nostr event security boundaries', () => {
  it('rejects malformed events without throwing and never honors a signature bypass', () => {
    expect(() => parseOrderEvent(null as unknown as NostrEvent)).not.toThrow();
    expect(parseOrderEvent({ kind: MOSTRO_KINDS.ORDER } as NostrEvent)).toBeNull();
    expect(parseOrderEvent({ ...orderEvent(), tags: [null] } as unknown as NostrEvent)).toBeNull();
    expect(isValidNostrEvent({ ...orderEvent(), created_at: 1.5 })).toBe(false);

    const tampered = { ...orderEvent(), content: 'changed after signing' };
    expect(parseOrderEvent(tampered, true)).toBeNull();
  });

  it('enforces created_at future tolerance and NIP-40 on every parsed kind', () => {
    const future = orderEvent(Math.floor(Date.now() / 1000) + 301);
    expect(parseOrderEvent(future)).toBeNull();

    const expired = String(Math.floor(Date.now() / 1000) - 1);
    expect(parseOrderEvent(signedEvent(MOSTRO_KINDS.ORDER, [
      ['d', 'expired'], ['k', 'buy'], ['f', 'USD'], ['s', 'pending'],
      ['y', 'mostro'], ['z', 'order'], ['expiration', expired]
    ]))).toBeNull();
    expect(parseNodeInfoEvent(signedEvent(MOSTRO_KINDS.INFO, [
      ['y', 'mostro'], ['z', 'info'], ['expiration', expired]
    ]))).toBeNull();
    expect(parseNodeProfileEvent(signedEvent(MOSTRO_KINDS.PROFILE, [['expiration', expired]], '{}'))).toBeNull();
    expect(parseExchangeRatesEvent(signedEvent(MOSTRO_KINDS.EXCHANGE_RATES, [
      ['d', 'mostro-rates'], ['expiration', expired]
    ], '{"BTC":{"USD":100}}'))).toBeNull();
    expect(parseHealthEvent(signedEvent(MOSTRO_KINDS.HEALTH, [['expiration', expired]]))).toBeNull();
    expect(parseRelayListEvent(signedEvent(MOSTRO_KINDS.RELAY_LIST, [
      ['r', 'wss://relay.example.com'], ['expiration', expired]
    ]))).toEqual([]);
  });

  it('requires both Mostro identifying tags on node info and bounds rate/order data', () => {
    expect(parseNodeInfoEvent(signedEvent(MOSTRO_KINDS.INFO, [['mostro_version', '1']]))).toBeNull();
    expect(parseNodeInfoEvent(signedEvent(MOSTRO_KINDS.INFO, [['y', 'mostro']]))).toBeNull();
    expect(parseOrderEvent(signedEvent(MOSTRO_KINDS.ORDER, [
      ['d', 'x'.repeat(129)], ['k', 'buy'], ['f', 'USD'], ['s', 'pending'],
      ['y', 'mostro'], ['z', 'order']
    ]))).toBeNull();
    expect(parseOrderEvent(signedEvent(MOSTRO_KINDS.ORDER, [
      ['d', 'bad?mostro=attacker#frag'], ['k', 'buy'], ['f', 'USD'], ['s', 'pending'],
      ['y', 'mostro'], ['z', 'order']
    ]))).toBeNull();
    expect(parseOrderEvent(signedEvent(MOSTRO_KINDS.ORDER, [
      ['d', 'bad-mint'], ['k', 'buy'], ['f', 'USD'], ['s', 'pending'],
      ['y', 'mostro'], ['z', 'order'], ['cashu_mint_url', 'javascript:alert(1)']
    ]))).toBeNull();
    expect(parseExchangeRatesEvent(signedEvent(MOSTRO_KINDS.EXCHANGE_RATES, [['d', 'mostro-rates']],
      JSON.stringify({ BTC: { USD: Number.MAX_VALUE } })))).toBeNull();
  });
});

describe('relay URL and relay pool protections', () => {
  it('blocks non-global literal IPs, including IPv6 and all 127/8, without DNS lookups', () => {
    const blocked = [
      'wss://0.0.0.0',
      'wss://127.0.0.2',
      'wss://127.255.255.255',
      'wss://169.254.10.10',
      'wss://10.0.0.1',
      'wss://100.64.0.1',
      'wss://192.168.1.1',
      'wss://[::1]',
      'wss://[::]',
      'wss://[fe80::1]',
      'wss://[fc00::1]',
      'wss://[ff02::1]',
      'wss://[2001:db8::1]',
      'wss://[::ffff:127.0.0.1]',
      'wss://localhost.',
      'wss://relay.local'
    ];
    for (const url of blocked) expect(sanitizeRelayUrl(url), url).toBeNull();
    expect(sanitizeRelayUrl('wss://8.8.8.8')).toBe('wss://8.8.8.8');
    expect(sanitizeRelayUrl('wss://[2606:4700:4700::1111]')).toBe('wss://[2606:4700:4700::1111]');
    // Hostnames are deliberately not resolved here; DNS pinning belongs to the connection layer.
    expect(sanitizeRelayUrl('wss://relay.example.com')).toBe('wss://relay.example.com');
    expect(sanitizeRelayUrl('wss://127.0.0.1.nip.io')).toBe('wss://127.0.0.1.nip.io');
  });

  it('validates the actual DNS result unless local relays are explicitly enabled', async () => {
    const lookup = (allowLocal: boolean) =>
      new Promise<{ error: NodeJS.ErrnoException | null; address: string | import('node:dns').LookupAddress[] }>(
        (resolve) => {
          createValidatingLookup(allowLocal)('localhost', {}, (error, address) => {
            resolve({ error, address });
          });
        }
      );

    const blocked = await lookup(false);
    expect(blocked.error).not.toBeNull();
    expect(blocked.error?.code).toBe('EADDRNOTAVAIL');
    const allowed = await lookup(true);
    expect(allowed.error).toBeNull();
    expect(typeof allowed.address).toBe('string');
  });

  it('drops off-filter live events and settles targeted queries exactly once', async () => {
    const pool = new NostrRelayPool();
    const received: NostrEvent[] = [];
    const subId = pool.subscribe([{ kinds: [MOSTRO_KINDS.ORDER], '#z': ['order'] }], (event) => received.push(event));
    const handle = (relay: string, message: unknown) =>
      (pool as unknown as { handleMessage: (url: string, raw: string) => void }).handleMessage(relay, JSON.stringify(message));

    handle('relay-a', ['EVENT', subId, signedEvent(MOSTRO_KINDS.INFO, [['y', 'mostro'], ['z', 'info']])]);
    expect(received).toHaveLength(0);
    handle('relay-a', ['EVENT', subId, orderEvent()]);
    expect(received).toHaveLength(1);
    expect(() => handle('relay-a', ['EVENT', subId, null])).not.toThrow();

    const send = vi.fn();
    const close = vi.fn();
    const fakeConnection = {
      url: 'relay-a', source: 'bootstrap', connected: true, destroyed: false,
      ws: { readyState: 1, send, close }, lastConnectedAt: null, lastError: null,
      reconnectTimer: null, backoffMs: 2000, rateWindowStartedAt: 0,
      rateMessageCount: 0, rateByteCount: 0
    };
    (pool as unknown as { relays: Map<string, typeof fakeConnection> }).relays.set('relay-a', fakeConnection);
    const queryPromise = pool.query([{ kinds: [MOSTRO_KINDS.ORDER], '#z': ['order'] }], {
      relayUrls: ['relay-a'], timeoutMs: 1000, maxEvents: 2
    });
    const queryId = Array.from((pool as unknown as { pendingQueries: Map<string, unknown> }).pendingQueries.keys())[0];
    handle('relay-b', ['EOSE', queryId]);
    handle('relay-b', ['EVENT', queryId, orderEvent()]);
    expect((pool as unknown as { pendingQueries: Map<string, unknown> }).pendingQueries.size).toBe(1);
    handle('relay-a', ['EVENT', queryId, signedEvent(MOSTRO_KINDS.INFO, [['y', 'mostro'], ['z', 'info']])]);
    handle('relay-a', ['EOSE', queryId]);
    const result = await queryPromise;
    expect(result.events).toHaveLength(0);
    expect(Array.from(result.respondedRelays)).toEqual(['relay-a']);
    expect((pool as unknown as { pendingQueries: Map<string, unknown> }).pendingQueries.size).toBe(0);
    handle('relay-a', ['EOSE', queryId]);
    pool.closeAll();
  });

  it('closeAll resolves an outstanding query even without a socket close event', async () => {
    const pool = new NostrRelayPool();
    const fakeConnection = {
      url: 'relay-a', source: 'bootstrap', connected: true, destroyed: false,
      ws: { readyState: 1, send: vi.fn(), close: vi.fn() }, lastConnectedAt: null, lastError: null,
      reconnectTimer: null, backoffMs: 2000, rateWindowStartedAt: 0,
      rateMessageCount: 0, rateByteCount: 0
    };
    (pool as unknown as { relays: Map<string, typeof fakeConnection> }).relays.set('relay-a', fakeConnection);
    const pending = pool.query([{ kinds: [MOSTRO_KINDS.ORDER] }], { timeoutMs: 30000 });
    pool.closeAll();
    await expect(pending).resolves.toEqual({ events: [], respondedRelays: new Set() });
    expect((pool as unknown as { pendingQueries: Map<string, unknown> }).pendingQueries.size).toBe(0);
  });
});

describe('PriceService poisoning and request controls', () => {
  it('rejects future, stale, and empty updates without blocking legitimate node rates', () => {
    const service = new PriceService();
    service.setTrustedNostrNodes(['future-node', 'node-a', 'node-b']);
    const now = Date.now();
    service.updateFromNostr(payload('future-node', now + 60_000, { USD: 1 }));
    service.updateFromNostr(payload('node-a', now, { USD: 100 }));
    expect(service.getCachedBtcPrice('USD')).toBe(100);
    service.updateFromNostr(payload('node-a', now - 1000, { USD: 50 }));
    service.updateFromNostr(payload('node-a', now, {}));
    expect(service.getCachedBtcPrice('USD')).toBe(100);
    service.updateFromNostr(payload('node-b', now, { USD: 300 }));
    expect(service.getCachedBtcPrice('USD')).toBe(200);
    service.setTrustedNostrNodes(['node-a']);
    expect(service.getCachedBtcPrice('USD')).toBe(100);
    service.setTrustedNostrNodes([]);
    expect(service.getCachedBtcPrice('USD')).toBeNull();
  });

  it('uses local receipt time for Nostr TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const service = new PriceService();
    service.setTrustedNostrNodes(['node-a']);
    service.updateFromNostr(payload('node-a', Date.now() - 19 * 60 * 1000, { EUR: 90 }));
    expect(service.getCachedBtcPrice('EUR')).toBe(90);
    // The old publication time does not shorten the local receipt-based TTL.
    vi.advanceTimersByTime(2 * 60 * 1000);
    expect(service.getCachedBtcPrice('EUR')).toBe(90);
    vi.advanceTimersByTime(18 * 60 * 1000 + 1);
    expect(service.getCachedBtcPrice('EUR')).toBeNull();
  });

  it('coalesces Yadio requests and negatively caches failures briefly', async () => {
    const service = new PriceService();
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    const results = await Promise.all([
      service.getBtcPrice('USD'), service.getBtcPrice('USD'), service.getBtcPrice('USD')
    ]);
    expect(results.every((result) => result.price === null)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await service.getBtcPrice('USD');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
