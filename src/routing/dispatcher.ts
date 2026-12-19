import { ChannelRegistry } from '../channels/registry.js';
import { ConfigStore } from '../config/store.js';
import { buildOrderUrl, formatOrderMessage } from '../formatting/orderFormatter.js';
import { MostroOrder } from '../nostr/types.js';
import { PriceService } from '../pricing/priceService.js';
import { MAX_DELETE_ATTEMPTS, OrderRepository, SentMessageRow } from '../storage/orderRepo.js';
import { ShortLinkRepository } from '../storage/shortLinkRepo.js';
import { StatsRepository } from '../storage/statsRepo.js';
import { LinkShortenerService } from '../utils/linkShortener.js';
import { matchRoutesForOrder } from './router.js';
import { logger } from '../utils/logger.js';

const log = logger.child('dispatcher');

interface LatestOrderState {
  generation: number;
  order: MostroOrder | null;
}

function getOrderEventId(order: MostroOrder): string {
  const eventId = (order as MostroOrder & { eventId?: string }).eventId;
  return typeof eventId === 'string' ? eventId : '';
}

function compareOrderIdentity(a: MostroOrder, b: MostroOrder): number {
  if (a.eventCreatedAt !== b.eventCreatedAt) return a.eventCreatedAt > b.eventCreatedAt ? 1 : -1;
  const aId = getOrderEventId(a);
  const bId = getOrderEventId(b);
  if (aId === bId) return 0;
  return aId > bId ? 1 : -1;
}

export class OrderDispatcher {
  private retryTimer: NodeJS.Timeout | null = null;
  private pendingRetry: Promise<void> | null = null;
  private readonly orderQueues = new Map<string, Promise<void>>();
  private readonly latestOrders = new Map<string, LatestOrderState>();

  constructor(
    private readonly configStore: ConfigStore,
    private readonly orderRepo: OrderRepository,
    private readonly statsRepo: StatsRepository,
    private readonly channels: ChannelRegistry,
    private readonly priceService: PriceService,
    private readonly linkShortener?: LinkShortenerService,
    private readonly shortLinkRepo?: ShortLinkRepository
  ) {}

  startRetryLoop(): void {
    if (this.retryTimer) return;
    this.runRetentionCleanup();
    this.retryTimer = setInterval(() => {
      // Local retention must continue even when every Nostr relay is offline.
      this.runRetentionCleanup();
      this.retryPendingDeletions().catch((err) =>
        log.warn('Pending deletion retry failed', { error: String(err) })
      );
    }, 60 * 1000);
  }

  stopRetryLoop(): void {
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
  }

  handleOrderEvent(order: MostroOrder): Promise<void> {
    const generation = this.registerOrderEvent(order);
    return this.enqueueForOrder(order.orderKey, () => this.processOrderEvent(order, generation));
  }

  handleOrderMissing(orderKey: string, reason: string): Promise<void> {
    const latest = this.latestOrders.get(orderKey);
    const generation = (latest?.generation ?? 0) + 1;
    this.latestOrders.set(orderKey, { generation, order: null });
    return this.enqueueForOrder(orderKey, async () => {
      const current = this.latestOrders.get(orderKey);
      if (!current || current.generation !== generation || current.order !== null) return;
      this.orderRepo.markOrderStatus(orderKey, 'expired');
      this.statsRepo.updateOfferStatus(orderKey, 'expired');
      await this.deleteMessagesForOrderNow(orderKey, reason);
    });
  }

  deleteMessagesForOrder(orderKey: string, reason: string): Promise<void> {
    return this.enqueueForOrder(orderKey, () => this.deleteMessagesForOrderNow(orderKey, reason));
  }

  /** Wait for queued work, but never let shutdown hang on a channel request. */
  async drain(timeoutMs = 5000): Promise<boolean> {
    const timeout = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 5000;
    const deadline = Date.now() + timeout;

    while (this.orderQueues.size > 0 || this.pendingRetry) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;

      const pending = [
        ...Array.from(this.orderQueues.values()),
        ...(this.pendingRetry ? [this.pendingRetry] : [])
      ];
      let timer: NodeJS.Timeout | undefined;
      const completed = await Promise.race([
        Promise.allSettled(pending).then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), remaining);
        })
      ]);
      if (timer) clearTimeout(timer);
      if (!completed) return false;
    }
    return true;
  }

  private registerOrderEvent(order: MostroOrder): number {
    const latest = this.latestOrders.get(order.orderKey);
    if (latest?.order && compareOrderIdentity(order, latest.order) <= 0) {
      // Duplicates share the current generation; older revisions are queued
      // only so they can be rejected without disturbing the current order.
      return latest.generation;
    }

    const generation = (latest?.generation ?? 0) + 1;
    this.latestOrders.set(order.orderKey, { generation, order });
    return generation;
  }

  private enqueueForOrder(orderKey: string, task: () => Promise<void>): Promise<void> {
    const previous = this.orderQueues.get(orderKey) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    let tracked: Promise<void>;
    tracked = run.finally(() => {
      if (this.orderQueues.get(orderKey) === tracked) {
        this.orderQueues.delete(orderKey);
        this.latestOrders.delete(orderKey);
      }
    });
    this.orderQueues.set(orderKey, tracked);
    return tracked;
  }

  private isLatestOrder(order: MostroOrder, generation: number): boolean {
    const latest = this.latestOrders.get(order.orderKey);
    return Boolean(
      latest &&
        latest.generation === generation &&
        latest.order &&
        compareOrderIdentity(order, latest.order) === 0
    );
  }

  private isCurrentOrder(order: MostroOrder, generation: number, requirePending = false): boolean {
    if (!this.isLatestOrder(order, generation)) return false;
    const current = this.orderRepo.getOrder(order.orderKey);
    if (!current) return false;
    if (
      current.event_created_at !== order.eventCreatedAt ||
      (current.event_id || '') !== getOrderEventId(order)
    ) {
      return false;
    }
    if (requirePending) {
      return (
        current.status === 'pending' &&
        (!current.expires_at || current.expires_at > Date.now()) &&
        (!current.expiration || current.expiration > Date.now())
      );
    }
    return true;
  }

  private isOrderAuthorAllowed(order: MostroOrder): boolean {
    const cfg = this.configStore.get();
    return (
      cfg.nodeMonitorMode !== 'selected' ||
      cfg.selectedNodes.includes(order.nodePubkey.toLowerCase())
    );
  }

  private async processOrderEvent(order: MostroOrder, generation: number): Promise<void> {
    if (!this.isLatestOrder(order, generation) || !this.isOrderAuthorAllowed(order)) return;
    const initialCfg = this.configStore.get();
    const protectedNodes = initialCfg.nodeMonitorMode === 'selected' ? initialCfg.selectedNodes : [];
    const { accepted } = this.orderRepo.upsertOrder(order, protectedNodes);
    if (!accepted) return;

    const btcPrice = this.priceService.getCachedBtcPrice(order.fiatCode);
    if (btcPrice !== null && btcPrice > 0) {
      this.recordBtcPriceBestEffort(order.fiatCode, btcPrice);
    }
    const estSats = this.estimateOrderSats(order, btcPrice);

    // Non-pending order -> record/update status in stats and clean up any sent messages across channels.
    if (order.status !== 'pending') {
      if (order.status === 'success' || order.status === 'in-progress') {
        // Ensure taken and completed trades are captured even if Mostrifier came online after the initial pending event.
        this.statsRepo.recordOffer(order, estSats);
      } else {
        this.statsRepo.updateOfferStatus(order.orderKey, order.status);
      }
      await this.deleteMessagesForOrderNow(order.orderKey, `status=${order.status}`);
      return;
    }

    // Skip already-expired pending orders, including persisted NIP-40 expiry.
    if (
      (order.expiresAt && order.expiresAt <= Date.now()) ||
      (order.expiration && order.expiration <= Date.now())
    ) {
      if (this.isCurrentOrder(order, generation)) {
        this.orderRepo.markOrderStatus(order.orderKey, 'expired');
        this.statsRepo.updateOfferStatus(order.orderKey, 'expired');
        await this.deleteMessagesForOrderNow(order.orderKey, 'expired');
      }
      return;
    }

    // Record (idempotently) the accepted pending offer in 24h volume & premium stats.
    this.statsRepo.recordOffer(order, estSats);

    const cfg = this.configStore.get();
    if (!cfg.botEnabled || matchRoutesForOrder(order, cfg).length === 0) return;

    // Fetch fresh price if not yet cached so order message shows sats estimate.
    let resolvedBtcPrice = btcPrice;
    if (!resolvedBtcPrice) {
      const priceRes = await this.priceService.getBtcPrice(order.fiatCode);
      resolvedBtcPrice = priceRes.price;
      if (resolvedBtcPrice !== null && resolvedBtcPrice > 0) {
        this.recordBtcPriceBestEffort(order.fiatCode, resolvedBtcPrice);
      }
    }

    if (!this.isCurrentOrder(order, generation, true) || !this.isOrderAuthorAllowed(order)) return;
    const currentCfg = this.configStore.get();
    if (!currentCfg.botEnabled) return;
    const matchingRoutes = matchRoutesForOrder(order, currentCfg);
    if (matchingRoutes.length === 0) return;

    const node = this.orderRepo.getNode(order.nodePubkey);
    const linkRelays = node?.relays && node.relays.length > 0 ? node.relays : currentCfg.relays;
    const shortenedByTemplate = new Map<string, Promise<string | null>>();

    // Telegram only exposes the order link as an inline button (never as visible text),
    // so shortening it gains nothing and would needlessly involve a third-party shortener.
    const resolveOrderUrl = (
      template: string | undefined,
      shorten: boolean
    ): Promise<string | null> => {
      const key = `${shorten ? 's' : 'r'}|${template || ''}`;
      const existing = shortenedByTemplate.get(key);
      if (existing) return existing;
      const promise = (async () => {
        const rawUrl = buildOrderUrl(template, order, linkRelays);
        if (!rawUrl) return null;
        if (!shorten || !this.linkShortener || currentCfg.linkShortener.mode === 'none') {
          return rawUrl;
        }
        return this.linkShortener.shorten(rawUrl, order.orderKey, currentCfg.linkShortener);
      })();
      shortenedByTemplate.set(key, promise);
      return promise;
    };

    // Different routes can send in parallel; all work for this order is serialized.
    await Promise.allSettled(
      matchingRoutes.map(async (route) => {
        if (!this.isCurrentOrder(order, generation, true) || !this.isOrderAuthorAllowed(order)) return;
        if (this.orderRepo.hasSentMessage(order.orderKey, route.id)) return;

        const channel = this.channels.get(route.channel);
        if (!channel || !channel.isReady()) {
          log.debug(`Skipping route "${route.name}": channel ${route.channel} not ready`);
          return;
        }

        const effectiveTemplate = route.orderLinkTemplate || currentCfg.orderLinkTemplate;
        const resolvedOrderUrl = await resolveOrderUrl(effectiveTemplate, route.channel !== 'telegram');

        const formatted = formatOrderMessage({
          order,
          language: route.language,
          node,
          btcPrice: resolvedBtcPrice,
          orderLinkTemplate: effectiveTemplate,
          orderUrlOverride: resolvedOrderUrl,
          includeHashtags: Boolean(route.includeHashtags),
          relays: currentCfg.relays
        });

        if (
          !this.isCurrentOrder(order, generation, true) ||
          !this.isOrderAuthorAllowed(order) ||
          this.orderRepo.hasSentMessage(order.orderKey, route.id)
        ) {
          return;
        }

        try {
          const receipt = await channel.send(route, {
            text: formatted.whatsappText,
            html: formatted.telegramHtml,
            ...(formatted.orderUrl
              ? { button: { label: formatted.ctaLabel, url: formatted.orderUrl } }
              : {})
          });

          // Always persist a returned receipt. If a newer revision arrived while
          // the send was in flight, remove this stale message before continuing.
          let recorded: boolean;
          try {
            recorded = this.orderRepo.recordSentMessage({
              orderKey: order.orderKey,
              routeId: route.id,
              channel: route.channel,
              targetKey: receipt.targetKey,
              messageRef: receipt.messageRef
            });
          } catch (persistError) {
            // The order may have been explicitly cleared while the send was in
            // flight. Do not leave a newly returned message untracked by default.
            const deleted = await channel.deleteMessage(receipt.targetKey, receipt.messageRef);
            if (!deleted) {
              log.warn('A message whose receipt could not be persisted also could not be deleted', {
                orderKey: order.orderKey
              });
            }
            log.error('Notification receipt persistence failed', {
              orderKey: order.orderKey,
              error: persistError instanceof Error ? persistError.message : String(persistError)
            });
            return;
          }
          if (!recorded) {
            // A previous receipt already exists. Never replace it and orphan the
            // earlier message; remove this duplicate instead.
            const deleted = await channel.deleteMessage(receipt.targetKey, receipt.messageRef);
            if (!deleted) log.warn('A duplicate notification could not be deleted', { orderKey: order.orderKey });
            return;
          }

          if (this.isCurrentOrder(order, generation, true) && this.isOrderAuthorAllowed(order)) {
            log.info(
              `Dispatched ${order.kind.toUpperCase()} ${order.fiatCode} order ${order.orderId} -> ${route.name} (${route.channel})`
            );
            return;
          }

          await this.deleteStaleReceipt(order.orderKey, route.id, channel, receipt);
        } catch (err) {
          log.error(`Failed dispatching order ${order.orderId} to route "${route.name}"`, {
            channel: route.channel,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      })
    );
  }

  private async deleteStaleReceipt(
    orderKey: string,
    routeId: string,
    channel: NonNullable<ReturnType<ChannelRegistry['get']>>,
    receipt: { targetKey: string; messageRef: string }
  ): Promise<void> {
    const stored = this.orderRepo
      .getSentMessagesForOrder(orderKey)
      .find((message) => message.route_id === routeId);
    if (!stored) return;

    try {
      const deleted = await channel.deleteMessage(receipt.targetKey, receipt.messageRef);
      if (deleted) {
        this.orderRepo.removeSentMessage(stored.id);
      } else {
        this.orderRepo.markMessageDeletePending(stored.id);
      }
    } catch {
      this.orderRepo.markMessageDeletePending(stored.id);
    }
  }

  private async deleteMessagesForOrderNow(orderKey: string, reason: string): Promise<void> {
    const sentMessages = this.orderRepo.getSentMessagesForOrder(orderKey);
    if (sentMessages.length === 0) return;

    const cfg = this.configStore.get();
    const routeById = new Map(cfg.routes.map((route) => [route.id, route]));

    await Promise.allSettled(
      sentMessages.map(async (msg) => {
        const route = routeById.get(msg.route_id);
        // Respect per-route deleteInactive toggle (if route still exists and disabled it, keep message).
        if (route && !route.deleteInactive) {
          this.orderRepo.removeSentMessage(msg.id);
          return;
        }

        const channel = this.channels.get(msg.channel);
        if (!channel || !channel.isReady()) {
          this.orderRepo.markMessageDeletePending(msg.id);
          return;
        }

        try {
          const deleted = await channel.deleteMessage(msg.target_key, msg.message_ref);
          if (deleted) {
            this.orderRepo.removeSentMessage(msg.id);
            log.info(`Removed ${msg.channel} message for inactive order ${orderKey} (${reason})`);
          } else {
            this.orderRepo.markMessageDeletePending(msg.id);
          }
        } catch {
          this.orderRepo.markMessageDeletePending(msg.id);
        }
      })
    );
  }

  retryPendingDeletions(): Promise<void> {
    if (this.pendingRetry) return this.pendingRetry;
    const run = this.retryPendingDeletionsNow();
    let tracked: Promise<void>;
    tracked = run.finally(() => {
      if (this.pendingRetry === tracked) this.pendingRetry = null;
    });
    this.pendingRetry = tracked;
    return tracked;
  }

  private async retryPendingDeletionsNow(): Promise<void> {
    const pending = this.orderRepo.getPendingDeletions();

    for (const msg of pending) {
      await this.enqueueForOrder(msg.order_key, () => this.retryDeletion(msg));
    }
  }

  private async retryDeletion(msg: SentMessageRow): Promise<void> {
    const current = this.orderRepo
      .getSentMessagesForOrder(msg.order_key)
      .find((row) => row.id === msg.id && row.delete_pending === 1);
    if (!current) return;

    const channel = this.channels.get(current.channel);
    if (!channel || !channel.isReady()) return;

    try {
      const deleted = await channel.deleteMessage(current.target_key, current.message_ref);
      if (deleted) {
        this.orderRepo.removeSentMessage(current.id);
      } else {
        this.orderRepo.markMessageDeletePending(current.id);
        if (current.delete_attempts + 1 >= MAX_DELETE_ATTEMPTS) {
          log.warn('Deletion retries exhausted; retaining dead-letter receipt for recovery', {
            orderKey: current.order_key
          });
        }
      }
    } catch {
      this.orderRepo.markMessageDeletePending(current.id);
    }
  }

  private runRetentionCleanup(): void {
    try {
      this.orderRepo.runRetentionCleanup({ selectedNodes: this.configStore.get().selectedNodes });
      this.shortLinkRepo?.cleanupExpired();
    } catch (err) {
      log.warn('Local retention cleanup failed', { error: String(err) });
    }
  }

  private recordBtcPriceBestEffort(currency: string, price: number): void {
    try {
      this.statsRepo.recordBtcPrice(currency, price);
    } catch (err) {
      log.warn('Failed recording BTC price snapshot', {
        currency,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  private estimateOrderSats(order: MostroOrder, btcPrice: number | null): number {
    if (order.satsAmount && order.satsAmount > 0) return order.satsAmount;
    if (!btcPrice || btcPrice <= 0) return 0;
    const fiat = order.isRange ? order.maxAmount : order.fiatAmount;
    if (!fiat || fiat <= 0) return 0;
    const adjusted = btcPrice * (1 + (order.premium ?? 0) / 100);
    return adjusted > 0 ? Math.round((fiat / adjusted) * 100_000_000) : 0;
  }
}
