import { ChannelRegistry } from '../channels/registry.js';
import { ConfigStore } from '../config/store.js';
import { formatOrderMessage } from '../formatting/orderFormatter.js';
import { MostroOrder } from '../nostr/types.js';
import { PriceService } from '../pricing/priceService.js';
import { OrderRepository } from '../storage/orderRepo.js';
import { StatsRepository } from '../storage/statsRepo.js';
import { matchRoutesForOrder } from './router.js';
import { logger } from '../utils/logger.js';

const log = logger.child('dispatcher');

export class OrderDispatcher {
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly configStore: ConfigStore,
    private readonly orderRepo: OrderRepository,
    private readonly statsRepo: StatsRepository,
    private readonly channels: ChannelRegistry,
    private readonly priceService: PriceService
  ) {}

  startRetryLoop(): void {
    if (this.retryTimer) return;
    this.retryTimer = setInterval(() => {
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

  async handleOrderEvent(order: MostroOrder): Promise<void> {
    const cfg = this.configStore.get();
    const { isNew } = this.orderRepo.upsertOrder(order);

    // Non-pending order -> clean up any sent messages across channels
    if (order.status !== 'pending') {
      await this.deleteMessagesForOrder(order.orderKey, `status=${order.status}`);
      return;
    }

    // Skip already-expired pending orders
    if (order.expiresAt && order.expiresAt <= Date.now()) {
      this.orderRepo.markOrderStatus(order.orderKey, 'expired');
      await this.deleteMessagesForOrder(order.orderKey, 'expired');
      return;
    }

    // Estimate sats for 24h volume stats
    const btcPrice = this.priceService.getCachedBtcPrice(order.fiatCode);
    const estSats = this.estimateOrderSats(order, btcPrice);
    if (isNew) {
      this.statsRepo.recordOffer(order, estSats);
    }

    // Only dispatch notifications when bot is active
    if (!cfg.botEnabled) {
      return;
    }

    const matchingRoutes = matchRoutesForOrder(order, cfg);
    if (matchingRoutes.length === 0) return;

    // Fetch fresh price if not yet cached so order message shows sats estimate
    let resolvedBtcPrice = btcPrice;
    if (!resolvedBtcPrice) {
      const priceRes = await this.priceService.getBtcPrice(order.fiatCode);
      resolvedBtcPrice = priceRes.price;
    }

    const node = this.orderRepo.getNode(order.nodePubkey);
    const nodeHealthPercent = this.statsRepo.getNodeHealthPercent(order.nodePubkey);

    // Dispatch in parallel across all matching routes
    await Promise.allSettled(
      matchingRoutes.map(async (route) => {
        if (this.orderRepo.hasSentMessage(order.orderKey, route.id)) {
          return;
        }

        const channel = this.channels.get(route.channel);
        if (!channel || !channel.isReady()) {
          log.debug(`Skipping route "${route.name}": channel ${route.channel} not ready`);
          return;
        }

        const formatted = formatOrderMessage({
          order,
          language: route.language,
          node,
          nodeHealthPercent,
          btcPrice: resolvedBtcPrice,
          orderLinkTemplate: route.orderLinkTemplate || cfg.orderLinkTemplate,
          relays: cfg.relays
        });

        try {
          const receipt = await channel.send(route, {
            text: formatted.whatsappText,
            html: formatted.telegramHtml,
            ...(formatted.orderUrl
              ? { button: { label: formatted.ctaLabel, url: formatted.orderUrl } }
              : {})
          });

          this.orderRepo.recordSentMessage({
            orderKey: order.orderKey,
            routeId: route.id,
            channel: route.channel,
            targetKey: receipt.targetKey,
            messageRef: receipt.messageRef
          });

          log.info(`Dispatched ${order.kind.toUpperCase()} ${order.fiatCode} order ${order.orderId} -> ${route.name} (${route.channel})`);
        } catch (err) {
          log.error(`Failed dispatching order ${order.orderId} to route "${route.name}"`, {
            channel: route.channel,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      })
    );
  }

  async handleOrderMissing(orderKey: string, reason: string): Promise<void> {
    this.orderRepo.markOrderStatus(orderKey, 'expired');
    await this.deleteMessagesForOrder(orderKey, reason);
  }

  async deleteMessagesForOrder(orderKey: string, reason: string): Promise<void> {
    const sentMessages = this.orderRepo.getSentMessagesForOrder(orderKey);
    if (sentMessages.length === 0) return;

    const cfg = this.configStore.get();
    const routeById = new Map(cfg.routes.map((r) => [r.id, r]));

    await Promise.allSettled(
      sentMessages.map(async (msg) => {
        const route = routeById.get(msg.route_id);
        // Respect per-route deleteInactive toggle (if route still exists and disabled it, keep message)
        if (route && !route.deleteInactive) {
          this.orderRepo.removeSentMessage(msg.id);
          return;
        }

        const channel = this.channels.get(msg.channel);
        if (!channel || !channel.isReady()) {
          this.orderRepo.markMessageDeletePending(msg.id);
          return;
        }

        const deleted = await channel.deleteMessage(msg.target_key, msg.message_ref);
        if (deleted) {
          this.orderRepo.removeSentMessage(msg.id);
          log.info(`Removed ${msg.channel} message for inactive order ${orderKey} (${reason})`);
        } else {
          this.orderRepo.markMessageDeletePending(msg.id);
        }
      })
    );
  }

  async retryPendingDeletions(): Promise<void> {
    const pending = this.orderRepo.getPendingDeletions();
    if (pending.length === 0) return;

    for (const msg of pending) {
      const channel = this.channels.get(msg.channel);
      if (!channel || !channel.isReady()) continue;
      const deleted = await channel.deleteMessage(msg.target_key, msg.message_ref);
      if (deleted) {
        this.orderRepo.removeSentMessage(msg.id);
      } else {
        this.orderRepo.markMessageDeletePending(msg.id);
      }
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
