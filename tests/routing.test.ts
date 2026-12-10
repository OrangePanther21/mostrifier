import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import { ChannelRegistry } from '../src/channels/registry.js';
import {
  ChannelMessagePayload,
  ChannelStatus,
  NotificationChannel,
  SentMessageReceipt
} from '../src/channels/types.js';
import { AppConfig, AppConfigSchema, ChannelType, RouteRule } from '../src/config/schema.js';
import { ConfigStore } from '../src/config/store.js';
import { MostroOrder } from '../src/nostr/types.js';
import { PriceService } from '../src/pricing/priceService.js';
import { OrderDispatcher } from '../src/routing/dispatcher.js';
import { matchRoutesForOrder } from '../src/routing/router.js';
import { AppDatabase } from '../src/storage/db.js';
import { OrderRepository } from '../src/storage/orderRepo.js';
import { StatsRepository } from '../src/storage/statsRepo.js';

class FakeChannel extends EventEmitter implements NotificationChannel {
  public sent: Array<{ route: RouteRule; payload: ChannelMessagePayload; ref: string }> = [];
  public deleted: Array<{ targetKey: string; messageRef: string }> = [];
  private ready = true;
  private counter = 0;

  constructor(public readonly id: ChannelType, public readonly name: string) {
    super();
  }

  async start() {
    this.ready = true;
  }
  async stop() {
    this.ready = false;
  }
  isReady() {
    return this.ready;
  }
  setReady(val: boolean) {
    this.ready = val;
  }
  getStatus(): ChannelStatus {
    return { id: this.id, name: this.name, enabled: true, state: this.ready ? 'connected' : 'disconnected' };
  }
  async send(route: RouteRule, payload: ChannelMessagePayload): Promise<SentMessageReceipt> {
    const ref = `${this.id}-msg-${++this.counter}`;
    const targetKey = `${this.id}-target-${route.id}`;
    this.sent.push({ route, payload, ref });
    return { targetKey, messageRef: ref };
  }
  async deleteMessage(targetKey: string, messageRef: string): Promise<boolean> {
    this.deleted.push({ targetKey, messageRef });
    return true;
  }
  async pinMessage(): Promise<boolean> {
    return true;
  }
  async sendTest(): Promise<void> {}
}

function makeOrder(overrides: Partial<MostroOrder> = {}): MostroOrder {
  const pubkey = 'a'.repeat(64);
  const orderId = overrides.orderId || 'ord-1';
  return {
    orderKey: `${pubkey}:${orderId}`,
    orderId,
    nodePubkey: pubkey,
    nodeNpub: 'npub1mock',
    nodeName: 'TestMostro',
    kind: 'sell',
    status: 'pending',
    fiatCode: 'EUR',
    fiatAmount: 100,
    minAmount: null,
    maxAmount: null,
    isRange: false,
    satsAmount: 110000,
    premium: 1.5,
    paymentMethods: ['SEPA'],
    rating: { totalReviews: 10, totalRating: 4.9, days: 120 },
    network: 'mainnet',
    layer: 'lightning',
    publishedAt: Date.now(),
    expiresAt: Date.now() + 3600_000,
    expiration: Date.now() + 7200_000,
    eventCreatedAt: Math.floor(Date.now() / 1000),
    ...overrides
  };
}

describe('Routing & Parallel Multi-Channel Dispatch', () => {
  it('matches routes by currency, side, node, and channel enablement', () => {
    const cfg: AppConfig = AppConfigSchema.parse({
      botEnabled: true,
      nodeMonitorMode: 'all',
      channels: {
        whatsapp: { enabled: true },
        telegram: { enabled: true, botToken: 'fake' },
        signal: { enabled: true, apiUrl: 'http://signal-api:8080', phoneNumber: '' }
      },
      routes: [
        {
          id: 'r-eur-wa',
          name: 'EUR WA',
          enabled: true,
          channel: 'whatsapp',
          currencies: ['EUR'],
          side: 'all',
          language: 'EN'
        },
        {
          id: 'r-usd-tg',
          name: 'USD TG',
          enabled: true,
          channel: 'telegram',
          currencies: ['USD'],
          side: 'all',
          language: 'EN'
        },
        {
          id: 'r-all-sell-tg',
          name: 'All Sells TG',
          enabled: true,
          channel: 'telegram',
          currencies: [],
          side: 'sell',
          language: 'ES'
        },
        {
          id: 'r-eur-sig',
          name: 'EUR Signal',
          enabled: true,
          channel: 'signal',
          signalTarget: { kind: 'group', groupId: 'group.test' },
          currencies: ['EUR'],
          side: 'sell',
          language: 'EN'
        },
        {
          id: 'r-buy-only',
          name: 'Buy Only',
          enabled: true,
          channel: 'whatsapp',
          currencies: ['EUR'],
          side: 'buy',
          language: 'EN'
        }
      ]
    });

    const sellEur = makeOrder({ fiatCode: 'EUR', kind: 'sell' });
    const matched = matchRoutesForOrder(sellEur, cfg).map((r) => r.id);
    expect(matched).toEqual(['r-eur-wa', 'r-all-sell-tg', 'r-eur-sig']);
  });

  it('fans out in parallel to WhatsApp & Telegram, deduplicates, and auto-deletes when taken', async () => {
    const db = new AppDatabase(':memory:');
    const configStore = new ConfigStore(db);
    const orderRepo = new OrderRepository(db);
    const statsRepo = new StatsRepository(db);
    const priceService = new PriceService();
    priceService.setTrustedNostrNodes(['a'.repeat(64)]);
    priceService.updateFromNostr({
      nodePubkey: 'a'.repeat(64),
      publishedAt: Date.now(),
      source: 'test',
      rates: { EUR: 88000, USD: 95000 }
    });

    configStore.update({
      botEnabled: true,
      nodeMonitorMode: 'all',
      channels: {
        whatsapp: { enabled: true },
        telegram: { enabled: true, botToken: '123:abc' }
      },
      routes: [
        {
          id: 'wa-eur',
          name: 'WA EUR Group',
          enabled: true,
          channel: 'whatsapp',
          whatsappTarget: { kind: 'group', groupName: 'EUR Traders' },
          currencies: ['EUR'],
          nodes: [],
          side: 'all',
          language: 'EN',
          deleteInactive: true,
          dailySummary: true
        },
        {
          id: 'tg-all',
          name: 'TG All',
          enabled: true,
          channel: 'telegram',
          telegramTarget: { chatId: '@mostro_eur' },
          currencies: [],
          nodes: [],
          side: 'all',
          language: 'ES',
          deleteInactive: true,
          dailySummary: true,
          includeHashtags: true
        }
      ]
    });

    const channels = new ChannelRegistry();
    const wa = new FakeChannel('whatsapp', 'WhatsApp');
    const tg = new FakeChannel('telegram', 'Telegram');
    channels.register(wa);
    channels.register(tg);

    const dispatcher = new OrderDispatcher(configStore, orderRepo, statsRepo, channels, priceService);

    const order = makeOrder();
    await dispatcher.handleOrderEvent(order);

    // Sent to both channels; per-route includeHashtags respected and UUID omitted in Telegram
    expect(wa.sent).toHaveLength(1);
    expect(tg.sent).toHaveLength(1);
    expect(wa.sent[0].payload.text).toContain('*🔴 SELL Order (TestMostro)*');
    expect(wa.sent[0].payload.text).not.toContain('#SELLEUR');
    expect(tg.sent[0].payload.html).toContain('<b>🔴 Orden de VENTA (TestMostro)</b>');
    expect(tg.sent[0].payload.html).toContain('#SELLEUR');
    expect(tg.sent[0].payload.html).not.toContain('ord-1');
    expect(tg.sent[0].payload.button?.url).toContain('ord-1');

    // Duplicate event for same order must NOT re-send
    await dispatcher.handleOrderEvent({ ...order, eventCreatedAt: order.eventCreatedAt + 5 });
    expect(wa.sent).toHaveLength(1);
    expect(tg.sent).toHaveLength(1);

    // Order becomes in-progress -> deletes from both WhatsApp and Telegram
    await dispatcher.handleOrderEvent({
      ...order,
      status: 'in-progress',
      eventCreatedAt: order.eventCreatedAt + 10
    });

    expect(wa.deleted).toHaveLength(1);
    expect(tg.deleted).toHaveLength(1);
    expect(orderRepo.getSentMessagesForOrder(order.orderKey)).toHaveLength(0);

    // Verify 24h stats recorded the order once
    const stats = statsRepo.get24hStats();
    expect(stats.offersByCurrency.EUR.sellCount).toBe(1);
    expect(stats.offersByCurrency.EUR.totalVolumeSats).toBe(110000);

    db.close();
  });

  it('queues deletions for retry when a channel is temporarily disconnected', async () => {
    const db = new AppDatabase(':memory:');
    const configStore = new ConfigStore(db);
    const orderRepo = new OrderRepository(db);
    const statsRepo = new StatsRepository(db);
    const priceService = new PriceService();
    vi.spyOn(priceService, 'getBtcPrice').mockResolvedValue({ price: 90000, source: 'mostro-nostr' });

    configStore.update({
      botEnabled: true,
      nodeMonitorMode: 'all',
      channels: { whatsapp: { enabled: true }, telegram: { enabled: false, botToken: '' } },
      routes: [
        {
          id: 'wa-1',
          name: 'WA',
          enabled: true,
          channel: 'whatsapp',
          whatsappTarget: { kind: 'group', groupName: 'Test' },
          currencies: [],
          nodes: [],
          side: 'all',
          language: 'EN',
          deleteInactive: true,
          dailySummary: true
        }
      ]
    });

    const channels = new ChannelRegistry();
    const wa = new FakeChannel('whatsapp', 'WhatsApp');
    channels.register(wa);

    const dispatcher = new OrderDispatcher(configStore, orderRepo, statsRepo, channels, priceService);
    const order = makeOrder({ orderId: 'retry-1' });
    await dispatcher.handleOrderEvent(order);
    expect(wa.sent).toHaveLength(1);

    // Disconnect WA before order is canceled
    wa.setReady(false);
    await dispatcher.handleOrderEvent({
      ...order,
      status: 'canceled',
      eventCreatedAt: order.eventCreatedAt + 20
    });
    expect(wa.deleted).toHaveLength(0);
    expect(orderRepo.getPendingDeletions()).toHaveLength(1);

    // Reconnect WA and run retry
    wa.setReady(true);
    await dispatcher.retryPendingDeletions();
    expect(wa.deleted).toHaveLength(1);
    expect(orderRepo.getPendingDeletions()).toHaveLength(0);

    db.close();
  });

  it('filters 24h stats strictly to allowed/selected nodes', () => {
    const db = new AppDatabase(':memory:');
    const statsRepo = new StatsRepository(db);
    const nodeA = 'a'.repeat(64);
    const nodeB = 'b'.repeat(64);

    statsRepo.recordOffer(makeOrder({ orderId: 'o1', nodePubkey: nodeA, orderKey: `${nodeA}:o1`, fiatCode: 'EUR' }), 100000);
    statsRepo.recordOffer(makeOrder({ orderId: 'o2', nodePubkey: nodeB, orderKey: `${nodeB}:o2`, fiatCode: 'USD' }), 200000);
    statsRepo.recordNodeCheck(nodeA, true);
    statsRepo.recordNodeCheck(nodeB, true);

    const filtered = statsRepo.get24hStats({ allowedNodes: [nodeA] });
    expect(Object.keys(filtered.offersByCurrency)).toEqual(['EUR']);
    expect(filtered.nodesSorted.map((n) => n.pubkey)).toEqual([nodeA]);

    db.close();
  });
});
