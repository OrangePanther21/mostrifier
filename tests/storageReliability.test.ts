import { afterEach, describe, expect, it } from 'vitest';
import { MostroNodeInfo, MostroOrder } from '../src/nostr/types.js';
import { AppDatabase } from '../src/storage/db.js';
import {
  MAX_DELETE_ATTEMPTS,
  OrderRepository
} from '../src/storage/orderRepo.js';
import { StatsRepository } from '../src/storage/statsRepo.js';

const databases: AppDatabase[] = [];

function createDatabase(): AppDatabase {
  const database = new AppDatabase(':memory:');
  databases.push(database);
  return database;
}

function makeOrder(overrides: Partial<MostroOrder> = {}): MostroOrder {
  const nodePubkey = overrides.nodePubkey || 'a'.repeat(64);
  const orderId = overrides.orderId || 'order-1';
  return {
    orderKey: `${nodePubkey}:${orderId}`,
    orderId,
    eventId: '1'.repeat(64),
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
    publishedAt: 100000,
    expiresAt: Date.now() + 60 * 60 * 1000,
    expiration: null,
    eventCreatedAt: 100,
    ...overrides
  };
}

function makeNode(pubkey: string, lastSeenAt: number): MostroNodeInfo {
  return { pubkey, npub: `npub-${pubkey.slice(0, 8)}`, lastSeenAt };
}

afterEach(() => {
  while (databases.length > 0) databases.pop()!.close();
});

describe('storage event ordering and retention', () => {
  it('rejects stale/duplicate events and resolves equal timestamps by event id', () => {
    const database = createDatabase();
    const repo = new OrderRepository(database);
    const initial = makeOrder({ eventId: 'b'.repeat(64) });

    expect(repo.upsertOrder(initial)).toEqual({
      isNew: true,
      previousStatus: null,
      accepted: true
    });
    expect(
      repo.upsertOrder(
        makeOrder({ eventCreatedAt: 99, eventId: 'f'.repeat(64), status: 'canceled' })
      )
    ).toEqual({ isNew: false, previousStatus: 'pending', accepted: false });
    expect(
      repo.upsertOrder(makeOrder({ eventId: 'a'.repeat(64), status: 'canceled' }))
    ).toEqual({ isNew: false, previousStatus: 'pending', accepted: false });
    expect(
      repo.upsertOrder(makeOrder({ eventId: 'c'.repeat(64), status: 'success' }))
    ).toEqual({ isNew: false, previousStatus: 'pending', accepted: true });
    expect(
      repo.upsertOrder(makeOrder({ eventId: 'c'.repeat(64), status: 'pending' }))
    ).toEqual({ isNew: false, previousStatus: 'success', accepted: false });

    const stored = repo.getOrder(initial.orderKey);
    expect(stored?.status).toBe('success');
    expect(stored?.event_id).toBe('c'.repeat(64));
  });

  it('finds only stale pending orders and treats an empty allowed node list as none', () => {
    const database = createDatabase();
    const repo = new OrderRepository(database);
    const stats = new StatsRepository(database);
    const stale = makeOrder({
      orderId: 'stale',
      eventId: 'a'.repeat(64),
      expiresAt: null,
      expiration: null
    });
    const fresh = makeOrder({ orderId: 'fresh', eventId: 'b'.repeat(64) });
    repo.upsertOrder(stale);
    repo.upsertOrder(fresh);
    database.db
      .prepare('UPDATE tracked_orders SET updated_at = ? WHERE order_key = ?')
      .run(Date.now() - 60_000, stale.orderKey);

    expect(repo.getStalePendingOrders(30_000).map((order) => order.order_key)).toEqual([
      stale.orderKey
    ]);

    stats.recordOffer(stale, 100000);
    stats.recordNodeCheck(stale.nodePubkey, true);
    expect(stats.get24hStats({ allowedNodes: [] })).toEqual({
      offersByCurrency: {},
      nodesSorted: []
    });
  });

  it('bounds tracked orders while preferentially preserving selected and pending orders', () => {
    const database = createDatabase();
    const repo = new OrderRepository(database);
    const selectedNode = 'a'.repeat(64);
    const pendingNode = 'b'.repeat(64);
    const otherNode = 'c'.repeat(64);

    repo.upsertOrder(
      makeOrder({ orderId: 'selected', nodePubkey: selectedNode, status: 'success' })
    );
    repo.upsertOrder(
      makeOrder({ orderId: 'pending', nodePubkey: pendingNode, eventId: '2'.repeat(64) })
    );
    for (let index = 0; index < 3; index++) {
      repo.upsertOrder(
        makeOrder({
          orderId: `old-${index}`,
          nodePubkey: otherNode,
          eventId: `3${index}`.padEnd(64, '0'),
          status: 'canceled'
        })
      );
    }

    expect(repo.enforceTrackedOrderCap(2, [selectedNode])).toBe(3);
    expect(repo.getPendingOrders()).toHaveLength(1);
    expect(repo.getOrder(`${selectedNode}:selected`)).toBeDefined();
    expect(repo.getOrder(`${pendingNode}:pending`)).toBeDefined();
  });

  it('cleans old nodes with selection protection and a hard cap', () => {
    const database = createDatabase();
    const repo = new OrderRepository(database);
    const now = Date.now();
    const selected = 'a'.repeat(64);
    const stale = 'b'.repeat(64);
    const pending = 'c'.repeat(64);
    const recent = 'd'.repeat(64);
    repo.upsertNode(makeNode(selected, 0));
    repo.upsertNode(makeNode(stale, 0));
    repo.upsertNode(makeNode(pending, 0));
    repo.upsertNode(makeNode(recent, now));
    repo.upsertOrder(makeOrder({ nodePubkey: pending, orderId: 'live' }));

    repo.cleanupOldNodes({
      maxAgeMs: 1000,
      protectedPubkeys: [selected],
      maxNodes: 2
    });

    expect(repo.getNode(selected)).toBeDefined();
    expect(repo.getNode(pending)).toBeDefined();
    expect(repo.getNode(stale)).toBeUndefined();
    expect(repo.getNode(recent)).toBeUndefined();
    expect(repo.listNodes()).toHaveLength(2);
  });

  it('persists NIP-40 expiration and enforces write-time order caps', () => {
    const database = createDatabase();
    const repo = new OrderRepository(database);
    const expiration = Date.now() + 60_000;
    const first = makeOrder({ orderId: 'first', expiration });
    expect(repo.upsertOrder(first, [], 1).accepted).toBe(true);
    expect(repo.getOrder(first.orderKey)?.expiration).toBe(expiration);

    const second = makeOrder({
      orderId: 'second',
      nodePubkey: 'b'.repeat(64),
      eventId: '2'.repeat(64)
    });
    expect(repo.upsertOrder(second, [], 1).accepted).toBe(false);
    expect(repo.getOrder(second.orderKey)).toBeUndefined();

    // Stale non-expiring pending orders without receipts are evicted to prevent permanent cap DoS
    const stalePending = makeOrder({
      orderId: 'stale-pending',
      nodePubkey: 'c'.repeat(64),
      eventId: '3'.repeat(64),
      expiresAt: null,
      expiration: null
    });
    database.db.prepare('DELETE FROM tracked_orders').run();
    expect(repo.upsertOrder(stalePending, [], 1).accepted).toBe(true);
    database.db
      .prepare('UPDATE tracked_orders SET updated_at = ? WHERE order_key = ?')
      .run(Date.now() - 25 * 60 * 60 * 1000, stalePending.orderKey);
    const freshAfterStale = makeOrder({
      orderId: 'fresh-after-stale',
      nodePubkey: 'd'.repeat(64),
      eventId: '4'.repeat(64)
    });
    expect(repo.upsertOrder(freshAfterStale, [], 1).accepted).toBe(true);
    expect(repo.getOrder(stalePending.orderKey)).toBeUndefined();
    expect(repo.getOrder(freshAfterStale.orderKey)).toBeDefined();
  });

  it('rejects stale metadata independently by source across repository instances', () => {
    const database = createDatabase();
    const repo = new OrderRepository(database);
    const pubkey = 'a'.repeat(64);
    const newest = { ...makeNode(pubkey, 2000), name: 'newest' };
    expect(repo.upsertNodeEvent(newest, 'info', 2000, 'b'.repeat(64))).toBe(true);
    expect(
      repo.upsertNodeEvent({ ...newest, name: 'stale' }, 'info', 1999, 'f'.repeat(64))
    ).toBe(false);
    expect(
      repo.upsertNodeEvent({ ...newest, name: 'losing-tie' }, 'info', 2000, 'a'.repeat(64))
    ).toBe(false);
    expect(repo.getNode(pubkey)?.name).toBe('newest');
    expect(
      repo.upsertNodeEvent({ ...newest, name: 'winning-tie' }, 'info', 2000, 'c'.repeat(64))
    ).toBe(true);
    expect(repo.getNode(pubkey)?.name).toBe('winning-tie');

    const reopened = new OrderRepository(database);
    expect(
      reopened.upsertNodeEvent({ ...newest, name: 'after-restart-stale' }, 'info', 1999, 'f'.repeat(64))
    ).toBe(false);
    expect(reopened.getNode(pubkey)?.name).toBe('winning-tie');
  });

  it('enforces node admission caps without evicting pending or protected nodes', () => {
    const database = createDatabase();
    const repo = new OrderRepository(database);
    const first = makeNode('a'.repeat(64), Date.now());
    const second = makeNode('b'.repeat(64), Date.now());
    expect(repo.upsertNode(first, { maxNodes: 1 })).toBe(true);
    expect(repo.upsertNode(second, { maxNodes: 1 })).toBe(false);
    expect(repo.getNode(second.pubkey)).toBeUndefined();
  });

  it('never replaces an existing sent-message receipt', () => {
    const database = createDatabase();
    const repo = new OrderRepository(database);
    const order = makeOrder();
    repo.upsertOrder(order);
    const receipt = {
      orderKey: order.orderKey,
      routeId: 'route-1',
      channel: 'telegram' as const,
      targetKey: 'target',
      messageRef: 'first-message'
    };
    expect(repo.recordSentMessage(receipt)).toBe(true);
    expect(repo.recordSentMessage({ ...receipt, messageRef: 'duplicate-message' })).toBe(false);
    expect(repo.getSentMessagesForOrder(order.orderKey).map((row) => row.message_ref)).toEqual([
      'first-message'
    ]);
  });

  it('retains exhausted deletion receipts until explicit administrative cleanup', () => {
    const database = createDatabase();
    const repo = new OrderRepository(database);
    const order = makeOrder({ status: 'canceled' });
    repo.upsertOrder(order);
    repo.recordSentMessage({
      orderKey: order.orderKey,
      routeId: 'route-1',
      channel: 'telegram',
      targetKey: 'target',
      messageRef: 'message'
    });
    const receipt = repo.getSentMessagesForOrder(order.orderKey)[0];
    for (let attempt = 0; attempt < MAX_DELETE_ATTEMPTS; attempt++) {
      repo.markMessageDeletePending(receipt.id);
    }

    expect(repo.getPendingDeletions()).toHaveLength(0);
    expect(repo.getExhaustedDeletionCount()).toBe(1);
    database.db
      .prepare('UPDATE tracked_orders SET updated_at = 0 WHERE order_key = ?')
      .run(order.orderKey);
    expect(repo.cleanupOldInactiveOrders()).toBe(0);
    expect(repo.getOrder(order.orderKey)).toBeDefined();
    expect(repo.getSentMessagesForOrder(order.orderKey)).toHaveLength(1);
    expect(repo.resetExhaustedDeletionRetries()).toBe(1);
    expect(repo.getPendingDeletions()).toHaveLength(1);

    repo.clearAllOrders();
    expect(repo.getOrder(order.orderKey)).toBeUndefined();
  });

  it('tracks offer status transitions and computes outlier-resistant median premiums for listed vs completed trades', () => {
    const database = createDatabase();
    const stats = new StatsRepository(database);
    const nowSec = Math.floor(Date.now() / 1000);

    const o1 = makeOrder({ orderId: 'o1', kind: 'sell', fiatCode: 'CZK', premium: 1, status: 'pending', eventCreatedAt: nowSec });
    const o2 = makeOrder({ orderId: 'o2', kind: 'sell', fiatCode: 'CZK', premium: 2, status: 'pending', eventCreatedAt: nowSec });
    const o3 = makeOrder({ orderId: 'o3', kind: 'sell', fiatCode: 'CZK', premium: 50, status: 'pending', eventCreatedAt: nowSec }); // outlier canceled offer
    const o4 = makeOrder({ orderId: 'o4', kind: 'buy', fiatCode: 'CZK', premium: -1, status: 'pending', eventCreatedAt: nowSec });

    stats.recordOffer(o1, 100_000);
    stats.recordOffer(o2, 200_000);
    stats.recordOffer(o3, 300_000);
    stats.recordOffer(o4, 150_000);

    // Transition o1 -> success, o3 -> canceled, o4 -> expired
    stats.updateOfferStatus(o1.orderKey, 'success');
    stats.updateOfferStatus(o3.orderKey, 'canceled');
    stats.updateOfferStatus(o4.orderKey, 'expired');

    // Also test a completed trade that arrived directly as 'success'
    const o5 = makeOrder({ orderId: 'o5', kind: 'sell', fiatCode: 'CZK', premium: 3, status: 'success', eventCreatedAt: nowSec });
    stats.recordOffer(o5, 250_000);

    const summary = stats.get24hStats();
    const czk = summary.offersByCurrency.CZK;
    expect(czk).toBeDefined();
    expect(czk.sellCount).toBe(4);
    expect(czk.buyCount).toBe(1);
    expect(czk.completedSellCount).toBe(2);
    expect(czk.completedBuyCount).toBe(0);

    // All listed sell premiums: [1, 2, 3, 50] -> median is (2 + 3) / 2 = 2.5 (not skewed by 50)
    expect(czk.premiums.sell.median).toBe(2.5);
    expect(czk.premiums.sell.min).toBe(1);
    expect(czk.premiums.sell.max).toBe(50);

    // Completed sell premiums: [1, 3] -> median is 2
    expect(czk.completedPremiums?.sell.median).toBe(2);
    expect(czk.completedPremiums?.buy.median).toBeNull();
  });
});
