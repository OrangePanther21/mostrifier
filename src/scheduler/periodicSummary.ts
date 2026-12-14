import { ChannelRegistry } from '../channels/registry.js';
import { ChannelMessagePayload } from '../channels/types.js';
import {
  PeriodicSummaryPeriod,
  RouteRule
} from '../config/schema.js';
import { ConfigStore } from '../config/store.js';
import { renderPeriodicInfographicPng } from '../formatting/infographicRenderer.js';
import {
  buildSamplePeriodStats,
  formatPeriodicSummary,
  resolvePeriodicAllowedNodes,
  resolveScopedSingleNode
} from '../formatting/periodicSummaryFormatter.js';
import { OrderRepository } from '../storage/orderRepo.js';
import { StatsRepository } from '../storage/statsRepo.js';
import { IconLoader } from '../utils/iconLoader.js';
import { logger } from '../utils/logger.js';
import {
  getCompletedPeriodWindow,
  isPeriodDueNow
} from './periodWindows.js';

const log = logger.child('periodic-summary');

const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const ALL_PERIODS: PeriodicSummaryPeriod[] = ['weekly', 'monthly', 'quarterly'];

function isRouteSubscribed(route: RouteRule, period: PeriodicSummaryPeriod): boolean {
  if (period === 'weekly') return Boolean(route.weeklySummary);
  if (period === 'monthly') return Boolean(route.monthlySummary);
  return Boolean(route.quarterlySummary);
}

export class PeriodicSummaryScheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight = new Set<Promise<unknown>>();

  constructor(
    private readonly configStore: ConfigStore,
    private readonly orderRepo: OrderRepository,
    private readonly statsRepo: StatsRepository,
    private readonly channels: ChannelRegistry,
    private readonly iconLoader: IconLoader
  ) {}

  start(): void {
    this.stop();
    const cfg = this.configStore.get().periodicSummary;
    const anyEnabled = cfg.periods.weekly || cfg.periods.monthly || cfg.periods.quarterly;
    this.running = anyEnabled;
    if (!anyEnabled) {
      log.debug('Periodic summaries disabled');
      return;
    }

    log.info('Periodic summary scheduler active', {
      weekly: cfg.periods.weekly,
      monthly: cfg.periods.monthly,
      quarterly: cfg.periods.quarterly,
      time: cfg.time,
      timezone: cfg.timezone
    });

    // Run an immediate check (handles restart catch-up) and then poll every 5 minutes.
    this.scheduleCheck();
    this.timer = setInterval(() => {
      this.scheduleCheck();
    }, CHECK_INTERVAL_MS);
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async drain(timeoutMs = 5000): Promise<boolean> {
    if (this.inFlight.size === 0) return true;
    let timeout: NodeJS.Timeout | undefined;
    const expired = new Promise<false>((resolve) => {
      timeout = setTimeout(() => resolve(false), timeoutMs);
    });
    const completed = Promise.allSettled(Array.from(this.inFlight)).then(() => true as const);
    const result = await Promise.race([completed, expired]);
    if (timeout) clearTimeout(timeout);
    return result;
  }

  private scheduleCheck(): void {
    if (!this.running || this.inFlight.size > 0) return;
    const run = this.checkDuePeriods().catch((err) => {
      log.error('Periodic summary check failed', { error: String(err) });
    });
    this.inFlight.add(run);
    run.finally(() => {
      this.inFlight.delete(run);
    });
  }

  async checkDuePeriods(now = new Date()): Promise<{ sent: number; errors: string[] }> {
    const cfg = this.configStore.get();
    const ps = cfg.periodicSummary;
    let totalSent = 0;
    const allErrors: string[] = [];

    for (const period of ALL_PERIODS) {
      if (!ps.periods[period]) continue;
      const window = getCompletedPeriodWindow(period, ps.timezone, 'EN', now);
      if (!isPeriodDueNow(window, ps.time, ps.timezone, now)) continue;

      const res = await this.executeSendPeriod({
        period,
        now,
        isManualTest: false
      });
      totalSent += res.sent;
      allErrors.push(...res.errors);
    }

    return { sent: totalSent, errors: allErrors };
  }

  sendPeriodNow(options: {
    period: PeriodicSummaryPeriod;
    routeId?: string;
    useSampleData?: boolean;
    now?: Date;
  }): Promise<{ sent: number; skipped: number; errors: string[] }> {
    const run = this.executeSendPeriod({
      period: options.period,
      targetRouteId: options.routeId,
      useSampleData: options.useSampleData,
      now: options.now ?? new Date(),
      isManualTest: true
    });
    this.inFlight.add(run);
    run.finally(() => {
      this.inFlight.delete(run);
    });
    return run;
  }

  private async executeSendPeriod(params: {
    period: PeriodicSummaryPeriod;
    targetRouteId?: string;
    useSampleData?: boolean;
    now: Date;
    isManualTest: boolean;
  }): Promise<{ sent: number; skipped: number; errors: string[] }> {
    const cfg = this.configStore.get();
    const ps = cfg.periodicSummary;

    const routes = cfg.routes.filter((route) => {
      if (!route.enabled) return false;
      if (params.targetRouteId) return route.id === params.targetRouteId;
      return isRouteSubscribed(route, params.period);
    });

    if (routes.length === 0) {
      return {
        sent: 0,
        skipped: 0,
        errors: params.isManualTest
          ? [`No enabled routes are subscribed to ${params.period} summaries`]
          : []
      };
    }

    const nodesByPubkey = new Map(this.orderRepo.listNodes().map((n) => [n.pubkey, n]));
    let sent = 0;
    let skipped = 0;
    const errors: string[] = [];

    for (const route of routes) {
      const window = getCompletedPeriodWindow(params.period, ps.timezone, route.language, params.now);

      if (!params.isManualTest && this.statsRepo.hasSentPeriodicSummary(params.period, window.periodKey, route.id)) {
        skipped++;
        continue;
      }

      const channel = this.channels.get(route.channel);
      if (!channel || !channel.isReady()) {
        if (params.isManualTest) {
          errors.push(`Route "${route.name}": channel ${route.channel} is not connected`);
        }
        continue;
      }

      const allowedNodes = resolvePeriodicAllowedNodes(cfg, ps, route);
      const singleNode = resolveScopedSingleNode(allowedNodes, nodesByPubkey);
      const currencies = route.currencies.length > 0 ? route.currencies : undefined;

      const stats = params.useSampleData
        ? buildSamplePeriodStats(window, currencies || ['PYG', 'USD'])
        : this.statsRepo.getPeriodStats({
            startMs: window.startMs,
            endMs: window.endMs,
            prevStartMs: window.prevStartMs,
            prevEndMs: window.prevEndMs,
            chartBuckets: window.chartBuckets,
            allowedNodes,
            currencies
          });

      if (!params.isManualTest && ps.skipEmptyPeriods && stats.settled.totalTrades === 0) {
        this.statsRepo.recordSentPeriodicSummary(params.period, window.periodKey, route.id, params.now.getTime());
        skipped++;
        log.info(`Skipped empty ${params.period} summary (${window.periodKey}) for route "${route.name}"`);
        continue;
      }

      const formatted = formatPeriodicSummary({
        window,
        stats,
        periodicConfig: ps,
        language: route.language,
        singleNode
      });

      const effectiveFormat =
        route.periodicSummaryFormat === 'default' ? ps.format : route.periodicSummaryFormat;

      let payload: ChannelMessagePayload = {
        text: formatted.whatsappText,
        html: formatted.telegramHtml
      };

      if (effectiveFormat === 'infographic') {
        try {
          const resolvedIcon = await this.iconLoader.resolveBrandingIcon({
            mode: ps.branding.iconMode,
            nodePictureUrl: singleNode?.picture
          });
          const rendered = renderPeriodicInfographicPng({
            window,
            stats,
            periodicConfig: ps,
            language: route.language,
            singleNode,
            iconDataUrl: resolvedIcon?.dataUrl ?? null,
            iconSource: resolvedIcon?.source
          });
          payload = {
            text: formatted.captionText,
            html: formatted.captionHtml,
            image: {
              buffer: rendered.buffer,
              mimeType: 'image/png',
              filename: `mostro-${window.periodKey.toLowerCase()}.png`,
              width: rendered.width,
              height: rendered.height
            }
          };
        } catch (err) {
          log.warn('Infographic rendering failed; falling back to text-only periodic summary', {
            period: params.period,
            route: route.name,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }

      try {
        const receipt = await channel.send(route, payload);
        if (ps.pinMessage) {
          const pinDuration = params.period === 'weekly' ? 7 * 86400 : 30 * 86400;
          await channel.pinMessage(receipt.targetKey, receipt.messageRef, pinDuration);
        }
        if (!params.isManualTest) {
          this.statsRepo.recordSentPeriodicSummary(params.period, window.periodKey, route.id, params.now.getTime());
        }
        sent++;
        log.info(`Sent ${params.period} summary (${window.periodKey}) to route "${route.name}" (${route.channel})`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`Route "${route.name}": ${msg}`);
        log.error(`Failed sending ${params.period} summary to "${route.name}"`, { error: msg });
      }
    }

    return { sent, skipped, errors };
  }
}
