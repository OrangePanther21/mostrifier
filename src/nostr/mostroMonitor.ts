import { EventEmitter } from 'events';
import type { Event as NostrEvent, Filter } from 'nostr-tools';
import { ConfigStore, pubkeyToNpub } from '../config/store.js';
import { OrderRepository } from '../storage/orderRepo.js';
import { StatsRepository } from '../storage/statsRepo.js';
import { NostrRelayPool } from './relayPool.js';
import {
  MOSTRO_KINDS,
  parseExchangeRatesEvent,
  parseHealthEvent,
  parseNodeInfoEvent,
  parseNodeProfileEvent,
  parseOrderEvent,
  parseRelayListEvent,
  sanitizeRelayUrl
} from './parser.js';
import { MostroOrder, OrderMonitor, RelayStatus } from './types.js';
import { logger } from '../utils/logger.js';

const log = logger.child('mostro-monitor');

/**
 * Monitors Mostro nodes on Nostr relays:
 * - Live subscriptions for kind 38383 (orders), 38385 (info), 38389 (health), 30078 (rates)
 * - Periodic reconciliation to handle missed events and NIP-40 expirations
 * - NIP-65 (kind 10002) relay discovery for monitored nodes every 6 hours
 */
export class MostroNostrMonitor extends EventEmitter implements OrderMonitor {
  private pool = new NostrRelayPool();
  private liveSubIds: string[] = [];
  private reconcileTimer: NodeJS.Timeout | null = null;
  private nip65Timer: NodeJS.Timeout | null = null;
  private nextReconcileTime: number | null = null;
  private reconciling = false;
  private running = false;

  /** Highest event created_at seen per orderKey to ensure newest revision wins across relays */
  private latestEventTs = new Map<string, number>();

  constructor(
    private readonly configStore: ConfigStore,
    private readonly orderRepo: OrderRepository,
    private readonly statsRepo: StatsRepository
  ) {
    super();
    this.pool.on('status', (statuses: RelayStatus[]) => {
      this.emit('relayStatusChanged', statuses);
    });
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const cfg = this.configStore.get();

    const bootstrapRelays = cfg.relays
      .map((u) => sanitizeRelayUrl(u, cfg.allowLocalRelays))
      .filter((u): u is string => Boolean(u));

    log.info(`Starting Mostro Nostr monitor with ${bootstrapRelays.length} bootstrap relays`);
    this.pool.setRelays(bootstrapRelays, 'bootstrap');

    // Wait briefly for initial connections before opening subscriptions
    await new Promise((r) => setTimeout(r, 1500));

    this.setupLiveSubscriptions();
    await this.refreshNodeRelaysAndMetadata();
    await this.reconcileNow();
    this.scheduleReconciliation();

    // Refresh NIP-65 relay lists every 6 hours
    this.nip65Timer = setInterval(() => {
      this.refreshNodeRelaysAndMetadata().catch((err) =>
        log.warn('Periodic NIP-65 refresh failed', { error: String(err) })
      );
    }, 6 * 60 * 60 * 1000);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.nip65Timer) {
      clearInterval(this.nip65Timer);
      this.nip65Timer = null;
    }
    this.nextReconcileTime = null;
    this.clearLiveSubscriptions();
    this.pool.closeAll();
    log.info('Mostro Nostr monitor stopped');
  }

  async applyConfigUpdate(): Promise<void> {
    if (!this.running) return;
    const cfg = this.configStore.get();
    const bootstrapRelays = cfg.relays
      .map((u) => sanitizeRelayUrl(u, cfg.allowLocalRelays))
      .filter((u): u is string => Boolean(u));

    this.pool.setRelays(bootstrapRelays, 'bootstrap');
    this.clearLiveSubscriptions();
    this.setupLiveSubscriptions();
    this.scheduleReconciliation();
    await this.refreshNodeRelaysAndMetadata();
  }

  getRelayStatuses(): RelayStatus[] {
    return this.pool.getStatuses();
  }

  getNextReconcileTime(): number | null {
    return this.nextReconcileTime;
  }

  isReconciling(): boolean {
    return this.reconciling;
  }

  private clearLiveSubscriptions(): void {
    for (const id of this.liveSubIds) {
      this.pool.unsubscribe(id);
    }
    this.liveSubIds = [];
  }

  private getMonitoredAuthors(): string[] | undefined {
    const cfg = this.configStore.get();
    if (cfg.nodeMonitorMode === 'selected' && cfg.selectedNodes.length > 0) {
      return cfg.selectedNodes;
    }
    return undefined;
  }

  private setupLiveSubscriptions(): void {
    const authors = this.getMonitoredAuthors();
    const sinceRecent = Math.floor(Date.now() / 1000) - 24 * 60 * 60;

    // 1. Orders subscription (kind 38383)
    const orderFilter: Filter = {
      kinds: [MOSTRO_KINDS.ORDER],
      '#y': ['mostro'],
      '#z': ['order'],
      since: sinceRecent,
      ...(authors ? { authors } : {})
    };

    const orderSubId = this.pool.subscribe([orderFilter], (event) => {
      this.handleOrderEvent(event);
    });
    this.liveSubIds.push(orderSubId);

    // 2. Node discovery & metadata (kind 38385 info, 38389 health, 30078 rates)
    const metaFilters: Filter[] = [
      {
        kinds: [MOSTRO_KINDS.INFO],
        '#y': ['mostro'],
        since: Math.floor(Date.now() / 1000) - 7 * 24 * 60 * 60
      },
      {
        kinds: [MOSTRO_KINDS.HEALTH],
        since: Math.floor(Date.now() / 1000) - 6 * 60 * 60,
        ...(authors ? { authors } : {})
      },
      {
        kinds: [MOSTRO_KINDS.EXCHANGE_RATES],
        '#d': ['mostro-rates'],
        since: Math.floor(Date.now() / 1000) - 2 * 60 * 60,
        ...(authors ? { authors } : {})
      }
    ];

    const metaSubId = this.pool.subscribe(metaFilters, (event) => {
      this.handleMetadataEvent(event);
    });
    this.liveSubIds.push(metaSubId);

    log.info('Live Nostr subscriptions active', {
      mode: this.configStore.get().nodeMonitorMode,
      authorsCount: authors ? authors.length : 'all'
    });
  }

  private handleOrderEvent(event: NostrEvent): void {
    const order = parseOrderEvent(event);
    if (!order) return;

    const cfg = this.configStore.get();
    if (
      cfg.nodeMonitorMode === 'selected' &&
      cfg.selectedNodes.length > 0 &&
      !cfg.selectedNodes.includes(order.nodePubkey)
    ) {
      return;
    }

    // Conflict resolution across relays: newest created_at wins
    const prevTs = this.latestEventTs.get(order.orderKey);
    if (prevTs !== undefined && prevTs > order.eventCreatedAt) {
      return;
    }
    this.latestEventTs.set(order.orderKey, order.eventCreatedAt);

    // Ensure node exists in repo even if we haven't seen its kind 38385 yet
    const existingNode = this.orderRepo.getNode(order.nodePubkey);
    if (!existingNode) {
      const stubNode = {
        pubkey: order.nodePubkey,
        npub: order.nodeNpub,
        name: order.nodeName,
        lastSeenAt: order.eventCreatedAt * 1000
      };
      this.orderRepo.upsertNode(stubNode);
      this.emit('nodeDiscovered', stubNode);
    } else if (!order.nodeName && existingNode.name) {
      order.nodeName = existingNode.name;
    }

    this.emit('order', order);
  }

  private handleMetadataEvent(event: NostrEvent): void {
    if (event.kind === MOSTRO_KINDS.INFO) {
      const info = parseNodeInfoEvent(event);
      if (info) {
        this.orderRepo.upsertNode(info);
        this.statsRepo.recordNodeCheck(info.pubkey, !info.maintenanceMode);
        this.emit('nodeDiscovered', this.orderRepo.getNode(info.pubkey) || info);
      }
    } else if (event.kind === MOSTRO_KINDS.PROFILE) {
      const profile = parseNodeProfileEvent(event);
      if (profile && profile.pubkey) {
        const existing = this.orderRepo.getNode(profile.pubkey);
        if (existing) {
          this.orderRepo.upsertNode({ ...existing, ...profile, lastSeenAt: Math.max(existing.lastSeenAt, profile.lastSeenAt || Date.now()) });
          this.emit('nodeDiscovered', this.orderRepo.getNode(profile.pubkey)!);
        }
      }
    } else if (event.kind === MOSTRO_KINDS.HEALTH) {
      const health = parseHealthEvent(event);
      if (health) {
        const existing = this.orderRepo.getNode(health.pubkey);
        if (existing) {
          this.orderRepo.upsertNode({
            ...existing,
            healthStatus: health.status,
            healthUpdatedAt: health.updatedAt,
            lastSeenAt: Math.max(existing.lastSeenAt, health.updatedAt)
          });
          this.statsRepo.recordNodeCheck(health.pubkey, health.status === 'ok');
          this.emit('nodeDiscovered', this.orderRepo.getNode(health.pubkey)!);
        }
      }
    } else if (event.kind === MOSTRO_KINDS.EXCHANGE_RATES) {
      const rates = parseExchangeRatesEvent(event);
      if (rates) {
        this.emit('ratesUpdated', rates);
      }
    }
  }

  private async refreshNodeRelaysAndMetadata(): Promise<void> {
    const cfg = this.configStore.get();
    const knownPubkeys = new Set<string>([
      ...cfg.selectedNodes,
      ...this.orderRepo.listNodes().map((n) => n.pubkey)
    ]);

    // Ensure pinned nodes are seeded in DB
    for (const pubkey of cfg.selectedNodes) {
      if (!this.orderRepo.getNode(pubkey)) {
        this.orderRepo.upsertNode({
          pubkey,
          npub: pubkeyToNpub(pubkey),
          lastSeenAt: 0
        });
      }
    }

    if (knownPubkeys.size === 0) return;
    const authors = Array.from(knownPubkeys).slice(0, 100);

    const { events } = await this.pool.query(
      [
        { kinds: [MOSTRO_KINDS.PROFILE, MOSTRO_KINDS.RELAY_LIST], authors },
        { kinds: [MOSTRO_KINDS.INFO], authors }
      ],
      { timeoutMs: 6000 }
    );

    const nip65Relays = new Set<string>();
    const latestByAuthorKind = new Map<string, NostrEvent>();

    for (const ev of events) {
      const key = `${ev.pubkey}:${ev.kind}`;
      const existing = latestByAuthorKind.get(key);
      if (!existing || ev.created_at > existing.created_at) {
        latestByAuthorKind.set(key, ev);
      }
    }

    for (const ev of latestByAuthorKind.values()) {
      if (ev.kind === MOSTRO_KINDS.RELAY_LIST) {
        const relays = parseRelayListEvent(ev, cfg.allowLocalRelays);
        if (relays.length > 0) {
          const existing = this.orderRepo.getNode(ev.pubkey.toLowerCase());
          if (existing) {
            this.orderRepo.upsertNode({ ...existing, relays, lastSeenAt: Math.max(existing.lastSeenAt, ev.created_at * 1000) });
          }
          // Only auto-connect NIP-65 relays of monitored nodes (capped to avoid relay explosion)
          if (cfg.nodeMonitorMode === 'selected' && cfg.selectedNodes.includes(ev.pubkey.toLowerCase())) {
            for (const r of relays.slice(0, 5)) nip65Relays.add(r);
          }
        }
      } else {
        this.handleMetadataEvent(ev);
      }
    }

    if (nip65Relays.size > 0) {
      this.pool.setRelays(Array.from(nip65Relays).slice(0, 12), 'nip65');
    }
  }

  private scheduleReconciliation(): void {
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
    }
    const intervalMs = this.configStore.get().reconcileIntervalMinutes * 60 * 1000;
    this.nextReconcileTime = Date.now() + intervalMs;

    this.reconcileTimer = setInterval(async () => {
      this.nextReconcileTime = Date.now() + intervalMs;
      await this.reconcileNow();
    }, intervalMs);

    log.info(`Reconciliation scheduled every ${this.configStore.get().reconcileIntervalMinutes} minute(s)`);
  }

  /**
   * Reconciles local tracked pending orders against live relay state.
   * Safety rule: if NO relay answers, never touch or delete tracked orders.
   */
  async reconcileNow(): Promise<void> {
    if (this.reconciling) return;
    this.reconciling = true;

    try {
      const now = Date.now();
      const pendingOrders = this.orderRepo.getPendingOrders();

      // 1. Check natural local expirations first (NIP-40 / expires_at)
      for (const row of pendingOrders) {
        if (row.expires_at && row.expires_at <= now) {
          log.info(`Order ${row.order_id} reached expires_at locally`);
          this.emit('orderMissing', row.order_key, 'expired');
        }
      }

      // 2. Query relays for current state of orders
      const authors = this.getMonitoredAuthors();
      const filter: Filter = {
        kinds: [MOSTRO_KINDS.ORDER],
        '#y': ['mostro'],
        '#z': ['order'],
        since: Math.floor(Date.now() / 1000) - 48 * 60 * 60,
        ...(authors ? { authors } : {})
      };

      const { events, respondedRelays } = await this.pool.query([filter], { timeoutMs: 10000 });

      if (respondedRelays.size === 0) {
        log.warn('Reconciliation skipped: no Nostr relay responded (preserving tracked orders)');
        return;
      }

      // Deduplicate by orderKey keeping newest event
      const newestOrders = new Map<string, MostroOrder>();
      const seenNodes = new Set<string>();

      for (const ev of events) {
        const order = parseOrderEvent(ev);
        if (!order) continue;
        seenNodes.add(order.nodePubkey);
        const existing = newestOrders.get(order.orderKey);
        if (!existing || order.eventCreatedAt > existing.eventCreatedAt) {
          newestOrders.set(order.orderKey, order);
        }
      }

      for (const nodePubkey of seenNodes) {
        this.statsRepo.recordNodeCheck(nodePubkey, true);
      }

      // Emit all reconciled orders (new pending ones or status changes)
      for (const order of newestOrders.values()) {
        const prevTs = this.latestEventTs.get(order.orderKey);
        if (prevTs === undefined || order.eventCreatedAt >= prevTs) {
          this.latestEventTs.set(order.orderKey, order.eventCreatedAt);
          this.emit('order', order);
        }
      }

      // Any tracked pending order whose node WAS reachable on responding relays,
      // yet is completely absent (NIP-40 deleted by relay), should be marked expired
      const stillPending = this.orderRepo.getPendingOrders();
      for (const row of stillPending) {
        if (!newestOrders.has(row.order_key)) {
          // Only mark missing if either the order's node responded with other events,
          // or multiple relays answered EOSE cleanly and order is older than 10 minutes
          const nodeActive = seenNodes.has(row.node_pubkey);
          const ageMs = now - row.first_seen_at;
          if (nodeActive || (respondedRelays.size >= 2 && ageMs > 10 * 60 * 1000)) {
            log.info(`Order ${row.order_id} absent on responding relays during reconciliation`);
            this.emit('orderMissing', row.order_key, 'removed from relays');
          }
        }
      }

      this.orderRepo.cleanupOldInactiveOrders();
      this.statsRepo.pruneOld();
      log.debug(`Reconciliation complete (${respondedRelays.size} relays, ${newestOrders.size} orders)`);
    } catch (err) {
      log.error('Reconciliation error', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      this.reconciling = false;
    }
  }
}
