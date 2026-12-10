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

function getHourBucket(tsMs = Date.now()): number {
  return Math.floor(tsMs / (60 * 60 * 1000));
}

export class StatsRepository {
  constructor(private readonly database: AppDatabase) {}

  /**
   * Records (or updates) an order in the rolling 24h statistics.
   *
   * The hour bucket comes from the signed Nostr event time (clamped to now), not
   * from when this process happened to see the event, so events replayed after a
   * restart or by reconciliation land in the hour they really belong to. A
   * `success` event moves the order into the hour it settled, so 24h "completed
   * trades" means trades that completed in the last 24h.
   */
  recordOffer(order: MostroOrder, estimatedSats: number): void {
    const now = Date.now();
    const eventMs = order.eventCreatedAt * 1000;
    const bucket = getHourBucket(Number.isFinite(eventMs) && eventMs > 0 ? Math.min(now, eventMs) : now);
    const volume = Math.max(0, Math.round(estimatedSats || 0));
    this.database.db
      .prepare(
        `INSERT INTO stats_offers
          (order_key, hour_bucket, node_pubkey, currency, side, volume_sats, premium, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(order_key) DO UPDATE SET
           status = excluded.status,
           hour_bucket = CASE
             WHEN excluded.status = 'success' THEN excluded.hour_bucket
             ELSE stats_offers.hour_bucket
           END,
           premium = COALESCE(excluded.premium, stats_offers.premium),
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
        order.status
      );
  }

  updateOfferStatus(orderKey: string, status: OrderStatus): void {
    this.database.db
      .prepare('UPDATE stats_offers SET status = ? WHERE order_key = ?')
      .run(status, orderKey);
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

  pruneOld(keepHours = 48): void {
    const cutoff = getHourBucket() - keepHours;
    this.database.db.prepare('DELETE FROM stats_offers WHERE hour_bucket < ?').run(cutoff);
    this.database.db.prepare('DELETE FROM stats_node_health WHERE hour_bucket < ?').run(cutoff);
  }

  reset(): void {
    this.database.db.prepare('DELETE FROM stats_offers').run();
    this.database.db.prepare('DELETE FROM stats_node_health').run();
  }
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
