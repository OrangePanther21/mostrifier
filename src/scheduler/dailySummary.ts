import { ChannelRegistry } from '../channels/registry.js';
import { AppConfig, RouteRule } from '../config/schema.js';
import { ConfigStore } from '../config/store.js';
import { formatDailySummary, selectTopCurrencies } from '../formatting/summaryFormatter.js';
import { PriceService } from '../pricing/priceService.js';
import { OrderRepository } from '../storage/orderRepo.js';
import { StatsRepository } from '../storage/statsRepo.js';
import { logger } from '../utils/logger.js';

const log = logger.child('daily-summary');

export class DailySummaryScheduler {
  private timer: NodeJS.Timeout | null = null;
  private nextRunTime: number | null = null;
  private running = false;
  private inFlight = new Set<Promise<unknown>>();

  constructor(
    private readonly configStore: ConfigStore,
    private readonly orderRepo: OrderRepository,
    private readonly statsRepo: StatsRepository,
    private readonly channels: ChannelRegistry,
    private readonly priceService: PriceService
  ) {}

  start(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextRunTime = null;
    const cfg = this.configStore.get().dailySummary;
    this.running = cfg.enabled;
    if (!cfg.enabled) {
      log.debug('Daily summary disabled');
      return;
    }
    if (this.inFlight.size > 0) {
      log.debug('Daily summary rescheduling deferred until the active run completes');
      return;
    }

    const delayMs = calculateDelayUntilTime(cfg.time, cfg.timezone);
    this.nextRunTime = Date.now() + delayMs;
    log.info(`Daily summary scheduled for ${new Date(this.nextRunTime).toISOString()} (${cfg.timezone})`);

    this.timer = setTimeout(() => {
      this.timer = null;
      this.sendSummaryToAllRoutes()
        .catch((err) => log.error('Scheduled daily summary failed', { error: String(err) }))
        .finally(() => {
          if (this.running) this.start();
        });
    }, delayMs);
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextRunTime = null;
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

  getNextRunTime(): number | null {
    return this.nextRunTime;
  }

  sendSummaryToAllRoutes(targetRouteId?: string): Promise<{ sent: number; errors: string[] }> {
    const run = this.executeSendSummaryToAllRoutes(targetRouteId);
    this.inFlight.add(run);
    run.finally(() => {
      this.inFlight.delete(run);
    });
    return run;
  }

  private async executeSendSummaryToAllRoutes(targetRouteId?: string): Promise<{ sent: number; errors: string[] }> {
    const cfg = this.configStore.get();
    const routes = cfg.routes.filter((r) => {
      if (!r.enabled) return false;
      if (targetRouteId) return r.id === targetRouteId;
      return r.dailySummary;
    });

    if (routes.length === 0) {
      return { sent: 0, errors: ['No eligible enabled routes configured for daily summary'] };
    }

    const nodesByPubkey = new Map(this.orderRepo.listNodes().map((n) => [n.pubkey, n]));
    const maxCurrencies = cfg.dailySummary.maxCurrencies ?? 3;

    // Precompute per-route filtered stats & displayed currencies so we only fetch prices we will display
    const routePlans = routes.map((route) => {
      const allowedNodes = resolveAllowedNodes(cfg, route);
      const stats = this.statsRepo.get24hStats({ allowedNodes });
      const candidateCurrencies =
        route.currencies.length > 0
          ? route.currencies
          : Object.keys(stats.offersByCurrency).length > 0
            ? Object.keys(stats.offersByCurrency)
            : ['USD', 'EUR'];
      const { displayed } = selectTopCurrencies(candidateCurrencies, stats, maxCurrencies);
      return { route, stats, candidateCurrencies, displayedCurrencies: displayed };
    });

    // Collect union of displayed currencies across routes
    const allCurrencies = new Set<string>();
    for (const plan of routePlans) {
      plan.displayedCurrencies.forEach((c) => allCurrencies.add(c));
    }

    const allPrices = await this.priceService.getMultiplePrices(
      Array.from(allCurrencies),
      cfg.dailySummary.sections.priceMovement
    );
    const priceByCode = new Map(allPrices.map((p) => [p.currency, p]));

    let sent = 0;
    const errors: string[] = [];

    for (const { route, stats, candidateCurrencies, displayedCurrencies } of routePlans) {
      const channel = this.channels.get(route.channel);
      if (!channel || !channel.isReady()) {
        errors.push(`Route "${route.name}": channel ${route.channel} is not connected`);
        continue;
      }

      const routePrices = displayedCurrencies
        .map((c) => priceByCode.get(c))
        .filter((p): p is NonNullable<typeof p> => Boolean(p));

      const formatted = formatDailySummary({
        stats,
        prices: routePrices,
        currencies: candidateCurrencies,
        nodesByPubkey,
        summaryConfig: cfg.dailySummary,
        language: route.language
      });

      try {
        const receipt = await channel.send(route, {
          text: formatted.whatsappText,
          html: formatted.telegramHtml
        });
        await channel.pinMessage(receipt.targetKey, receipt.messageRef, 86400);
        sent++;
        log.info(`Sent daily summary to route "${route.name}" (${route.channel})`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`Route "${route.name}": ${msg}`);
        log.error(`Failed sending daily summary to "${route.name}"`, { error: msg });
      }
    }

    return { sent, errors };
  }
}

export function resolveAllowedNodes(cfg: AppConfig, route?: RouteRule): string[] | undefined {
  const globalNodes =
    cfg.nodeMonitorMode === 'selected'
      ? cfg.selectedNodes.map((n) => n.toLowerCase())
      : undefined;

  const routeNodes =
    route && route.nodes.length > 0 ? route.nodes.map((n) => n.toLowerCase()) : undefined;

  if (globalNodes && routeNodes) {
    const globalSet = new Set(globalNodes);
    return routeNodes.filter((n) => globalSet.has(n));
  }
  return routeNodes ?? globalNodes;
}

export function calculateDelayUntilTime(timeStr: string, timezone: string, now = new Date()): number {
  const [hours, minutes] = timeStr.split(':').map(Number);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return 24 * 60 * 60 * 1000;
  }

  try {
    const todayStr = now.toLocaleDateString('en-CA', { timeZone: timezone });
    const offset = getTimezoneOffset(timezone, now);
    const target = new Date(`${todayStr}T${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00${offset}`);
    let delay = target.getTime() - now.getTime();
    if (delay <= 0) {
      target.setDate(target.getDate() + 1);
      delay = target.getTime() - now.getTime();
    }
    return delay;
  } catch {
    return 24 * 60 * 60 * 1000;
  }
}

function getTimezoneOffset(timezone: string, date: Date): string {
  try {
    const str = date.toLocaleString('en-US', { timeZone: timezone, timeZoneName: 'longOffset' });
    const match = str.match(/GMT([+-])(\d{1,2}):?(\d{2})?/);
    if (match) {
      return `${match[1]}${match[2].padStart(2, '0')}:${match[3] || '00'}`;
    }
    return '+00:00';
  } catch {
    return '+00:00';
  }
}
