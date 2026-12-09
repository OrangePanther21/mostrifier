import { afterEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, type Event as NostrEvent } from 'nostr-tools';
import { ConfigStore } from '../src/config/store.js';
import { MostroNostrMonitor } from '../src/nostr/mostroMonitor.js';
import { MOSTRO_KINDS, parseOrderEvent } from '../src/nostr/parser.js';
import { AppDatabase } from '../src/storage/db.js';
import { OrderRepository } from '../src/storage/orderRepo.js';
import { StatsRepository } from '../src/storage/statsRepo.js';

const databases: AppDatabase[] = [];
const monitors: MostroNostrMonitor[] = [];

afterEach(async () => {
  await Promise.all(monitors.splice(0).map((monitor) => monitor.stop()));
  while (databases.length) databases.pop()!.close();
});

function signedEvent(kind: number, tags: string[][], content = '', secretKey = generateSecretKey()): NostrEvent {
  return finalizeEvent(
    { kind, tags, content, created_at: Math.floor(Date.now() / 1000) },
    secretKey
  );
}

describe('Mostro monitor trust boundaries', () => {
  it('defaults to selected-node mode: discovers public node info but accepts orders and rates only from selected authors', () => {
    const database = new AppDatabase(':memory:');
    databases.push(database);
    const config = new ConfigStore(database);
    const orders = new OrderRepository(database);
    const monitor = new MostroNostrMonitor(config, orders, new StatsRepository(database));
    monitors.push(monitor);
    expect(config.get().nodeMonitorMode).toBe('selected');
    expect(config.get().selectedNodes).toEqual([]);

    const secretKey = generateSecretKey();
    const rateEvent = signedEvent(
      MOSTRO_KINDS.EXCHANGE_RATES,
      [['d', 'mostro-rates']],
      JSON.stringify({ BTC: { USD: 95000 } }),
      secretKey
    );
    const infoEvent = signedEvent(
      MOSTRO_KINDS.INFO,
      [['y', 'mostro'], ['z', 'info']],
      '',
      secretKey
    );
    const orderEvent = signedEvent(
      MOSTRO_KINDS.ORDER,
      [
        ['d', 'unselected-order'],
        ['k', 'sell'],
        ['f', 'USD'],
        ['s', 'pending'],
        ['y', 'mostro'],
        ['z', 'order']
      ],
      '',
      secretKey
    );
    let rateUpdates = 0;
    let emittedOrders = 0;
    monitor.on('ratesUpdated', () => rateUpdates++);
    monitor.on('order', () => emittedOrders++);
    const handleMeta = (event: NostrEvent) =>
      (monitor as unknown as { handleMetadataEvent: (event: NostrEvent) => void }).handleMetadataEvent(event);
    const handleOrder = (event: NostrEvent) =>
      (monitor as unknown as { handleOrderEvent: (event: NostrEvent) => void }).handleOrderEvent(event);

    // Public node directory discovery works with 0 selected nodes, while rates and orders stay fail-closed
    handleMeta(rateEvent);
    handleMeta(infoEvent);
    handleOrder(orderEvent);
    expect(rateUpdates).toBe(0);
    expect(emittedOrders).toBe(0);
    expect(orders.getNode(infoEvent.pubkey)).toBeDefined();

    // Selecting the node enables both rates and orders for that author only
    config.update({ selectedNodes: [rateEvent.pubkey] });
    handleMeta(rateEvent);
    handleOrder(orderEvent);
    expect(rateUpdates).toBe(1);
    expect(emittedOrders).toBe(1);

    const otherRate = signedEvent(
      MOSTRO_KINDS.EXCHANGE_RATES,
      [['d', 'mostro-rates']],
      JSON.stringify({ BTC: { USD: 1 } })
    );
    const otherOrder = signedEvent(
      MOSTRO_KINDS.ORDER,
      [
        ['d', 'other-order'],
        ['k', 'sell'],
        ['f', 'USD'],
        ['s', 'pending'],
        ['y', 'mostro'],
        ['z', 'order']
      ]
    );
    handleMeta(otherRate);
    handleOrder(otherOrder);
    expect(rateUpdates).toBe(1);
    expect(emittedOrders).toBe(1);
  });

  it('does not let an unsigned newer candidate shadow valid metadata', async () => {
    const database = new AppDatabase(':memory:');
    databases.push(database);
    const config = new ConfigStore(database);
    const orders = new OrderRepository(database);
    const monitor = new MostroNostrMonitor(config, orders, new StatsRepository(database));
    monitors.push(monitor);
    const secretKey = generateSecretKey();
    const now = Math.floor(Date.now() / 1000);
    const valid = signedEvent(
      MOSTRO_KINDS.INFO,
      [['y', 'mostro', 'valid-name'], ['z', 'info']],
      '',
      secretKey
    );
    const forged = {
      ...JSON.parse(JSON.stringify(signedEvent(
        MOSTRO_KINDS.INFO,
        [['y', 'mostro', 'forged-name'], ['z', 'info']],
        '',
        secretKey
      ))),
      created_at: now + 1,
      id: 'f'.repeat(64),
      sig: 'f'.repeat(128)
    };
    const expired = finalizeEvent({
      kind: MOSTRO_KINDS.INFO,
      tags: [
        ['y', 'mostro', 'expired-name'],
        ['z', 'info'],
        ['expiration', String(now - 1)]
      ],
      content: '',
      created_at: now + 2
    }, secretKey);
    config.update({ selectedNodes: [valid.pubkey] });
    (monitor as unknown as { pool: unknown }).pool = {
      query: async () => ({ events: [valid, forged, expired], respondedRelays: new Set(['relay-a']) }),
      setRelays: () => undefined,
      closeAll: () => undefined
    };

    (monitor as unknown as { running: boolean }).running = true;
    await (monitor as unknown as { refreshNodeRelaysAndMetadata: () => Promise<void> })
      .refreshNodeRelaysAndMetadata();
    expect(orders.getNode(valid.pubkey)?.name).toBe('valid-name');
  });

  it('discards an in-flight refresh after stop instead of reinstalling relays', async () => {
    const database = new AppDatabase(':memory:');
    databases.push(database);
    const config = new ConfigStore(database);
    const orders = new OrderRepository(database);
    const monitor = new MostroNostrMonitor(config, orders, new StatsRepository(database));
    monitors.push(monitor);
    const relayEvent = signedEvent(MOSTRO_KINDS.RELAY_LIST, [['r', 'wss://relay.example.com']]);
    config.update({ selectedNodes: [relayEvent.pubkey] });

    let resolveQuery!: (value: { events: NostrEvent[]; respondedRelays: Set<string> }) => void;
    const query = new Promise<{ events: NostrEvent[]; respondedRelays: Set<string> }>((resolve) => {
      resolveQuery = resolve;
    });
    const setRelays = vi.fn();
    (monitor as unknown as { pool: unknown }).pool = {
      query: () => query,
      setRelays,
      closeAll: () => undefined
    };
    (monitor as unknown as { running: boolean }).running = true;
    const refreshing = (monitor as unknown as { refreshNodeRelaysAndMetadata: () => Promise<void> })
      .refreshNodeRelaysAndMetadata();
    await vi.waitFor(() => expect(setRelays).toHaveBeenCalledTimes(0));

    await monitor.stop();
    resolveQuery({ events: [relayEvent], respondedRelays: new Set(['relay-a']) });
    await refreshing;
    expect(setRelays).toHaveBeenCalledTimes(0);
  });

  it('allows reconciliation to retry a revision whose first storage admission failed', () => {
    const database = new AppDatabase(':memory:');
    databases.push(database);
    const config = new ConfigStore(database);
    const orders = new OrderRepository(database);
    const monitor = new MostroNostrMonitor(config, orders, new StatsRepository(database));
    monitors.push(monitor);
    const event = signedEvent(MOSTRO_KINDS.ORDER, [
      ['d', 'retry-order'],
      ['k', 'sell'],
      ['f', 'USD'],
      ['s', 'pending'],
      ['y', 'mostro'],
      ['z', 'order']
    ]);
    const order = parseOrderEvent(event)!;
    const shouldEmit = (retryIfMissing = false) =>
      (monitor as unknown as {
        shouldEmitOrder: (order: NonNullable<ReturnType<typeof parseOrderEvent>>, retry: boolean) => boolean;
      }).shouldEmitOrder(order, retryIfMissing);

    expect(shouldEmit()).toBe(true);
    expect(shouldEmit()).toBe(false);
    expect(shouldEmit(true)).toBe(true);
    expect(orders.upsertOrder(order).accepted).toBe(true);
    expect(shouldEmit(true)).toBe(false);
  });

  it('never accepts loopback/private NIP-65 relays even when allowLocalRelays is enabled', async () => {
    const database = new AppDatabase(':memory:');
    databases.push(database);
    const config = new ConfigStore(database);
    const orders = new OrderRepository(database);
    const monitor = new MostroNostrMonitor(config, orders, new StatsRepository(database));
    monitors.push(monitor);

    const relayEvent = signedEvent(MOSTRO_KINDS.RELAY_LIST, [
      ['r', 'ws://127.0.0.1:7777'],
      ['r', 'wss://192.168.1.5'],
      ['r', 'wss://public.relay.example']
    ]);
    config.update({ allowLocalRelays: true, selectedNodes: [relayEvent.pubkey] });

    const setRelays = vi.fn();
    (monitor as unknown as { pool: unknown }).pool = {
      query: async () => ({ events: [relayEvent], respondedRelays: new Set(['relay-a']) }),
      setRelays,
      closeAll: () => undefined
    };
    (monitor as unknown as { running: boolean }).running = true;

    await (monitor as unknown as { refreshNodeRelaysAndMetadata: () => Promise<void> })
      .refreshNodeRelaysAndMetadata();

    expect(orders.getNode(relayEvent.pubkey)?.relays).toEqual(['wss://public.relay.example']);
    expect(setRelays).toHaveBeenCalledWith(['wss://public.relay.example'], 'nip65', false);
  });
});
