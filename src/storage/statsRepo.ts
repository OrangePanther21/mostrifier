import { AppDatabase } from './db.js';
import { MostroOrder, OrderStatus } from '../nostr/types.js';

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

export const DEFAULT_STATS_RETENTION_HOURS = 400 * 24;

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

function getHourBucket(tsMs = Date.now()): number {
  return Math.floor(tsMs / (60 * 60 * 1000));
}

function resolveOrderFiatAmount(order: MostroOrder): number | null {
  const candidate = order.isRange ? (order.maxAmount ?? order.minAmount) : order.fiatAmount;
  return typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0 ? candidate : null;
}

export class StatsRepository {
  constructor(private readonly database: AppDatabase) {}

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
  }

  updateOfferStatus(orderKey: string, status: OrderStatus): void {
    const wasTaken = status === 'in-progress' || status === 'success' ? 1 : 0;
    const settledAt = status === 'success' ? Date.now() : null;
    this.database.db
      .prepare(
        `UPDATE stats_offers
         SET status = ?,
             was_taken = MAX(was_taken, ?),
             settled_at_ms = CASE WHEN ? IS NOT NULL THEN COALESCE(settled_at_ms, ?) ELSE settled_at_ms END
         WHERE order_key = ?`
      )
      .run(status, wasTaken, settledAt, settledAt, orderKey);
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

  getAllTimeStats(options?: { allowedNodes?: string[]; currencies?: string[] }): AllTimeStats {
    const allowedSet =
      options?.allowedNodes === undefined
        ? null
        : new Set(options.allowedNodes.map((n) => n.toLowerCase()));
    const currencySet =
      options?.currencies && options.currencies.length > 0
        ? new Set(options.currencies.map((c) => c.toUpperCase()))
        : null;

    const byCurrency: Record<string, { trades: number; volumeSats: number; volumeFiat: number }> = {};
    let totalTrades = 0;
    let totalVolumeSats = 0;
    let firstTradeMs: number | null = null;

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

    const archiveRows = this.database.db
      .prepare(
        `SELECT node_pubkey, currency, trade_count, volume_sats, volume_fiat, first_trade_ms
         FROM stats_lifetime_archive`
      )
      .all() as Array<{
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

    const liveRows = this.database.db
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
      .all() as Array<{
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
   * Prunes raw hourly rows older than `keepHours` (default 400 days) while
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

      this.database.db.prepare('DELETE FROM stats_offers WHERE hour_bucket < ?').run(cutoff);
      this.database.db.prepare('DELETE FROM stats_node_health WHERE hour_bucket < ?').run(cutoff);
      // Keep periodic send history for 2 years.
      const sentCutoff = Date.now() - 730 * 24 * 60 * 60 * 1000;
      this.database.db.prepare('DELETE FROM sent_periodic_summaries WHERE sent_at < ?').run(sentCutoff);
    });
    tx();
  }

  reset(): void {
    this.database.db.prepare('DELETE FROM stats_offers').run();
    this.database.db.prepare('DELETE FROM stats_node_health').run();
    this.database.db.prepare('DELETE FROM stats_lifetime_archive').run();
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
