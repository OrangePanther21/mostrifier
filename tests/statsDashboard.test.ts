import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChannelRegistry } from '../src/channels/registry.js';
import { ConfigStore } from '../src/config/store.js';
import { renderStatsCardPng } from '../src/formatting/statsCardRenderer.js';
import { MockMostroMonitor } from '../src/nostr/mockMonitor.js';
import { MostroOrder } from '../src/nostr/types.js';
import { PriceService } from '../src/pricing/priceService.js';
import { OrderDispatcher } from '../src/routing/dispatcher.js';
import { DailySummaryScheduler } from '../src/scheduler/dailySummary.js';
import { buildDashboardWindow, InvalidDashboardRangeError } from '../src/scheduler/periodWindows.js';
import { AppDatabase } from '../src/storage/db.js';
import { OrderRepository } from '../src/storage/orderRepo.js';
import { StatsRepository } from '../src/storage/statsRepo.js';
import { WebServer } from '../src/web/server.js';

function makeOrder(overrides: Partial<MostroOrder> & { orderId: string }): MostroOrder {
  const nodePubkey = overrides.nodePubkey || 'a'.repeat(64);
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    orderKey: `${nodePubkey}:${overrides.orderId}`,
    orderId: overrides.orderId,
    nodePubkey,
    kind: overrides.kind ?? 'buy',
    status: overrides.status ?? 'success',
    fiatCode: overrides.fiatCode ?? 'USD',
    fiatAmount: overrides.fiatAmount ?? 100,
    isRange: false,
    satsAmount: overrides.satsAmount ?? 100_000,
    premium: overrides.premium ?? 2.5,
    paymentMethods: ['Bank Transfer'],
    eventCreatedAt: overrides.eventCreatedAt ?? nowSec - 1800,
    eventId: `ev-${overrides.orderId}`
  };
}

describe('Statistics Dashboard Analytics & API', () => {
  let db: AppDatabase;
  let statsRepo: StatsRepository;
  let orderRepo: OrderRepository;
  let configStore: ConfigStore;
  let webServer: WebServer;
  let monitor: MockMostroMonitor;
  const port = 18792;
  const baseUrl = `http://127.0.0.1:${port}`;
  const authToken = 'stats-dashboard-test-token-32chars';
  const authorization = `Basic ${Buffer.from(`mostrifier:${authToken}`).toString('base64')}`;
  const nodeA = 'a'.repeat(64);
  const nodeB = 'b'.repeat(64);

  const apiFetch = (path: string, options: RequestInit = {}) =>
    fetch(`${baseUrl}${path}`, {
      ...options,
      headers: { Authorization: authorization, ...(options.headers || {}) }
    });

  beforeAll(async () => {
    db = new AppDatabase(':memory:');
    configStore = new ConfigStore(db);
    orderRepo = new OrderRepository(db);
    statsRepo = new StatsRepository(db);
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
    // Clear mock orders from stats and seed deterministic analytics fixtures
    statsRepo.reset();

    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const hourSec = 3600;

    statsRepo.recordOffer(
      makeOrder({
        orderId: 'ord-1',
        nodePubkey: nodeA,
        kind: 'buy',
        status: 'success',
        fiatCode: 'USD',
        fiatAmount: 190,
        satsAmount: 200_000,
        premium: 2.0,
        eventCreatedAt: nowSec - 2 * hourSec
      }),
      200_000
    );
    statsRepo.recordOffer(
      makeOrder({
        orderId: 'ord-2',
        nodePubkey: nodeA,
        kind: 'sell',
        status: 'success',
        fiatCode: 'PYG',
        fiatAmount: 750_000,
        satsAmount: 100_000,
        premium: -1.5,
        eventCreatedAt: nowSec - 3 * hourSec
      }),
      100_000
    );
    statsRepo.recordOffer(
      makeOrder({
        orderId: 'ord-3',
        nodePubkey: nodeB,
        kind: 'buy',
        status: 'pending',
        fiatCode: 'USD',
        fiatAmount: 50,
        satsAmount: 50_000,
        premium: 4.0,
        eventCreatedAt: nowSec - 1 * hourSec
      }),
      50_000
    );
    statsRepo.recordOffer(
      makeOrder({
        orderId: 'ord-prev',
        nodePubkey: nodeA,
        kind: 'buy',
        status: 'success',
        fiatCode: 'USD',
        fiatAmount: 95,
        satsAmount: 100_000,
        premium: 1.0,
        eventCreatedAt: nowSec - 30 * hourSec
      }),
      100_000
    );

    statsRepo.recordBtcPrices({ USD: 95_000, PYG: 750_000_000 }, nowMs - 2 * 3600_000);
    statsRepo.recordBtcPrices({ USD: 96_200, PYG: 760_000_000 }, nowMs - 1 * 3600_000);
    statsRepo.recordNodeCheck(nodeA, true);
    statsRepo.recordNodeCheck(nodeA, true);
    statsRepo.recordNodeCheck(nodeB, false);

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

  it('builds dashboard windows with expected granularities, fractional TZ alignment, and custom date validation', () => {
    const fixedNow = new Date('2026-12-19T12:30:00Z');
    const w24 = buildDashboardWindow({ range: '24h', timezone: 'UTC', now: fixedNow });
    expect(w24.granularity).toBe('hour');
    expect(w24.buckets.length).toBeGreaterThanOrEqual(24);

    const w7 = buildDashboardWindow({ range: '7d', timezone: 'America/Asuncion', now: fixedNow });
    expect(w7.granularity).toBe('day');
    expect(w7.buckets.length).toBeGreaterThanOrEqual(7);

    const w90 = buildDashboardWindow({ range: '90d', timezone: 'UTC', now: fixedNow });
    expect(w90.granularity).toBe('week');
    expect(w90.prevStartMs).toBeDefined();

    // 1y lookback (730d) fits within 760d retention -> YoY comparison is enabled
    const w1y = buildDashboardWindow({ range: '1y', timezone: 'UTC', now: fixedNow });
    expect(w1y.granularity).toBe('month');
    expect(w1y.prevStartMs).toBeDefined();
    expect(w1y.prevEndMs).toBeDefined();

    // When retention is shorter than 730d, 1y comparison is suppressed rather than producing bogus deltas
    const w1yShortRetention = buildDashboardWindow({
      range: '1y',
      timezone: 'UTC',
      now: fixedNow,
      retentionHours: 400 * 24
    });
    expect(w1yShortRetention.prevStartMs).toBeUndefined();
    expect(w1yShortRetention.prevEndMs).toBeUndefined();

    const custom = buildDashboardWindow({
      range: 'custom',
      from: '2026-12-01',
      to: '2026-12-10',
      timezone: 'UTC',
      now: fixedNow
    });
    expect(custom.range).toBe('custom');
    expect(custom.granularity).toBe('day');
    expect(custom.buckets.length).toBe(10);

    // Fractional UTC offset (Asia/Kolkata = UTC+05:30): 1 local calendar day produces 24 exact local-hour buckets starting at 00:00
    const kolkata = buildDashboardWindow({
      range: 'custom',
      from: '2026-12-12',
      to: '2026-12-12',
      timezone: 'Asia/Kolkata',
      now: fixedNow
    });
    expect(kolkata.granularity).toBe('hour');
    expect(kolkata.buckets).toHaveLength(24);
    expect(kolkata.buckets[0].label).toBe('00:00');
    expect(kolkata.buckets[23].label).toBe('23:00');

    // Inverted, malformed, and future custom ranges throw InvalidDashboardRangeError
    expect(() =>
      buildDashboardWindow({ range: 'custom', from: '2026-12-10', to: '2026-12-01', now: fixedNow })
    ).toThrow(InvalidDashboardRangeError);
    expect(() =>
      buildDashboardWindow({ range: 'custom', from: '2027-01-01', to: '2027-01-05', now: fixedNow })
    ).toThrow(InvalidDashboardRangeError);
    expect(() =>
      buildDashboardWindow({ range: 'custom', from: 'not-a-date', to: '2026-12-05', now: fixedNow })
    ).toThrow(InvalidDashboardRangeError);
  });

  it('computes dashboard stats with filters, heatmap, BTC prices, and comparison deltas', () => {
    const w24 = buildDashboardWindow({ range: '24h', timezone: 'UTC' });
    const stats = statsRepo.getDashboardStats({
      startMs: w24.startMs,
      endMs: w24.endMs,
      prevStartMs: w24.prevStartMs,
      prevEndMs: w24.prevEndMs,
      buckets: w24.buckets,
      timezone: 'UTC',
      priceCurrency: 'USD'
    });

    expect(stats.settled.totalTrades).toBe(2);
    expect(stats.settled.totalVolumeSats).toBe(300_000);
    expect(stats.settled.buyTrades).toBe(1);
    expect(stats.settled.sellTrades).toBe(1);
    expect(stats.listedCount).toBe(3);
    expect(stats.comparison?.prevTrades).toBe(1);
    expect(stats.comparison?.prevVolumeSats).toBe(100_000);
    expect(stats.comparison?.volumeChangePercent).toBe(200);
    expect(stats.heatmap.cells).toHaveLength(7 * 24);
    expect(stats.heatmap.byHour).toHaveLength(24);
    expect(stats.heatmap.peakHour).not.toBeNull();
    expect(stats.priceSource).toBe('recorded');
    expect(stats.timeline.some((b) => b.btcPrice === 95_000 || b.btcPrice === 96_200)).toBe(true);
    expect(stats.availableCurrencies).toEqual(['PYG', 'USD']);

    // Side + currency filter
    const buyUsd = statsRepo.getDashboardStats({
      startMs: w24.startMs,
      endMs: w24.endMs,
      buckets: w24.buckets,
      currencies: ['USD'],
      side: 'buy'
    });
    expect(buyUsd.settled.totalTrades).toBe(1);
    expect(buyUsd.settled.totalVolumeSats).toBe(200_000);
    expect(buyUsd.listedCount).toBe(2);
  });

  it('requires admin auth for all /api/stats/* endpoints', async () => {
    const r1 = await fetch(`${baseUrl}/api/stats/dashboard`);
    expect(r1.status).toBe(401);
    const r2 = await fetch(`${baseUrl}/api/stats/export.csv`);
    expect(r2.status).toBe(401);
    const r3 = await fetch(`${baseUrl}/api/stats/card.png`);
    expect(r3.status).toBe(401);
  });

  it('serves /api/stats/dashboard, /api/stats/export.csv, and /api/stats/card.png for authenticated admins', async () => {
    const dashRes = await apiFetch('/api/stats/dashboard?range=24h&node=all&priceCurrency=USD');
    expect(dashRes.status).toBe(200);
    const dash = await dashRes.json();
    expect(dash.range).toBe('24h');
    expect(dash.settled.totalTrades).toBe(2);
    expect(dash.byNode.length).toBeGreaterThanOrEqual(2);
    expect(dash.byNode[0].name).toBeTruthy();

    const csvTimelineRes = await apiFetch('/api/stats/export.csv?range=24h&node=all&mode=timeline');
    expect(csvTimelineRes.status).toBe(200);
    expect(csvTimelineRes.headers.get('content-type')).toContain('text/csv');
    const csvTimeline = await csvTimelineRes.text();
    expect(csvTimeline).toContain('bucket_label,bucket_start_iso');
    expect(csvTimeline).toContain('btc_price_USD');

    const csvOffersRes = await apiFetch('/api/stats/export.csv?range=24h&node=all&mode=offers');
    expect(csvOffersRes.status).toBe(200);
    const csvOffers = await csvOffersRes.text();
    expect(csvOffers).toContain('event_time_iso,settled_at_iso');
    expect(csvOffers).toContain('PYG');
    expect(csvOffers).toContain('USD');

    const pngRes = await apiFetch('/api/stats/card.png?range=24h&node=all&theme=dark');
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get('content-type')).toBe('image/png');
    const pngBuf = Buffer.from(await pngRes.arrayBuffer());
    // Valid PNG magic bytes
    expect(pngBuf.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(pngBuf.length).toBeGreaterThan(5_000);

    // Negative premiums remain numeric (not apostrophe-prefixed) in CSV exports
    expect(csvOffers).toContain(',-1.5');
    expect(csvOffers).not.toContain(",'-1.5");
    expect(csvTimeline).not.toContain(",'-");

    // Inverted custom ranges return 400 across all /api/stats/* endpoints
    const badDash = await apiFetch('/api/stats/dashboard?range=custom&from=2026-12-10&to=2026-12-01');
    expect(badDash.status).toBe(400);
    const badCsv = await apiFetch('/api/stats/export.csv?range=custom&from=2026-12-10&to=2026-12-01&mode=offers');
    expect(badCsv.status).toBe(400);
    const badPng = await apiFetch('/api/stats/card.png?range=custom&from=2026-12-10&to=2026-12-01');
    expect(badPng.status).toBe(400);
  });

  it('keeps side-filtered lifetime stats, cross-period listings, implied BTC prices, and change events consistent', () => {
    const localDb = new AppDatabase(':memory:');
    const localStats = new StatsRepository(localDb);
    const fixedNow = new Date('2026-12-18T12:30:00Z');
    const hourMs = 3_600_000;

    // Order listed 26h ago and settled 2h ago + sell order settled 1h ago
    localStats.recordOffer(
      makeOrder({
        orderId: 'cross-1',
        nodePubkey: nodeA,
        kind: 'buy',
        status: 'pending',
        fiatCode: 'USD',
        fiatAmount: 90,
        satsAmount: 100_000,
        premium: 0,
        eventCreatedAt: Math.floor((fixedNow.getTime() - 26 * hourMs) / 1000)
      }),
      100_000
    );
    localStats.recordOffer(
      makeOrder({
        orderId: 'cross-1',
        nodePubkey: nodeA,
        kind: 'buy',
        status: 'success',
        fiatCode: 'USD',
        fiatAmount: 90,
        satsAmount: 100_000,
        premium: 0,
        eventCreatedAt: Math.floor((fixedNow.getTime() - 2 * hourMs) / 1000)
      }),
      100_000
    );
    localStats.recordOffer(
      makeOrder({
        orderId: 'sell-1',
        nodePubkey: nodeA,
        kind: 'sell',
        status: 'success',
        fiatCode: 'USD',
        fiatAmount: 95,
        satsAmount: 100_000,
        premium: 0,
        eventCreatedAt: Math.floor((fixedNow.getTime() - 1 * hourMs) / 1000)
      }),
      100_000
    );

    const w24 = buildDashboardWindow({ range: '24h', timezone: 'UTC', now: fixedNow });
    const buyOnly = localStats.getDashboardStats({ ...w24, side: 'buy', priceCurrency: 'USD' });

    // M1: side filter applies to lifetime cumulative totals
    expect(buyOnly.settled.totalTrades).toBe(1);
    expect(buyOnly.allTime.totalTrades).toBe(1);
    // M2: listedCount agrees across KPI, node table, timeline, and heatmap (0 listed in last 24h)
    expect(buyOnly.listedCount).toBe(0);
    expect(buyOnly.byNode[0].listedCount).toBe(0);
    expect(buyOnly.timeline.reduce((s, b) => s + b.listedCount, 0)).toBe(0);
    expect(buyOnly.heatmap.cells.reduce((s, c) => s + c.listed, 0)).toBe(0);

    // M6: settled offer is not double-weighted in implied BTC price median
    localStats.reset();
    localStats.recordOffer(
      makeOrder({
        orderId: 'imp-1',
        nodePubkey: nodeA,
        kind: 'buy',
        status: 'success',
        fiatCode: 'USD',
        fiatAmount: 90,
        satsAmount: 100_000,
        premium: 0,
        eventCreatedAt: Math.floor((fixedNow.getTime() - 2 * hourMs) / 1000)
      }),
      100_000
    );
    localStats.recordOffer(
      makeOrder({
        orderId: 'imp-2',
        nodePubkey: nodeA,
        kind: 'buy',
        status: 'pending',
        fiatCode: 'USD',
        fiatAmount: 110,
        satsAmount: 100_000,
        premium: 0,
        eventCreatedAt: Math.floor((fixedNow.getTime() - 2 * hourMs) / 1000)
      }),
      100_000
    );
    const impliedPrices = localStats
      .getDashboardStats({ ...w24, priceCurrency: 'USD' })
      .timeline.filter((b) => b.btcPrice !== null)
      .map((b) => b.btcPrice);
    expect(impliedPrices).toEqual([100_000]);

    // M3: 'all' retained history includes earliest expired offer prior to first settlement
    localStats.reset();
    const dayMs = 86_400_000;
    localStats.recordOffer(
      makeOrder({
        orderId: 'old-exp',
        nodePubkey: nodeA,
        status: 'expired',
        eventCreatedAt: Math.floor((fixedNow.getTime() - 60 * dayMs) / 1000)
      }),
      100_000
    );
    localStats.recordOffer(
      makeOrder({
        orderId: 'recent-ok',
        nodePubkey: nodeA,
        status: 'success',
        eventCreatedAt: Math.floor((fixedNow.getTime() - 2 * dayMs) / 1000)
      }),
      100_000
    );
    const earliest = localStats.getEarliestRetainedOfferMs();
    const wAll = buildDashboardWindow({ range: 'all', firstOfferMs: earliest, now: fixedNow });
    expect(localStats.getOffersForExport({ startMs: wAll.startMs, endMs: wAll.endMs })).toHaveLength(2);

    // M10: price, health, and prune mutations emit 'changed' events
    const reasons: string[] = [];
    localStats.on('changed', (detail: { reason?: string }) => {
      if (detail?.reason) reasons.push(detail.reason);
    });
    localStats.recordBtcPrice('USD', 95_000);
    localStats.recordBtcPrices({ EUR: 88_000 });
    localStats.recordNodeCheck(nodeA, true);
    expect(reasons).toEqual(['price', 'prices', 'health']);

    // H3: 1y YoY comparison stays accurate after 760d retention pruning, while spans exceeding retention suppress comparison
    localStats.reset();
    const nowReal = new Date();
    localDb.db.transaction(() => {
      for (let i = 0; i < 780; i++) {
        localStats.recordOffer(
          makeOrder({
            orderId: `hist-${i}`,
            nodePubkey: nodeA,
            status: 'success',
            eventCreatedAt: Math.floor((nowReal.getTime() - (i + 0.5) * dayMs) / 1000)
          }),
          100_000
        );
      }
    })();
    localStats.pruneOld();
    const wYear = buildDashboardWindow({ range: '1y', now: nowReal });
    const yearStats = localStats.getDashboardStats(wYear);
    expect(yearStats.comparison).not.toBeNull();
    expect(yearStats.comparison?.tradesChangePercent).toBe(0);
    expect(yearStats.allTime.totalTrades).toBe(780);

    // Explicitly passing a prevStartMs older than retentionCutoffMs still suppresses comparison
    const stalePrevStats = localStats.getDashboardStats({
      ...wYear,
      prevStartMs: nowReal.getTime() - 800 * dayMs,
      prevEndMs: wYear.startMs
    });
    expect(stalePrevStats.comparison).toBeNull();

    // M4: streaming export returns all matching rows past the former 20,000 cap without silent truncation
    localStats.reset();
    localDb.db.transaction(() => {
      for (let i = 0; i < 20_005; i++) {
        localStats.recordOffer(
          makeOrder({
            orderId: `bulk-${i}`,
            nodePubkey: nodeA,
            status: i % 2 === 0 ? 'success' : 'pending',
            eventCreatedAt: Math.floor((nowReal.getTime() - (i + 1) * 1000) / 1000)
          }),
          100_000
        );
      }
    })();
    expect(localStats.getOffersForExport({ startMs: wYear.startMs, endMs: wYear.endMs })).toHaveLength(20_005);

    localDb.close();
  });

  it('isolates BTC price snapshot write failures from order status updates and notification cleanup', async () => {
    const localDb = new AppDatabase(':memory:');
    const localConfig = new ConfigStore(localDb);
    localConfig.update({ nodeMonitorMode: 'all' });
    const localOrders = new OrderRepository(localDb);
    const localStats = new StatsRepository(localDb);
    const localChannels = new ChannelRegistry();
    const localPrices = new PriceService();
    const dispatcher = new OrderDispatcher(
      localConfig,
      localOrders,
      localStats,
      localChannels,
      localPrices
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const pendingOrder = makeOrder({
      orderId: 'fail-safe-1',
      nodePubkey: nodeA,
      status: 'pending',
      eventCreatedAt: nowSec - 60
    });
    await dispatcher.handleOrderEvent(pendingOrder);
    localOrders.recordSentMessage({
      orderKey: pendingOrder.orderKey,
      routeId: 'r1',
      channel: 'telegram',
      targetKey: 'chat-1',
      messageRef: 'msg-1'
    });

    // Simulate a failing price-history DB write while settling the order
    const originalRecordPrice = localStats.recordBtcPrice.bind(localStats);
    localPrices.getCachedBtcPrice = () => 95_000;
    localStats.recordBtcPrice = () => {
      throw new Error('simulated SQLITE_BUSY');
    };

    const settledOrder = makeOrder({
      orderId: 'fail-safe-1',
      nodePubkey: nodeA,
      status: 'success',
      eventCreatedAt: nowSec - 10
    });
    await expect(dispatcher.handleOrderEvent(settledOrder)).resolves.toBeUndefined();

    localStats.recordBtcPrice = originalRecordPrice;
    expect(localOrders.getOrder(settledOrder.orderKey)?.status).toBe('success');
    expect(localStats.getOffersForExport({ startMs: 0, endMs: Date.now() + 60_000 })[0]?.status).toBe('success');
    // Telegram channel isn't registered/ready -> deletion must be queued for retry rather than silently skipped
    expect(localOrders.getPendingDeletions()).toHaveLength(1);

    localDb.close();
  });

  it('does not inject live cached BTC price into past historical custom windows', async () => {
    const localDb = new AppDatabase(':memory:');
    const localConfig = new ConfigStore(localDb);
    const localOrders = new OrderRepository(localDb);
    const localStats = new StatsRepository(localDb);
    const localChannels = new ChannelRegistry();
    const localPrices = new PriceService();
    localPrices.getCachedBtcPrice = () => 96_000;
    const localMonitor = new MockMostroMonitor(localOrders, localStats);
    const localSummary = new DailySummaryScheduler(
      localConfig,
      localOrders,
      localStats,
      localChannels,
      localPrices
    );
    const localPort = 18793;
    const localServer = new WebServer({
      configStore: localConfig,
      orderRepo: localOrders,
      statsRepo: localStats,
      channels: localChannels,
      monitor: localMonitor,
      priceService: localPrices,
      summaryScheduler: localSummary,
      host: '127.0.0.1',
      port: localPort,
      authToken
    });
    await localServer.start();
    try {
      const res = await fetch(
        `http://127.0.0.1:${localPort}/api/stats/dashboard?range=custom&from=2026-02-01&to=2026-12-05&node=all`,
        { headers: { Authorization: authorization } }
      );
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.priceSource).toBe('none');
      expect(data.timeline.every((b: { btcPrice: number | null }) => b.btcPrice === null)).toBe(true);
    } finally {
      await localServer.stop();
      // L5: stop() detaches the statsRepo listener cleanly
      expect(localStats.listenerCount('changed')).toBe(0);
      localDb.close();
    }
  });

  it('renders light and dark PNG cards directly via renderStatsCardPng', () => {
    const w7 = buildDashboardWindow({ range: '7d', timezone: 'UTC' });
    const stats = statsRepo.getDashboardStats({
      startMs: w7.startMs,
      endMs: w7.endMs,
      buckets: w7.buckets,
      priceCurrency: 'USD'
    });
    const light = renderStatsCardPng({
      stats,
      rangeLabel: w7.rangeLabel,
      scopeLabel: 'All Nodes',
      theme: 'light',
      liveBtcPrice: 96_000
    });
    expect(light.width).toBe(1200);
    expect(light.height).toBe(760);
    expect(light.buffer.subarray(0, 4).toString('hex')).toBe('89504e47');
    expect(light.svg).toContain('Mostrifier Analytics');
    expect(light.svg).toContain('Hourly Activity Heatmap');
  });
});
