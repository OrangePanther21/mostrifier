import { EventEmitter } from 'node:events';
import { AppDatabase } from './db.js';
import { MostroOrder, OrderStatus } from '../nostr/types.js';
import { getZonedParts } from '../scheduler/periodWindows.js';

export interface PremiumRangeStats {
  min: number | null;
  max: number | null;
  /** Median premium (robust against outlier offers) */
  median: number | null;
}

export interface PremiumPairStats {
  buy: PremiumRangeStats;
  sell: PremiumRangeStats;
}

export interface CurrencyStats24h {
  buyCount: number;
  sellCount: number;
  completedBuyCount?: number;
  completedSellCount?: number;
  totalVolumeSats: number;
  /** Median/range premiums across all listed offers in the last 24h */
  premiums: PremiumPairStats;
  /** Median/range premiums across trades that completed (`success`) in the last 24h */
  completedPremiums?: PremiumPairStats;
}

export interface NodeHealthSummary {
  pubkey: string;
  checks: number;
  healthyChecks: number;
  healthPercent: number;
  volumeByCurrency: Record<string, number>;
  totalVolumeSats: number;
}

export interface Stats24h {
  offersByCurrency: Record<string, CurrencyStats24h>;
  nodesSorted: NodeHealthSummary[];
}

export const DEFAULT_STATS_RETENTION_HOURS = 760 * 24;

export interface PeriodBucketSpec {
  label: string;
  startMs: number;
  endMs: number;
}

export interface PeriodCurrencyStats {
  trades: number;
  buyTrades: number;
  sellTrades: number;
  volumeSats: number;
  volumeFiat: number;
  medianPremium: number | null;
  averagePremium: number | null;
}

export interface PeriodChartBucket {
  label: string;
  startMs: number;
  endMs: number;
  volumeSats: number;
  trades: number;
}

export interface AllTimeStats {
  totalTrades: number;
  totalVolumeSats: number;
  firstTradeMs: number | null;
  byCurrency: Record<string, { trades: number; volumeSats: number; volumeFiat: number }>;
}

export interface PeriodStats {
  startMs: number;
  endMs: number;
  daysInPeriod: number;
  settled: {
    totalTrades: number;
    buyTrades: number;
    sellTrades: number;
    totalVolumeSats: number;
    averageTradeSats: number | null;
    medianTradeSats: number | null;
    averageTradesPerDay: number;
    medianPremium: number | null;
    averagePremium: number | null;
    buyMedianPremium: number | null;
    sellMedianPremium: number | null;
    buyAveragePremium: number | null;
    sellAveragePremium: number | null;
    byCurrency: Record<string, PeriodCurrencyStats>;
  };
  listedCount: number;
  takenCount: number;
  completionRate: number | null;
  fillRate: number | null;
  comparison: {
    prevVolumeSats: number;
    prevTrades: number;
    volumeChangePercent: number | null;
    tradesChangePercent: number | null;
  } | null;
  chartBuckets: PeriodChartBucket[];
  nodeHealthPercent: number | null;
  allTime: AllTimeStats;
}

export type DashboardSideFilter = 'all' | 'buy' | 'sell';

export interface DashboardTimelineBucket {
  label: string;
  startMs: number;
  endMs: number;
  volumeSats: number;
  buyVolumeSats: number;
  sellVolumeSats: number;
  trades: number;
  buyTrades: number;
  sellTrades: number;
  listedCount: number;
  medianPremium: number | null;
  buyMedianPremium: number | null;
  sellMedianPremium: number | null;
  minPremium: number | null;
  maxPremium: number | null;
  btcPrice: number | null;
}

export interface DashboardHeatmapCell {
  /** 0 = Monday .. 6 = Sunday */
  dayOfWeek: number;
  /** 0 .. 23 in requested timezone */
  hour: number;
  trades: number;
  listed: number;
  volumeSats: number;
}

export interface DashboardHourSummary {
  hour: number;
  trades: number;
  listed: number;
  volumeSats: number;
}

export interface DashboardNodeStats {
  pubkey: string;
  trades: number;
  buyTrades: number;
  sellTrades: number;
  listedCount: number;
  volumeSats: number;
  medianPremium: number | null;
  healthPercent: number | null;
}

export interface DashboardStats {
  startMs: number;
  endMs: number;
  daysInPeriod: number;
  timezone: string;
  side: DashboardSideFilter;
  priceCurrency: string;
  priceSource: 'recorded' | 'implied' | 'mixed' | 'live' | 'none';
  settled: PeriodStats['settled'];
  listedCount: number;
  takenCount: number;
  completionRate: number | null;
  fillRate: number | null;
  comparison: PeriodStats['comparison'];
  timeline: DashboardTimelineBucket[];
  heatmap: {
    cells: DashboardHeatmapCell[];
    byHour: DashboardHourSummary[];
    peakHour: DashboardHourSummary | null;
    peakDayOfWeek: number | null;
    peakDayTrades: number | null;
    peakDayListed: number | null;
    maxCellTrades: number;
    maxCellListed: number;
  };
  byNode: DashboardNodeStats[];
  availableCurrencies: string[];
  nodeHealthPercent: number | null;
  allTime: AllTimeStats;
}

export interface DashboardOfferExportRow {
  orderKey: string;
  eventTimeMs: number;
  settledAtMs: number | null;
  nodePubkey: string;
  currency: string;
  side: 'buy' | 'sell';
  status: OrderStatus;
  volumeSats: number;
  fiatAmount: number | null;
  premium: number | null;
  wasTaken: boolean;
}

function getHourBucket(tsMs = Date.now()): number {
  return Math.floor(tsMs / (60 * 60 * 1000));
}

function resolveOrderFiatAmount(order: MostroOrder): number | null {
  const candidate = order.isRange ? (order.maxAmount ?? order.minAmount) : order.fiatAmount;
  return typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0 ? candidate : null;
}

export class StatsRepository extends EventEmitter {
  constructor(private readonly database: AppDatabase) {
    super();
  }

  /**
   * Records (or updates) an order in the statistics table.
   *
   * The hour bucket and event_time_ms come from the signed Nostr event time (clamped to now),
   * not from when this process happened to see the event, so events replayed after a restart
   * or by reconciliation land in the period they really belong to. A `success` event records
   * `settled_at_ms` and moves `hour_bucket` into the hour it settled.
   */
  recordOffer(order: MostroOrder, estimatedSats: number): void {
    const now = Date.now();
    const rawEventMs = order.eventCreatedAt * 1000;
    const eventTimeMs =
      Number.isFinite(rawEventMs) && rawEventMs > 0 ? Math.min(now, Math.floor(rawEventMs)) : now;
    const bucket = getHourBucket(eventTimeMs);
    const volume = Math.max(0, Math.round(estimatedSats || 0));
    const fiatAmount = resolveOrderFiatAmount(order);
    const wasTaken = order.status === 'in-progress' || order.status === 'success' ? 1 : 0;
    const settledAtMs = order.status === 'success' ? eventTimeMs : null;

    this.database.db
      .prepare(
        `INSERT INTO stats_offers
          (order_key, hour_bucket, node_pubkey, currency, side, volume_sats, premium, status,
           event_time_ms, settled_at_ms, fiat_amount, was_taken)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(order_key) DO UPDATE SET
           status = excluded.status,
           hour_bucket = CASE
             WHEN excluded.status = 'success' THEN excluded.hour_bucket
             ELSE stats_offers.hour_bucket
           END,
           event_time_ms = COALESCE(stats_offers.event_time_ms, excluded.event_time_ms),
           settled_at_ms = CASE
             WHEN excluded.status = 'success' THEN COALESCE(excluded.settled_at_ms, stats_offers.settled_at_ms)
             ELSE stats_offers.settled_at_ms
           END,
           was_taken = MAX(stats_offers.was_taken, excluded.was_taken),
           premium = COALESCE(excluded.premium, stats_offers.premium),
           fiat_amount = COALESCE(excluded.fiat_amount, stats_offers.fiat_amount),
           volume_sats = CASE
             WHEN excluded.volume_sats > 0 THEN excluded.volume_sats
             ELSE stats_offers.volume_sats
           END`
      )
      .run(
        order.orderKey,
        bucket,
        order.nodePubkey,
        order.fiatCode,
        order.kind,
        volume,
        order.premium,
        order.status,
        eventTimeMs,
        settledAtMs,
        fiatAmount,
        wasTaken
      );
    this.emit('changed', { reason: 'offer', status: order.status, currency: order.fiatCode });
  }

  updateOfferStatus(orderKey: string, status: OrderStatus): void {
    const wasTaken = status === 'in-progress' || status === 'success' ? 1 : 0;
    const settledAt = status === 'success' ? Date.now() : null;
    const res = this.database.db
      .prepare(
        `UPDATE stats_offers
         SET status = ?,
             was_taken = MAX(was_taken, ?),
             settled_at_ms = CASE WHEN ? IS NOT NULL THEN COALESCE(settled_at_ms, ?) ELSE settled_at_ms END
         WHERE order_key = ?`
      )
      .run(status, wasTaken, settledAt, settledAt, orderKey);
    if (res.changes > 0) {
      this.emit('changed', { reason: 'status', status });
    }
  }

  recordNodeCheck(nodePubkey: string, healthy: boolean): void {
    const bucket = getHourBucket();
    this.database.db
      .prepare(
        `INSERT INTO stats_node_health (hour_bucket, node_pubkey, checks, healthy_checks)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(hour_bucket, node_pubkey) DO UPDATE SET
           checks = checks + 1,
           healthy_checks = healthy_checks + excluded.healthy_checks`
      )
      .run(bucket, nodePubkey, healthy ? 1 : 0);
    this.emit('changed', { reason: 'health', healthy });
  }

  recordBtcPrice(currency: string, price: number, tsMs = Date.now()): void {
    if (typeof currency !== 'string' || !Number.isFinite(price) || price <= 0) return;
    const code = currency.trim().toUpperCase();
    if (!/^[A-Z0-9]{2,16}$/.test(code)) return;
    const now = Number.isFinite(tsMs) && tsMs > 0 ? Math.floor(tsMs) : Date.now();
    const bucket = getHourBucket(now);
    this.database.db
      .prepare(
        `INSERT INTO stats_btc_prices (hour_bucket, currency, price, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(hour_bucket, currency) DO UPDATE SET
           price = excluded.price,
           updated_at = excluded.updated_at`
      )
      .run(bucket, code, price, now);
    this.emit('changed', { reason: 'price', currency: code });
  }

  recordBtcPrices(rates: Record<string, number>, tsMs = Date.now()): void {
    if (!rates || typeof rates !== 'object') return;
    const now = Number.isFinite(tsMs) && tsMs > 0 ? Math.floor(tsMs) : Date.now();
    const bucket = getHourBucket(now);
    const entries: Array<[string, number]> = [];
    for (const [rawCode, rawPrice] of Object.entries(rates)) {
      const code = rawCode.trim().toUpperCase();
      if (/^[A-Z0-9]{2,16}$/.test(code) && typeof rawPrice === 'number' && Number.isFinite(rawPrice) && rawPrice > 0) {
        entries.push([code, rawPrice]);
      }
    }
    if (entries.length === 0) return;
    const stmt = this.database.db.prepare(
      `INSERT INTO stats_btc_prices (hour_bucket, currency, price, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(hour_bucket, currency) DO UPDATE SET
         price = excluded.price,
         updated_at = excluded.updated_at`
    );
    const tx = this.database.db.transaction(() => {
      for (const [code, price] of entries) {
        stmt.run(bucket, code, price, now);
      }
    });
    tx();
    this.emit('changed', { reason: 'prices', count: entries.length });
  }

  getNodeHealthPercent(nodePubkey: string): number | null {
    const cutoff = getHourBucket() - 24;
    const row = this.database.db
      .prepare(
        `SELECT SUM(checks) as checks, SUM(healthy_checks) as healthy
         FROM stats_node_health
         WHERE node_pubkey = ? AND hour_bucket >= ?`
      )
      .get(nodePubkey, cutoff) as { checks: number | null; healthy: number | null } | undefined;

    if (!row || !row.checks || row.checks === 0) return null;
    return Math.round(((row.healthy || 0) / row.checks) * 100);
  }

  get24hStats(options?: { allowedNodes?: string[] }): Stats24h {
    const cutoff = getHourBucket() - 24;
    const allowedSet =
      options?.allowedNodes === undefined
        ? null
        : new Set(options.allowedNodes.map((n) => n.toLowerCase()));

    const offerRows = (
      this.database.db
        .prepare(
          `SELECT node_pubkey, currency, side, volume_sats, premium, status
           FROM stats_offers
           WHERE hour_bucket >= ?`
        )
        .all(cutoff) as Array<{
        node_pubkey: string;
        currency: string;
        side: 'buy' | 'sell';
        volume_sats: number;
        premium: number | null;
        status: OrderStatus;
      }>
    ).filter((row) => !allowedSet || allowedSet.has(row.node_pubkey.toLowerCase()));

    const rawByCurrency: Record<
      string,
      {
        buyCount: number;
        sellCount: number;
        completedBuyCount: number;
        completedSellCount: number;
        totalVolumeSats: number;
        buyPrem: number[];
        sellPrem: number[];
        completedBuyPrem: number[];
        completedSellPrem: number[];
      }
    > = {};
    const nodeVolume: Record<string, { byCurrency: Record<string, number>; total: number }> = {};

    for (const row of offerRows) {
      if (!rawByCurrency[row.currency]) {
        rawByCurrency[row.currency] = {
          buyCount: 0,
          sellCount: 0,
          completedBuyCount: 0,
          completedSellCount: 0,
          totalVolumeSats: 0,
          buyPrem: [],
          sellPrem: [],
          completedBuyPrem: [],
          completedSellPrem: []
        };
      }
      const c = rawByCurrency[row.currency];
      const isCompleted = row.status === 'success';
      if (row.side === 'buy') {
        c.buyCount++;
        if (isCompleted) c.completedBuyCount++;
      } else {
        c.sellCount++;
        if (isCompleted) c.completedSellCount++;
      }
      c.totalVolumeSats += row.volume_sats;
      if (row.premium !== null && Number.isFinite(row.premium)) {
        if (row.side === 'buy') {
          c.buyPrem.push(row.premium);
          if (isCompleted) c.completedBuyPrem.push(row.premium);
        } else {
          c.sellPrem.push(row.premium);
          if (isCompleted) c.completedSellPrem.push(row.premium);
        }
      }

      if (!nodeVolume[row.node_pubkey]) {
        nodeVolume[row.node_pubkey] = { byCurrency: {}, total: 0 };
      }
      nodeVolume[row.node_pubkey].byCurrency[row.currency] =
        (nodeVolume[row.node_pubkey].byCurrency[row.currency] || 0) + row.volume_sats;
      nodeVolume[row.node_pubkey].total += row.volume_sats;
    }

    const offersByCurrency: Record<string, CurrencyStats24h> = {};
    for (const [currency, data] of Object.entries(rawByCurrency)) {
      offersByCurrency[currency] = {
        buyCount: data.buyCount,
        sellCount: data.sellCount,
        completedBuyCount: data.completedBuyCount,
        completedSellCount: data.completedSellCount,
        totalVolumeSats: data.totalVolumeSats,
        premiums: {
          buy: computeRangeStats(data.buyPrem),
          sell: computeRangeStats(data.sellPrem)
        },
        completedPremiums: {
          buy: computeRangeStats(data.completedBuyPrem),
          sell: computeRangeStats(data.completedSellPrem)
        }
      };
    }

    const healthRows = (
      this.database.db
        .prepare(
          `SELECT node_pubkey, SUM(checks) as checks, SUM(healthy_checks) as healthy
           FROM stats_node_health
           WHERE hour_bucket >= ?
           GROUP BY node_pubkey`
        )
        .all(cutoff) as Array<{ node_pubkey: string; checks: number; healthy: number }>
    ).filter((row) => !allowedSet || allowedSet.has(row.node_pubkey.toLowerCase()));

    const allNodePubkeys = new Set<string>([
      ...healthRows.map((h) => h.node_pubkey),
      ...Object.keys(nodeVolume)
    ]);

    const healthMap = new Map(healthRows.map((h) => [h.node_pubkey, h]));

    const nodesSorted: NodeHealthSummary[] = Array.from(allNodePubkeys)
      .map((pubkey) => {
        const h = healthMap.get(pubkey);
        const checks = h?.checks || 0;
        const healthyChecks = h?.healthy || 0;
        const healthPercent = checks > 0 ? Math.round((healthyChecks / checks) * 100) : 100;
        const vol = nodeVolume[pubkey] || { byCurrency: {}, total: 0 };
        return {
          pubkey,
          checks,
          healthyChecks,
          healthPercent,
          volumeByCurrency: vol.byCurrency,
          totalVolumeSats: vol.total
        };
      })
      .sort((a, b) => {
        if (Math.abs(a.healthPercent - b.healthPercent) > 1) {
          return b.healthPercent - a.healthPercent;
        }
        return b.totalVolumeSats - a.totalVolumeSats;
      });

    return { offersByCurrency, nodesSorted };
  }

  getEarliestRetainedOfferMs(options?: {
    allowedNodes?: string[];
    currencies?: string[];
    side?: DashboardSideFilter;
  }): number | null {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (options?.allowedNodes !== undefined) {
      if (options.allowedNodes.length === 0) return null;
      const nodes = options.allowedNodes.map((n) => n.toLowerCase());
      clauses.push(`LOWER(node_pubkey) IN (${nodes.map(() => '?').join(', ')})`);
      args.push(...nodes);
    }
    if (options?.currencies && options.currencies.length > 0) {
      const currencies = options.currencies.map((c) => c.toUpperCase());
      clauses.push(`UPPER(currency) IN (${currencies.map(() => '?').join(', ')})`);
      args.push(...currencies);
    }
    if (options?.side === 'buy' || options?.side === 'sell') {
      clauses.push('side = ?');
      args.push(options.side);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const row = this.database.db
      .prepare(
        `SELECT MIN(COALESCE(event_time_ms, settled_at_ms, hour_bucket * 3600000)) AS earliest_ms
         FROM stats_offers
         ${where}`
      )
      .get(...args) as { earliest_ms: number | null } | undefined;
    return row && typeof row.earliest_ms === 'number' && Number.isFinite(row.earliest_ms) && row.earliest_ms > 0
      ? row.earliest_ms
      : null;
  }

  getAllTimeStats(options?: {
    allowedNodes?: string[];
    currencies?: string[];
    side?: DashboardSideFilter;
  }): AllTimeStats {
    const allowedSet =
      options?.allowedNodes === undefined
        ? null
        : new Set(options.allowedNodes.map((n) => n.toLowerCase()));
    const currencySet =
      options?.currencies && options.currencies.length > 0
        ? new Set(options.currencies.map((c) => c.toUpperCase()))
        : null;
    const side: DashboardSideFilter =
      options?.side === 'buy' || options?.side === 'sell' ? options.side : 'all';

    const byCurrency: Record<string, { trades: number; volumeSats: number; volumeFiat: number }> = {};
    let totalTrades = 0;
    let totalVolumeSats = 0;
    let firstTradeMs: number | null = null;

    if (allowedSet && allowedSet.size === 0) {
      return { totalTrades: 0, totalVolumeSats: 0, firstTradeMs: null, byCurrency };
    }

    const addEntry = (currency: string, trades: number, volumeSats: number, volumeFiat: number, firstMs: number | null) => {
      const code = currency.toUpperCase();
      if (currencySet && !currencySet.has(code)) return;
      if (!byCurrency[code]) {
        byCurrency[code] = { trades: 0, volumeSats: 0, volumeFiat: 0 };
      }
      byCurrency[code].trades += trades;
      byCurrency[code].volumeSats += volumeSats;
      byCurrency[code].volumeFiat += volumeFiat;
      totalTrades += trades;
      totalVolumeSats += volumeSats;
      if (firstMs !== null && Number.isFinite(firstMs) && firstMs > 0) {
        if (firstTradeMs === null || firstMs < firstTradeMs) {
          firstTradeMs = firstMs;
        }
      }
    };

    const archiveRows = (
      side === 'all'
        ? this.database.db
            .prepare(
              `SELECT node_pubkey, currency, trade_count, volume_sats, volume_fiat, first_trade_ms
               FROM stats_lifetime_archive`
            )
            .all()
        : this.database.db
            .prepare(
              `SELECT node_pubkey, currency, trade_count, volume_sats, volume_fiat, first_trade_ms
               FROM stats_lifetime_archive
               WHERE side = ?`
            )
            .all(side)
    ) as Array<{
      node_pubkey: string;
      currency: string;
      trade_count: number;
      volume_sats: number;
      volume_fiat: number;
      first_trade_ms: number | null;
    }>;

    for (const row of archiveRows) {
      if (allowedSet && !allowedSet.has(row.node_pubkey.toLowerCase())) continue;
      addEntry(row.currency, row.trade_count, row.volume_sats, row.volume_fiat, row.first_trade_ms);
    }

    const liveRows = (
      side === 'all'
        ? this.database.db
            .prepare(
              `SELECT node_pubkey, currency,
                      COUNT(*) AS trade_count,
                      SUM(volume_sats) AS volume_sats,
                      SUM(COALESCE(fiat_amount, 0)) AS volume_fiat,
                      MIN(COALESCE(settled_at_ms, event_time_ms, hour_bucket * 3600000)) AS first_trade_ms
               FROM stats_offers
               WHERE status = 'success'
               GROUP BY node_pubkey, currency`
            )
            .all()
        : this.database.db
            .prepare(
              `SELECT node_pubkey, currency,
                      COUNT(*) AS trade_count,
                      SUM(volume_sats) AS volume_sats,
                      SUM(COALESCE(fiat_amount, 0)) AS volume_fiat,
                      MIN(COALESCE(settled_at_ms, event_time_ms, hour_bucket * 3600000)) AS first_trade_ms
               FROM stats_offers
               WHERE status = 'success' AND side = ?
               GROUP BY node_pubkey, currency`
            )
            .all(side)
    ) as Array<{
      node_pubkey: string;
      currency: string;
      trade_count: number;
      volume_sats: number | null;
      volume_fiat: number | null;
      first_trade_ms: number | null;
    }>;

    for (const row of liveRows) {
      if (allowedSet && !allowedSet.has(row.node_pubkey.toLowerCase())) continue;
      addEntry(
        row.currency,
        row.trade_count,
        row.volume_sats || 0,
        row.volume_fiat || 0,
        row.first_trade_ms
      );
    }

    return { totalTrades, totalVolumeSats, firstTradeMs, byCurrency };
  }

  getPeriodStats(params: {
    startMs: number;
    endMs: number;
    prevStartMs?: number;
    prevEndMs?: number;
    chartBuckets?: PeriodBucketSpec[];
    allowedNodes?: string[];
    currencies?: string[];
  }): PeriodStats {
    const { startMs, endMs, prevStartMs, prevEndMs } = params;
    const allowedSet =
      params.allowedNodes === undefined
        ? null
        : new Set(params.allowedNodes.map((n) => n.toLowerCase()));
    const currencySet =
      params.currencies && params.currencies.length > 0
        ? new Set(params.currencies.map((c) => c.toUpperCase()))
        : null;

    const filterRow = (nodePubkey: string, currency: string): boolean => {
      if (allowedSet && !allowedSet.has(nodePubkey.toLowerCase())) return false;
      if (currencySet && !currencySet.has(currency.toUpperCase())) return false;
      return true;
    };

    const settledRows = (
      this.database.db
        .prepare(
          `SELECT node_pubkey, currency, side, volume_sats, fiat_amount, premium,
                  COALESCE(settled_at_ms, event_time_ms, hour_bucket * 3600000) AS ts_ms
           FROM stats_offers
           WHERE status = 'success'
             AND COALESCE(settled_at_ms, event_time_ms, hour_bucket * 3600000) >= ?
             AND COALESCE(settled_at_ms, event_time_ms, hour_bucket * 3600000) < ?`
        )
        .all(startMs, endMs) as Array<{
        node_pubkey: string;
        currency: string;
        side: 'buy' | 'sell';
        volume_sats: number;
        fiat_amount: number | null;
        premium: number | null;
        ts_ms: number;
      }>
    ).filter((r) => filterRow(r.node_pubkey, r.currency));

    // Activity rows (listed and taken orders) whose event or settlement fell inside the period.
    const activityRows = (
      this.database.db
        .prepare(
          `SELECT node_pubkey, currency, status, was_taken
           FROM stats_offers
           WHERE (
             COALESCE(event_time_ms, hour_bucket * 3600000) >= ?
             AND COALESCE(event_time_ms, hour_bucket * 3600000) < ?
           ) OR (
             status = 'success'
             AND COALESCE(settled_at_ms, event_time_ms, hour_bucket * 3600000) >= ?
             AND COALESCE(settled_at_ms, event_time_ms, hour_bucket * 3600000) < ?
           )`
        )
        .all(startMs, endMs, startMs, endMs) as Array<{
        node_pubkey: string;
        currency: string;
        status: OrderStatus;
        was_taken: number;
      }>
    ).filter((r) => filterRow(r.node_pubkey, r.currency));

    let buyTrades = 0;
    let sellTrades = 0;
    let totalVolumeSats = 0;
    const tradeVolumes: number[] = [];
    const allPremiums: number[] = [];
    const buyPremiums: number[] = [];
    const sellPremiums: number[] = [];

    const rawByCurrency: Record<
      string,
      {
        trades: number;
        buyTrades: number;
        sellTrades: number;
        volumeSats: number;
        volumeFiat: number;
        premiums: number[];
      }
    > = {};

    const chartBuckets: PeriodChartBucket[] = (params.chartBuckets || []).map((b) => ({
      label: b.label,
      startMs: b.startMs,
      endMs: b.endMs,
      volumeSats: 0,
      trades: 0
    }));

    for (const row of settledRows) {
      const code = row.currency.toUpperCase();
      if (!rawByCurrency[code]) {
        rawByCurrency[code] = {
          trades: 0,
          buyTrades: 0,
          sellTrades: 0,
          volumeSats: 0,
          volumeFiat: 0,
          premiums: []
        };
      }
      const c = rawByCurrency[code];
      c.trades++;
      if (row.side === 'buy') {
        buyTrades++;
        c.buyTrades++;
      } else {
        sellTrades++;
        c.sellTrades++;
      }
      const sats = Math.max(0, row.volume_sats || 0);
      totalVolumeSats += sats;
      c.volumeSats += sats;
      if (sats > 0) tradeVolumes.push(sats);
      if (row.fiat_amount && Number.isFinite(row.fiat_amount) && row.fiat_amount > 0) {
        c.volumeFiat += row.fiat_amount;
      }
      if (row.premium !== null && Number.isFinite(row.premium)) {
        allPremiums.push(row.premium);
        c.premiums.push(row.premium);
        if (row.side === 'buy') buyPremiums.push(row.premium);
        else sellPremiums.push(row.premium);
      }

      for (const bucket of chartBuckets) {
        if (row.ts_ms >= bucket.startMs && row.ts_ms < bucket.endMs) {
          bucket.volumeSats += sats;
          bucket.trades++;
          break;
        }
      }
    }

    const totalTrades = settledRows.length;
    const daysInPeriod = Math.max(1, Math.round((endMs - startMs) / (24 * 60 * 60 * 1000)));
    const averageTradeSats =
      tradeVolumes.length > 0
        ? Math.round(tradeVolumes.reduce((a, b) => a + b, 0) / tradeVolumes.length)
        : null;
    const medianTradeSats = computeMedian(tradeVolumes);
    const averageTradesPerDay = totalTrades / daysInPeriod;

    const byCurrency: Record<string, PeriodCurrencyStats> = {};
    for (const [code, data] of Object.entries(rawByCurrency)) {
      byCurrency[code] = {
        trades: data.trades,
        buyTrades: data.buyTrades,
        sellTrades: data.sellTrades,
        volumeSats: data.volumeSats,
        volumeFiat: data.volumeFiat,
        medianPremium: computeMedian(data.premiums),
        averagePremium: computeMean(data.premiums)
      };
    }

    const listedCount = activityRows.length;
    const takenCount = activityRows.filter((r) => r.was_taken === 1 || r.status === 'success').length;
    const completionRate =
      takenCount > 0 ? Math.min(100, Math.round((totalTrades / takenCount) * 1000) / 10) : null;
    const fillRate =
      listedCount > 0 ? Math.min(100, Math.round((totalTrades / listedCount) * 1000) / 10) : null;

    let comparison: PeriodStats['comparison'] = null;
    if (prevStartMs !== undefined && prevEndMs !== undefined && prevEndMs > prevStartMs) {
      const prevRows = (
        this.database.db
          .prepare(
            `SELECT node_pubkey, currency, volume_sats
             FROM stats_offers
             WHERE status = 'success'
               AND COALESCE(settled_at_ms, event_time_ms, hour_bucket * 3600000) >= ?
               AND COALESCE(settled_at_ms, event_time_ms, hour_bucket * 3600000) < ?`
          )
          .all(prevStartMs, prevEndMs) as Array<{
          node_pubkey: string;
          currency: string;
          volume_sats: number;
        }>
      ).filter((r) => filterRow(r.node_pubkey, r.currency));

      const prevTrades = prevRows.length;
      const prevVolumeSats = prevRows.reduce((sum, r) => sum + Math.max(0, r.volume_sats || 0), 0);
      comparison = {
        prevVolumeSats,
        prevTrades,
        volumeChangePercent:
          prevVolumeSats > 0
            ? Math.round(((totalVolumeSats - prevVolumeSats) / prevVolumeSats) * 1000) / 10
            : null,
        tradesChangePercent:
          prevTrades > 0
            ? Math.round(((totalTrades - prevTrades) / prevTrades) * 1000) / 10
            : null
      };
    }

    const startBucket = getHourBucket(startMs);
    const endBucket = getHourBucket(Math.max(startMs, endMs - 1));
    const healthRows = (
      this.database.db
        .prepare(
          `SELECT node_pubkey, SUM(checks) AS checks, SUM(healthy_checks) AS healthy
           FROM stats_node_health
           WHERE hour_bucket >= ? AND hour_bucket <= ?
           GROUP BY node_pubkey`
        )
        .all(startBucket, endBucket) as Array<{ node_pubkey: string; checks: number; healthy: number }>
    ).filter((r) => !allowedSet || allowedSet.has(r.node_pubkey.toLowerCase()));

    const totalChecks = healthRows.reduce((sum, r) => sum + (r.checks || 0), 0);
    const totalHealthy = healthRows.reduce((sum, r) => sum + (r.healthy || 0), 0);
    const nodeHealthPercent =
      totalChecks > 0 ? Math.round((totalHealthy / totalChecks) * 1000) / 10 : null;

    const allTime = this.getAllTimeStats({
      allowedNodes: params.allowedNodes,
      currencies: params.currencies
    });

    return {
      startMs,
      endMs,
      daysInPeriod,
      settled: {
        totalTrades,
        buyTrades,
        sellTrades,
        totalVolumeSats,
        averageTradeSats,
        medianTradeSats: medianTradeSats !== null ? Math.round(medianTradeSats) : null,
        averageTradesPerDay,
        medianPremium: computeMedian(allPremiums),
        averagePremium: computeMean(allPremiums),
        buyMedianPremium: computeMedian(buyPremiums),
        sellMedianPremium: computeMedian(sellPremiums),
        buyAveragePremium: computeMean(buyPremiums),
        sellAveragePremium: computeMean(sellPremiums),
        byCurrency
      },
      listedCount,
      takenCount,
      completionRate,
      fillRate,
      comparison,
      chartBuckets,
      nodeHealthPercent,
      allTime
    };
  }

  hasSentPeriodicSummary(periodType: string, periodKey: string, routeId: string): boolean {
    const row = this.database.db
      .prepare(
        'SELECT 1 FROM sent_periodic_summaries WHERE period_type = ? AND period_key = ? AND route_id = ?'
      )
      .get(periodType, periodKey, routeId);
    return Boolean(row);
  }

  recordSentPeriodicSummary(periodType: string, periodKey: string, routeId: string, sentAt = Date.now()): void {
    this.database.db
      .prepare(
        `INSERT OR IGNORE INTO sent_periodic_summaries (period_type, period_key, route_id, sent_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(periodType, periodKey, routeId, sentAt);
  }

  /**
   * Prunes raw hourly rows older than `keepHours` (default 760 days) while
   * atomically rolling up pruned settled (`success`) trades into `stats_lifetime_archive`
   * so all-time cumulative stats remain exact forever.
   */
  pruneOld(keepHours = DEFAULT_STATS_RETENTION_HOURS): void {
    const cutoff = getHourBucket() - keepHours;
    const tx = this.database.db.transaction(() => {
      this.database.db
        .prepare(
          `INSERT INTO stats_lifetime_archive
            (node_pubkey, currency, side, trade_count, volume_sats, volume_fiat, first_trade_ms)
           SELECT
             node_pubkey,
             currency,
             side,
             COUNT(*) AS trade_count,
             SUM(volume_sats) AS volume_sats,
             SUM(COALESCE(fiat_amount, 0)) AS volume_fiat,
             MIN(COALESCE(settled_at_ms, event_time_ms, hour_bucket * 3600000)) AS first_trade_ms
           FROM stats_offers
           WHERE hour_bucket < ? AND status = 'success'
           GROUP BY node_pubkey, currency, side
           ON CONFLICT(node_pubkey, currency, side) DO UPDATE SET
             trade_count = stats_lifetime_archive.trade_count + excluded.trade_count,
             volume_sats = stats_lifetime_archive.volume_sats + excluded.volume_sats,
             volume_fiat = stats_lifetime_archive.volume_fiat + excluded.volume_fiat,
             first_trade_ms = CASE
               WHEN stats_lifetime_archive.first_trade_ms IS NULL THEN excluded.first_trade_ms
               WHEN excluded.first_trade_ms IS NULL THEN stats_lifetime_archive.first_trade_ms
               ELSE MIN(stats_lifetime_archive.first_trade_ms, excluded.first_trade_ms)
             END`
        )
        .run(cutoff);

      const delOffers = this.database.db.prepare('DELETE FROM stats_offers WHERE hour_bucket < ?').run(cutoff);
      const delHealth = this.database.db.prepare('DELETE FROM stats_node_health WHERE hour_bucket < ?').run(cutoff);
      const delPrices = this.database.db.prepare('DELETE FROM stats_btc_prices WHERE hour_bucket < ?').run(cutoff);
      // Keep periodic send history for 2 years.
      const sentCutoff = Date.now() - 730 * 24 * 60 * 60 * 1000;
      this.database.db.prepare('DELETE FROM sent_periodic_summaries WHERE sent_at < ?').run(sentCutoff);
      return delOffers.changes + delHealth.changes + delPrices.changes;
    });
    const removed = tx();
    if (removed > 0) {
      this.emit('changed', { reason: 'prune', removed });
    }
  }

  reset(): void {
    const tx = this.database.db.transaction(() => {
      this.database.db.prepare('DELETE FROM stats_offers').run();
      this.database.db.prepare('DELETE FROM stats_node_health').run();
      this.database.db.prepare('DELETE FROM stats_btc_prices').run();
      this.database.db.prepare('DELETE FROM stats_lifetime_archive').run();
    });
    tx();
    this.emit('changed', { reason: 'reset' });
  }

  getDashboardStats(params: {
    startMs: number;
    endMs: number;
    prevStartMs?: number;
    prevEndMs?: number;
    buckets: PeriodBucketSpec[];
    timezone?: string;
    allowedNodes?: string[];
    currencies?: string[];
    side?: DashboardSideFilter;
    priceCurrency?: string;
    allTimeOverride?: AllTimeStats;
  }): DashboardStats {
    const { startMs, endMs, prevStartMs, prevEndMs } = params;
    const timezone = params.timezone || 'UTC';
    const side: DashboardSideFilter = params.side === 'buy' || params.side === 'sell' ? params.side : 'all';
    const normalizedNodes =
      params.allowedNodes === undefined
        ? null
        : Array.from(new Set(params.allowedNodes.map((n) => n.toLowerCase())));
    const normalizedCurrencies =
      params.currencies && params.currencies.length > 0
        ? Array.from(new Set(params.currencies.map((c) => c.toUpperCase())))
        : null;
    const priceCurrency = (
      params.priceCurrency ||
      (normalizedCurrencies && normalizedCurrencies.length === 1 ? normalizedCurrencies[0] : 'USD')
    ).toUpperCase();

    const availableCurrencyRows = this.database.db
      .prepare(
        `SELECT DISTINCT UPPER(currency) AS currency FROM (
           SELECT currency FROM stats_offers
           UNION
           SELECT currency FROM stats_lifetime_archive
         ) ORDER BY currency ASC`
      )
      .all() as Array<{ currency: string }>;
    const availableCurrencies = availableCurrencyRows.map((r) => r.currency).filter(Boolean);

    const buildOfferFilter = (): { sql: string; args: unknown[] } => {
      const clauses: string[] = [];
      const args: unknown[] = [];
      if (normalizedNodes !== null) {
        clauses.push(`LOWER(node_pubkey) IN (${normalizedNodes.map(() => '?').join(', ')})`);
        args.push(...normalizedNodes);
      }
      if (normalizedCurrencies !== null) {
        clauses.push(`UPPER(currency) IN (${normalizedCurrencies.map(() => '?').join(', ')})`);
        args.push(...normalizedCurrencies);
      }
      if (side !== 'all') {
        clauses.push('side = ?');
        args.push(side);
      }
      return {
        sql: clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : '',
        args
      };
    };

    const emptyScope = normalizedNodes !== null && normalizedNodes.length === 0;
    const offerFilter = emptyScope ? { sql: '', args: [] as unknown[] } : buildOfferFilter();

    const settledRows = emptyScope
      ? []
      : (this.database.db
          .prepare(
            `SELECT order_key, node_pubkey, currency, side, volume_sats, fiat_amount, premium,
                    COALESCE(settled_at_ms, event_time_ms, hour_bucket * 3600000) AS ts_ms
             FROM stats_offers
             WHERE status = 'success'
               AND (
                 (settled_at_ms >= ? AND settled_at_ms < ?)
                 OR (settled_at_ms IS NULL AND event_time_ms >= ? AND event_time_ms < ?)
                 OR (settled_at_ms IS NULL AND event_time_ms IS NULL AND hour_bucket * 3600000 >= ? AND hour_bucket * 3600000 < ?)
               )${offerFilter.sql}`
          )
          .all(startMs, endMs, startMs, endMs, startMs, endMs, ...offerFilter.args) as Array<{
          order_key: string;
          node_pubkey: string;
          currency: string;
          side: 'buy' | 'sell';
          volume_sats: number;
          fiat_amount: number | null;
          premium: number | null;
          ts_ms: number;
        }>);

    // Strictly orders listed inside [startMs, endMs) so KPI, funnel, node table, timeline, and heatmap agree.
    const listedRows = emptyScope
      ? []
      : (this.database.db
          .prepare(
            `SELECT order_key, node_pubkey, currency, side, status, was_taken, volume_sats, fiat_amount, premium,
                    COALESCE(event_time_ms, hour_bucket * 3600000) AS event_ms
             FROM stats_offers
             WHERE (
               (event_time_ms >= ? AND event_time_ms < ?)
               OR (event_time_ms IS NULL AND hour_bucket * 3600000 >= ? AND hour_bucket * 3600000 < ?)
             )${offerFilter.sql}`
          )
          .all(startMs, endMs, startMs, endMs, ...offerFilter.args) as Array<{
          order_key: string;
          node_pubkey: string;
          currency: string;
          side: 'buy' | 'sell';
          status: OrderStatus;
          was_taken: number;
          volume_sats: number;
          fiat_amount: number | null;
          premium: number | null;
          event_ms: number;
        }>);

    interface BucketAccum {
      label: string;
      startMs: number;
      endMs: number;
      volumeSats: number;
      buyVolumeSats: number;
      sellVolumeSats: number;
      trades: number;
      buyTrades: number;
      sellTrades: number;
      listedCount: number;
      allPremiums: number[];
      buyPremiums: number[];
      sellPremiums: number[];
      recordedPrices: number[];
      impliedPrices: number[];
    }

    const bucketAccums: BucketAccum[] = params.buckets.map((b) => ({
      label: b.label,
      startMs: b.startMs,
      endMs: b.endMs,
      volumeSats: 0,
      buyVolumeSats: 0,
      sellVolumeSats: 0,
      trades: 0,
      buyTrades: 0,
      sellTrades: 0,
      listedCount: 0,
      allPremiums: [],
      buyPremiums: [],
      sellPremiums: [],
      recordedPrices: [],
      impliedPrices: []
    }));

    const findBucketIndex = (tsMs: number): number => {
      let lo = 0;
      let hi = bucketAccums.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const b = bucketAccums[mid];
        if (tsMs < b.startMs) hi = mid - 1;
        else if (tsMs >= b.endMs) lo = mid + 1;
        else return mid;
      }
      return -1;
    };

    // Cache day/hour lookup by 15-minute UTC slot (handles fractional TZ offsets like +05:30, +05:45 & DST cleanly
    // while cutting Intl calls by ~10-50x on large histories).
    const slotCache = new Map<number, number>();
    const getDayHourCellIndex = (tsMs: number): number => {
      const slot = Math.floor(tsMs / (15 * 60 * 1000));
      let cellIdx = slotCache.get(slot);
      if (cellIdx === undefined) {
        const zoned = getZonedParts(new Date(slot * 15 * 60 * 1000), timezone);
        const dayIdx = Math.max(0, Math.min(6, zoned.isoWeekday - 1));
        const hourIdx = Math.max(0, Math.min(23, zoned.hour));
        cellIdx = dayIdx * 24 + hourIdx;
        slotCache.set(slot, cellIdx);
      }
      return cellIdx;
    };

    // Heatmap 7x24 grid (0=Mon..6=Sun, 0..23 hour in timezone)
    const heatmapGrid: DashboardHeatmapCell[] = [];
    for (let d = 0; d < 7; d++) {
      for (let h = 0; h < 24; h++) {
        heatmapGrid.push({ dayOfWeek: d, hour: h, trades: 0, listed: 0, volumeSats: 0 });
      }
    }
    const byHour: DashboardHourSummary[] = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      trades: 0,
      listed: 0,
      volumeSats: 0
    }));
    const tradesByDay = [0, 0, 0, 0, 0, 0, 0];
    const listedByDay = [0, 0, 0, 0, 0, 0, 0];

    let buyTrades = 0;
    let sellTrades = 0;
    let totalVolumeSats = 0;
    const tradeVolumes: number[] = [];
    const allPremiums: number[] = [];
    const buyPremiums: number[] = [];
    const sellPremiums: number[] = [];

    const rawByCurrency: Record<
      string,
      {
        trades: number;
        buyTrades: number;
        sellTrades: number;
        volumeSats: number;
        volumeFiat: number;
        premiums: number[];
      }
    > = {};

    const rawByNode = new Map<
      string,
      {
        trades: number;
        buyTrades: number;
        sellTrades: number;
        listedCount: number;
        volumeSats: number;
        premiums: number[];
      }
    >();

    const ensureNode = (pubkey: string) => {
      let entry = rawByNode.get(pubkey);
      if (!entry) {
        entry = { trades: 0, buyTrades: 0, sellTrades: 0, listedCount: 0, volumeSats: 0, premiums: [] };
        rawByNode.set(pubkey, entry);
      }
      return entry;
    };

    // Track orders already contributing an implied BTC price so settled offers are never double-weighted.
    const impliedSeen = new Set<string>();
    const maybeAddImpliedPrice = (
      bIdx: number,
      orderKey: string,
      code: string,
      fiatAmount: number | null,
      sats: number,
      premium: number | null
    ) => {
      if (bIdx < 0 || code !== priceCurrency || !fiatAmount || fiatAmount <= 0 || sats <= 0) return;
      if (impliedSeen.has(orderKey)) return;
      impliedSeen.add(orderKey);
      const premFactor =
        premium !== null && Number.isFinite(premium) && premium > -90 && premium < 500
          ? 1 + premium / 100
          : 1;
      const implied = ((fiatAmount / sats) * 100_000_000) / premFactor;
      if (Number.isFinite(implied) && implied > 0) {
        bucketAccums[bIdx].impliedPrices.push(implied);
      }
    };

    for (const row of settledRows) {
      const code = row.currency.toUpperCase();
      if (!rawByCurrency[code]) {
        rawByCurrency[code] = {
          trades: 0,
          buyTrades: 0,
          sellTrades: 0,
          volumeSats: 0,
          volumeFiat: 0,
          premiums: []
        };
      }
      const c = rawByCurrency[code];
      const n = ensureNode(row.node_pubkey);
      const sats = Math.max(0, row.volume_sats || 0);

      c.trades++;
      n.trades++;
      if (row.side === 'buy') {
        buyTrades++;
        c.buyTrades++;
        n.buyTrades++;
      } else {
        sellTrades++;
        c.sellTrades++;
        n.sellTrades++;
      }
      totalVolumeSats += sats;
      c.volumeSats += sats;
      n.volumeSats += sats;
      if (sats > 0) tradeVolumes.push(sats);
      if (row.fiat_amount && Number.isFinite(row.fiat_amount) && row.fiat_amount > 0) {
        c.volumeFiat += row.fiat_amount;
      }
      if (row.premium !== null && Number.isFinite(row.premium)) {
        allPremiums.push(row.premium);
        c.premiums.push(row.premium);
        n.premiums.push(row.premium);
        if (row.side === 'buy') buyPremiums.push(row.premium);
        else sellPremiums.push(row.premium);
      }

      const bIdx = findBucketIndex(row.ts_ms);
      if (bIdx >= 0) {
        const b = bucketAccums[bIdx];
        b.volumeSats += sats;
        b.trades++;
        if (row.side === 'buy') {
          b.buyVolumeSats += sats;
          b.buyTrades++;
        } else {
          b.sellVolumeSats += sats;
          b.sellTrades++;
        }
        if (row.premium !== null && Number.isFinite(row.premium)) {
          b.allPremiums.push(row.premium);
          if (row.side === 'buy') b.buyPremiums.push(row.premium);
          else b.sellPremiums.push(row.premium);
        }
        maybeAddImpliedPrice(bIdx, row.order_key, code, row.fiat_amount, sats, row.premium);
      }

      const cellIdx = getDayHourCellIndex(row.ts_ms);
      const dayIdx = Math.floor(cellIdx / 24);
      const hourIdx = cellIdx % 24;
      const cell = heatmapGrid[cellIdx];
      cell.trades++;
      cell.volumeSats += sats;
      byHour[hourIdx].trades++;
      byHour[hourIdx].volumeSats += sats;
      tradesByDay[dayIdx]++;
    }

    let cohortTakenCount = 0;
    let cohortSettledCount = 0;
    for (const row of listedRows) {
      ensureNode(row.node_pubkey).listedCount++;
      if (row.was_taken === 1 || row.status === 'success') cohortTakenCount++;
      if (row.status === 'success') cohortSettledCount++;
      const eventTs = row.event_ms;
      const bIdx = findBucketIndex(eventTs);
      if (bIdx >= 0) {
        bucketAccums[bIdx].listedCount++;
        maybeAddImpliedPrice(
          bIdx,
          row.order_key,
          row.currency.toUpperCase(),
          row.fiat_amount,
          Math.max(0, row.volume_sats || 0),
          row.premium
        );
      }
      const cellIdx = getDayHourCellIndex(eventTs);
      const dayIdx = Math.floor(cellIdx / 24);
      const hourIdx = cellIdx % 24;
      heatmapGrid[cellIdx].listed++;
      byHour[hourIdx].listed++;
      listedByDay[dayIdx]++;
    }

    // Recorded BTC price history for overlay — use actual recorded updated_at timestamp for accurate TZ bucketing
    const startBucket = getHourBucket(startMs);
    const endBucket = getHourBucket(Math.max(startMs, endMs - 1));
    const priceRows = this.database.db
      .prepare(
        `SELECT hour_bucket, price, updated_at
         FROM stats_btc_prices
         WHERE currency = ? AND hour_bucket >= ? AND hour_bucket <= ?
         ORDER BY hour_bucket ASC`
      )
      .all(priceCurrency, startBucket, endBucket) as Array<{
      hour_bucket: number;
      price: number;
      updated_at: number;
    }>;

    for (const pRow of priceRows) {
      const tsMs =
        Number.isFinite(pRow.updated_at) && pRow.updated_at > 0
          ? pRow.updated_at
          : pRow.hour_bucket * 3600000 + 1800000;
      const bIdx = findBucketIndex(tsMs);
      if (bIdx >= 0 && Number.isFinite(pRow.price) && pRow.price > 0) {
        bucketAccums[bIdx].recordedPrices.push(pRow.price);
      }
    }

    let usedRecordedPrice = false;
    let usedImpliedPrice = false;
    const timeline: DashboardTimelineBucket[] = bucketAccums.map((b) => {
      let btcPrice: number | null = null;
      if (b.recordedPrices.length > 0) {
        btcPrice = computeMedian(b.recordedPrices);
        usedRecordedPrice = true;
      } else if (b.impliedPrices.length > 0) {
        btcPrice = computeMedian(b.impliedPrices);
        usedImpliedPrice = true;
      }
      return {
        label: b.label,
        startMs: b.startMs,
        endMs: b.endMs,
        volumeSats: b.volumeSats,
        buyVolumeSats: b.buyVolumeSats,
        sellVolumeSats: b.sellVolumeSats,
        trades: b.trades,
        buyTrades: b.buyTrades,
        sellTrades: b.sellTrades,
        listedCount: b.listedCount,
        medianPremium: computeMedian(b.allPremiums),
        buyMedianPremium: computeMedian(b.buyPremiums),
        sellMedianPremium: computeMedian(b.sellPremiums),
        minPremium: b.allPremiums.length > 0 ? Math.min(...b.allPremiums) : null,
        maxPremium: b.allPremiums.length > 0 ? Math.max(...b.allPremiums) : null,
        btcPrice: btcPrice !== null ? Math.round(btcPrice * 100) / 100 : null
      };
    });

    const priceSource: DashboardStats['priceSource'] =
      usedRecordedPrice && usedImpliedPrice
        ? 'mixed'
        : usedRecordedPrice
          ? 'recorded'
          : usedImpliedPrice
            ? 'implied'
            : 'none';

    const totalTrades = settledRows.length;
    const daysInPeriod = Math.max(1, Math.round((endMs - startMs) / (24 * 60 * 60 * 1000)));
    const averageTradeSats =
      tradeVolumes.length > 0
        ? Math.round(tradeVolumes.reduce((a, b) => a + b, 0) / tradeVolumes.length)
        : null;
    const medianTradeSats = computeMedian(tradeVolumes);
    const averageTradesPerDay = totalTrades / daysInPeriod;

    const byCurrency: Record<string, PeriodCurrencyStats> = {};
    for (const [code, data] of Object.entries(rawByCurrency)) {
      byCurrency[code] = {
        trades: data.trades,
        buyTrades: data.buyTrades,
        sellTrades: data.sellTrades,
        volumeSats: data.volumeSats,
        volumeFiat: data.volumeFiat,
        medianPremium: computeMedian(data.premiums),
        averagePremium: computeMean(data.premiums)
      };
    }

    // Conversion rates are strictly cohort-consistent against orders listed inside [startMs, endMs).
    const listedCount = listedRows.length;
    const takenCount = cohortTakenCount;
    const completionRate =
      takenCount > 0 ? Math.min(100, Math.round((cohortSettledCount / takenCount) * 1000) / 10) : null;
    const fillRate =
      listedCount > 0 ? Math.min(100, Math.round((cohortSettledCount / listedCount) * 1000) / 10) : null;

    let comparison: PeriodStats['comparison'] = null;
    const retentionCutoffMs = (getHourBucket(endMs) - DEFAULT_STATS_RETENTION_HOURS) * 3600000;
    if (
      !emptyScope &&
      prevStartMs !== undefined &&
      prevEndMs !== undefined &&
      prevEndMs > prevStartMs &&
      prevStartMs >= retentionCutoffMs
    ) {
      const prevAgg = this.database.db
        .prepare(
          `SELECT COUNT(*) AS prev_trades,
                  COALESCE(SUM(CASE WHEN volume_sats > 0 THEN volume_sats ELSE 0 END), 0) AS prev_volume
           FROM stats_offers
           WHERE status = 'success'
             AND (
               (settled_at_ms >= ? AND settled_at_ms < ?)
               OR (settled_at_ms IS NULL AND event_time_ms >= ? AND event_time_ms < ?)
               OR (settled_at_ms IS NULL AND event_time_ms IS NULL AND hour_bucket * 3600000 >= ? AND hour_bucket * 3600000 < ?)
             )${offerFilter.sql}`
        )
        .get(prevStartMs, prevEndMs, prevStartMs, prevEndMs, prevStartMs, prevEndMs, ...offerFilter.args) as
        | { prev_trades: number; prev_volume: number }
        | undefined;

      const prevTrades = prevAgg?.prev_trades ?? 0;
      const prevVolumeSats = prevAgg?.prev_volume ?? 0;
      comparison = {
        prevVolumeSats,
        prevTrades,
        volumeChangePercent:
          prevVolumeSats > 0
            ? Math.round(((totalVolumeSats - prevVolumeSats) / prevVolumeSats) * 1000) / 10
            : null,
        tradesChangePercent:
          prevTrades > 0
            ? Math.round(((totalTrades - prevTrades) / prevTrades) * 1000) / 10
            : null
      };
    }

    const healthRows = emptyScope
      ? []
      : (this.database.db
          .prepare(
            `SELECT node_pubkey, SUM(checks) AS checks, SUM(healthy_checks) AS healthy
             FROM stats_node_health
             WHERE hour_bucket >= ? AND hour_bucket <= ?${
               normalizedNodes !== null
                 ? ` AND LOWER(node_pubkey) IN (${normalizedNodes.map(() => '?').join(', ')})`
                 : ''
             }
             GROUP BY node_pubkey`
          )
          .all(startBucket, endBucket, ...(normalizedNodes ?? [])) as Array<{
          node_pubkey: string;
          checks: number;
          healthy: number;
        }>);

    const healthByNode = new Map<string, number>();
    let totalChecks = 0;
    let totalHealthy = 0;
    for (const h of healthRows) {
      totalChecks += h.checks || 0;
      totalHealthy += h.healthy || 0;
      if (h.checks > 0) {
        healthByNode.set(h.node_pubkey, Math.round((h.healthy / h.checks) * 1000) / 10);
      }
      ensureNode(h.node_pubkey);
    }
    const nodeHealthPercent =
      totalChecks > 0 ? Math.round((totalHealthy / totalChecks) * 1000) / 10 : null;

    const byNode: DashboardNodeStats[] = Array.from(rawByNode.entries())
      .map(([pubkey, data]) => ({
        pubkey,
        trades: data.trades,
        buyTrades: data.buyTrades,
        sellTrades: data.sellTrades,
        listedCount: data.listedCount,
        volumeSats: data.volumeSats,
        medianPremium: computeMedian(data.premiums),
        healthPercent: healthByNode.get(pubkey) ?? null
      }))
      .sort((a, b) => b.volumeSats - a.volumeSats || b.trades - a.trades || b.listedCount - a.listedCount);

    let maxCellTrades = 0;
    let maxCellListed = 0;
    for (const cell of heatmapGrid) {
      if (cell.trades > maxCellTrades) maxCellTrades = cell.trades;
      if (cell.listed > maxCellListed) maxCellListed = cell.listed;
    }

    const useTradesForPeak = totalTrades > 0;
    let peakHour: DashboardHourSummary | null = null;
    for (const h of byHour) {
      const score = useTradesForPeak ? h.trades : h.listed;
      const bestScore = peakHour ? (useTradesForPeak ? peakHour.trades : peakHour.listed) : 0;
      if (score > 0 && (peakHour === null || score > bestScore || (score === bestScore && h.volumeSats > peakHour.volumeSats))) {
        peakHour = h;
      }
    }

    let peakDayTrades: number | null = null;
    let bestDayTrades = 0;
    let peakDayListed: number | null = null;
    let bestDayListed = 0;
    for (let d = 0; d < 7; d++) {
      if (tradesByDay[d] > bestDayTrades) {
        bestDayTrades = tradesByDay[d];
        peakDayTrades = d;
      }
      if (listedByDay[d] > bestDayListed) {
        bestDayListed = listedByDay[d];
        peakDayListed = d;
      }
    }
    const peakDayOfWeek = useTradesForPeak ? peakDayTrades : peakDayListed;

    const allTime =
      params.allTimeOverride ??
      this.getAllTimeStats({
        allowedNodes: params.allowedNodes,
        currencies: params.currencies,
        side
      });

    return {
      startMs,
      endMs,
      daysInPeriod,
      timezone,
      side,
      priceCurrency,
      priceSource,
      settled: {
        totalTrades,
        buyTrades,
        sellTrades,
        totalVolumeSats,
        averageTradeSats,
        medianTradeSats: medianTradeSats !== null ? Math.round(medianTradeSats) : null,
        averageTradesPerDay,
        medianPremium: computeMedian(allPremiums),
        averagePremium: computeMean(allPremiums),
        buyMedianPremium: computeMedian(buyPremiums),
        sellMedianPremium: computeMedian(sellPremiums),
        buyAveragePremium: computeMean(buyPremiums),
        sellAveragePremium: computeMean(sellPremiums),
        byCurrency
      },
      listedCount,
      takenCount,
      completionRate,
      fillRate,
      comparison,
      timeline,
      heatmap: {
        cells: heatmapGrid,
        byHour,
        peakHour,
        peakDayOfWeek,
        peakDayTrades,
        peakDayListed,
        maxCellTrades,
        maxCellListed
      },
      byNode,
      availableCurrencies,
      nodeHealthPercent,
      allTime
    };
  }

  *iterateOffersForExport(params: {
    startMs: number;
    endMs: number;
    allowedNodes?: string[];
    currencies?: string[];
    side?: DashboardSideFilter;
    limit?: number;
  }): Generator<DashboardOfferExportRow, void, undefined> {
    const normalizedNodes =
      params.allowedNodes === undefined
        ? null
        : Array.from(new Set(params.allowedNodes.map((n) => n.toLowerCase())));
    if (normalizedNodes !== null && normalizedNodes.length === 0) return;
    const normalizedCurrencies =
      params.currencies && params.currencies.length > 0
        ? Array.from(new Set(params.currencies.map((c) => c.toUpperCase())))
        : null;
    const side: DashboardSideFilter = params.side === 'buy' || params.side === 'sell' ? params.side : 'all';

    const clauses: string[] = [
      `((event_time_ms >= ? AND event_time_ms < ?)
        OR (event_time_ms IS NULL AND hour_bucket * 3600000 >= ? AND hour_bucket * 3600000 < ?)
        OR (status = 'success' AND (
          (settled_at_ms >= ? AND settled_at_ms < ?)
          OR (settled_at_ms IS NULL AND event_time_ms >= ? AND event_time_ms < ?)
          OR (settled_at_ms IS NULL AND event_time_ms IS NULL AND hour_bucket * 3600000 >= ? AND hour_bucket * 3600000 < ?)
        )))`
    ];
    const args: unknown[] = [
      params.startMs,
      params.endMs,
      params.startMs,
      params.endMs,
      params.startMs,
      params.endMs,
      params.startMs,
      params.endMs,
      params.startMs,
      params.endMs
    ];
    if (normalizedNodes !== null) {
      clauses.push(`LOWER(node_pubkey) IN (${normalizedNodes.map(() => '?').join(', ')})`);
      args.push(...normalizedNodes);
    }
    if (normalizedCurrencies !== null) {
      clauses.push(`UPPER(currency) IN (${normalizedCurrencies.map(() => '?').join(', ')})`);
      args.push(...normalizedCurrencies);
    }
    if (side !== 'all') {
      clauses.push('side = ?');
      args.push(side);
    }

    const limitSql =
      params.limit !== undefined && Number.isFinite(params.limit) && params.limit > 0
        ? ` LIMIT ${Math.floor(params.limit)}`
        : '';

    const stmt = this.database.db.prepare(
      `SELECT order_key, node_pubkey, currency, side, status, volume_sats, fiat_amount, premium, was_taken,
              COALESCE(event_time_ms, hour_bucket * 3600000) AS event_ms,
              settled_at_ms
       FROM stats_offers
       WHERE ${clauses.join(' AND ')}
       ORDER BY COALESCE(settled_at_ms, event_time_ms, hour_bucket * 3600000) DESC${limitSql}`
    );

    for (const r of stmt.iterate(...args) as Iterable<{
      order_key: string;
      node_pubkey: string;
      currency: string;
      side: 'buy' | 'sell';
      status: OrderStatus;
      volume_sats: number;
      fiat_amount: number | null;
      premium: number | null;
      was_taken: number;
      event_ms: number;
      settled_at_ms: number | null;
    }>) {
      yield {
        orderKey: r.order_key,
        eventTimeMs: r.event_ms,
        settledAtMs: r.settled_at_ms,
        nodePubkey: r.node_pubkey,
        currency: r.currency.toUpperCase(),
        side: r.side,
        status: r.status,
        volumeSats: r.volume_sats,
        fiatAmount: r.fiat_amount,
        premium: r.premium,
        wasTaken: r.was_taken === 1 || r.status === 'success'
      };
    }
  }

  getOffersForExport(params: {
    startMs: number;
    endMs: number;
    allowedNodes?: string[];
    currencies?: string[];
    side?: DashboardSideFilter;
    limit?: number;
  }): DashboardOfferExportRow[] {
    const out: DashboardOfferExportRow[] = [];
    for (const row of this.iterateOffersForExport(params)) {
      out.push(row);
    }
    return out;
  }
}

function computeMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function computeMean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function computeRangeStats(values: number[]): PremiumRangeStats {
  if (values.length === 0) return { min: null, max: null, median: null };
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    min: sorted[0],
    max: sorted[sorted.length - 1],
    median
  };
}
