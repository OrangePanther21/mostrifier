import { EventEmitter } from 'events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChannelRegistry } from '../src/channels/registry.js';
import {
  ChannelMessagePayload,
  ChannelStatus,
  NotificationChannel,
  SentMessageReceipt
} from '../src/channels/types.js';
import { RouteRule } from '../src/config/schema.js';
import { ConfigStore } from '../src/config/store.js';
import { MostroOrder } from '../src/nostr/types.js';
import { PriceService } from '../src/pricing/priceService.js';
import { OrderDispatcher } from '../src/routing/dispatcher.js';
import { AppDatabase } from '../src/storage/db.js';
import { OrderRepository } from '../src/storage/orderRepo.js';
import { StatsRepository } from '../src/storage/statsRepo.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

class ControlledChannel extends EventEmitter implements NotificationChannel {
  readonly id = 'whatsapp' as const;
  readonly name = 'Controlled WhatsApp';
  readonly sent: Array<{ route: RouteRule; payload: ChannelMessagePayload; ref: string }> = [];
  readonly deleted: string[] = [];
  sendHandler?: (ref: string) => Promise<void>;
  private counter = 0;

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  isReady(): boolean {
    return true;
  }
  getStatus(): ChannelStatus {
    return { id: this.id, name: this.name, enabled: true, state: 'connected' };
  }
  async send(route: RouteRule, payload: ChannelMessagePayload): Promise<SentMessageReceipt> {
    const ref = `message-${++this.counter}`;
    this.sent.push({ route, payload, ref });
    await this.sendHandler?.(ref);
    return { targetKey: 'test-target', messageRef: ref };
  }
  async deleteMessage(_targetKey: string, messageRef: string): Promise<boolean> {
    this.deleted.push(messageRef);
    return true;
  }
  async pinMessage(): Promise<boolean> {
    return true;
  }
  async sendTest(): Promise<void> {}
}

function makeOrder(overrides: Partial<MostroOrder> = {}): MostroOrder {
  const nodePubkey = overrides.nodePubkey || 'a'.repeat(64);
  const orderId = overrides.orderId || 'order-1';
  return {
    orderKey: overrides.orderKey || `${nodePubkey}:${orderId}`,
    orderId,
    eventId: 'a'.repeat(64),
    nodePubkey,
    nodeNpub: 'npub1test',
    kind: 'sell',
    status: 'pending',
    fiatCode: 'EUR',
    fiatAmount: 100,
    minAmount: null,
    maxAmount: null,
    isRange: false,
    satsAmount: 100000,
    premium: 1,
    paymentMethods: ['SEPA'],
    rating: null,
    network: 'mainnet',
    layer: 'lightning',
    publishedAt: Date.now(),
    expiresAt: Date.now() + 60 * 60 * 1000,
    expiration: null,
    eventCreatedAt: 100,
    ...overrides
  };
}

const databases: AppDatabase[] = [];

function createHarness() {
  const database = new AppDatabase(':memory:');
  databases.push(database);
  const configStore = new ConfigStore(database);
  const orderRepo = new OrderRepository(database);
  const statsRepo = new StatsRepository(database);
  const priceService = new PriceService();
  const channel = new ControlledChannel();
  const channels = new ChannelRegistry();
  channels.register(channel);
  configStore.update({
    botEnabled: true,
    nodeMonitorMode: 'all',
    channels: {
      whatsapp: { enabled: true },
      telegram: { enabled: false, botToken: '' }
    },
    routes: [
      {
        id: 'route-1',
        name: 'Test route',
        enabled: true,
        channel: 'whatsapp',
        whatsappTarget: { kind: 'group', groupJid: 'test@g.us' },
        currencies: [],
        nodes: [],
        side: 'all',
        language: 'EN',
        deleteInactive: true,
        dailySummary: false
      }
    ]
  });
  const dispatcher = new OrderDispatcher(configStore, orderRepo, statsRepo, channels, priceService);
  return { database, configStore, orderRepo, statsRepo, priceService, channel, dispatcher };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (databases.length > 0) databases.pop()!.close();
});

describe('dispatcher ordering and shutdown reliability', () => {
  it('does not send an older revision while a newer event is queued', async () => {
    const { orderRepo, priceService, channel, dispatcher } = createHarness();
    const price = deferred<{ price: number; source: string }>();
    vi.spyOn(priceService, 'getCachedBtcPrice').mockReturnValue(null);
    const freshPrice = vi.spyOn(priceService, 'getBtcPrice').mockReturnValue(price.promise);
    const oldOrder = makeOrder();
    const oldHandling = dispatcher.handleOrderEvent(oldOrder);
    await vi.waitFor(() => expect(freshPrice).toHaveBeenCalledTimes(1));

    const newOrder = makeOrder({
      eventCreatedAt: 101,
      eventId: 'b'.repeat(64),
      fiatAmount: 200
    });
    const newHandling = dispatcher.handleOrderEvent(newOrder);
    price.resolve({ price: 90000, source: 'test' });
    await Promise.all([oldHandling, newHandling]);

    expect(channel.sent).toHaveLength(1);
    expect(channel.sent[0].payload.text).toContain('200');
    expect(orderRepo.getOrder(newOrder.orderKey)?.event_id).toBe(newOrder.eventId);
  });

  it('serializes duplicate concurrent events into one external send', async () => {
    const { priceService, channel, dispatcher } = createHarness();
    vi.spyOn(priceService, 'getCachedBtcPrice').mockReturnValue(90000);
    const gate = deferred<void>();
    channel.sendHandler = () => gate.promise;
    const order = makeOrder();

    const first = dispatcher.handleOrderEvent(order);
    const duplicate = dispatcher.handleOrderEvent(order);
    await vi.waitFor(() => expect(channel.sent).toHaveLength(1));
    gate.resolve();
    await Promise.all([first, duplicate]);

    expect(channel.sent).toHaveLength(1);
  });

  it('deletes a receipt returned after a newer revision arrives, then sends only the current one', async () => {
    const { orderRepo, priceService, channel, dispatcher } = createHarness();
    vi.spyOn(priceService, 'getCachedBtcPrice').mockReturnValue(90000);
    const firstSend = deferred<void>();
    channel.sendHandler = (ref) => (ref === 'message-1' ? firstSend.promise : Promise.resolve());
    const oldOrder = makeOrder();
    const oldHandling = dispatcher.handleOrderEvent(oldOrder);
    await vi.waitFor(() => expect(channel.sent).toHaveLength(1));

    const newOrder = makeOrder({ eventCreatedAt: 101, eventId: 'b'.repeat(64) });
    const newHandling = dispatcher.handleOrderEvent(newOrder);
    firstSend.resolve();
    await Promise.all([oldHandling, newHandling]);

    expect(channel.sent).toHaveLength(2);
    expect(channel.deleted).toEqual(['message-1']);
    expect(orderRepo.getSentMessagesForOrder(newOrder.orderKey).map((message) => message.message_ref)).toEqual([
      'message-2'
    ]);
  });

  it('deletes a returned message if its receipt cannot be persisted', async () => {
    const { orderRepo, priceService, channel, dispatcher } = createHarness();
    vi.spyOn(priceService, 'getCachedBtcPrice').mockReturnValue(90000);
    vi.spyOn(orderRepo, 'recordSentMessage').mockImplementation(() => {
      throw new Error('order cleared during send');
    });

    await dispatcher.handleOrderEvent(makeOrder());
    expect(channel.sent).toHaveLength(1);
    expect(channel.deleted).toEqual(['message-1']);
  });

  it('does not send a queued order after its node is deselected', async () => {
    const { configStore, priceService, channel, dispatcher } = createHarness();
    const order = makeOrder();
    configStore.update({ nodeMonitorMode: 'selected', selectedNodes: [order.nodePubkey] });

    const price = deferred<{ price: number; source: string }>();
    vi.spyOn(priceService, 'getCachedBtcPrice').mockReturnValue(null);
    const freshPrice = vi.spyOn(priceService, 'getBtcPrice').mockReturnValue(price.promise);
    const handling = dispatcher.handleOrderEvent(order);
    await vi.waitFor(() => expect(freshPrice).toHaveBeenCalledTimes(1));

    configStore.update({ selectedNodes: [] });
    price.resolve({ price: 90000, source: 'test' });
    await handling;
    expect(channel.sent).toHaveLength(0);
  });

  it('bounds drain and completes once the in-flight send finishes', async () => {
    const { priceService, channel, dispatcher } = createHarness();
    vi.spyOn(priceService, 'getCachedBtcPrice').mockReturnValue(90000);
    const gate = deferred<void>();
    channel.sendHandler = () => gate.promise;
    const handling = dispatcher.handleOrderEvent(makeOrder());
    await vi.waitFor(() => expect(channel.sent).toHaveLength(1));

    await expect(dispatcher.drain(20)).resolves.toBe(false);
    gate.resolve();
    await handling;
    await expect(dispatcher.drain(100)).resolves.toBe(true);
  });

  it('updates stats_offers status when an order transitions to success or canceled', async () => {
    const { statsRepo, priceService, dispatcher } = createHarness();
    const base = Math.floor(Date.now() / 1000) - 60;
    vi.spyOn(priceService, 'getCachedBtcPrice').mockReturnValue(90000);

    const pendingOrder = makeOrder({ orderId: 'settled-1', premium: 1.5, eventCreatedAt: base });
    await dispatcher.handleOrderEvent(pendingOrder);

    const outlierOrder = makeOrder({
      orderId: 'canceled-1',
      eventId: 'c'.repeat(64),
      premium: 25,
      eventCreatedAt: base
    });
    await dispatcher.handleOrderEvent(outlierOrder);

    // Mark settled-1 as success and canceled-1 as canceled
    await dispatcher.handleOrderEvent(
      makeOrder({
        orderId: 'settled-1',
        eventId: 'b'.repeat(64),
        premium: 1.5,
        status: 'success',
        eventCreatedAt: base + 5
      })
    );
    await dispatcher.handleOrderEvent(
      makeOrder({
        orderId: 'canceled-1',
        eventId: 'd'.repeat(64),
        premium: 25,
        status: 'canceled',
        eventCreatedAt: base + 5
      })
    );

    const stats = statsRepo.get24hStats();
    expect(stats.offersByCurrency.EUR.completedSellCount).toBe(1);
    expect(stats.offersByCurrency.EUR.completedPremiums?.sell.median).toBe(1.5);
    expect(stats.offersByCurrency.EUR.sellCount).toBe(2);
  });
});
