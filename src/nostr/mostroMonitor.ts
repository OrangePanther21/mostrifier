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
  sanitizeRelayUrl,
  isValidNostrEvent,
  verifyNostrEvent
} from './parser.js';
import { MostroOrder, OrderMonitor, RelayStatus } from './types.js';
import { logger } from '../utils/logger.js';
import { TorProxyManager } from '../utils/tor.js';

const log = logger.child('mostro-monitor');
const MAX_ORDER_REVISIONS = 5000;

interface OrderRevision {
  createdAt: number;
  eventId: string;
}

/**
 * Monitors Mostro nodes on Nostr relays:
 * - Live subscriptions for kind 38383 (orders), 38385 (info), 38389 (health), 30078 (rates)
 * - Periodic reconciliation to handle missed events and NIP-40 expirations
 * - NIP-65 (kind 10002) relay discovery for monitored nodes every 6 hours
 */
export class MostroNostrMonitor extends EventEmitter implements OrderMonitor {
  private pool: NostrRelayPool;
  private liveSubIds: string[] = [];
  private reconcileTimer: NodeJS.Timeout | null = null;
  private nip65Timer: NodeJS.Timeout | null = null;
  private nextReconcileTime: number | null = null;
  private reconciling = false;
  private running = false;
  private generation = 0;

  /** Bounded LRU revisions: created_at first, then event id for deterministic ties. */
  private latestOrderEvents = new Map<string, OrderRevision>();

  constructor(
    private readonly configStore: ConfigStore,
    private readonly orderRepo: OrderRepository,
    private readonly statsRepo: StatsRepository,
    private readonly torProxy?: TorProxyManager
  ) {
    super();
    this.pool = new NostrRelayPool(torProxy);
    this.pool.on('status', (statuses: RelayStatus[]) => {
      this.emit('relayStatusChanged', statuses);
    });
  }

  private allowOnionRelays(): boolean {
    const cfg = this.configStore.get();
    return Boolean(cfg.tor?.enabled && cfg.tor?.routeNostr);
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const generation = ++this.generation;
    const cfg = this.configStore.get();
    const allowOnion = this.allowOnionRelays();

    const bootstrapRelays = cfg.relays
      .map((u) => sanitizeRelayUrl(u, cfg.allowLocalRelays, allowOnion))
      .filter((u): u is string => Boolean(u));

    log.info(`Starting Mostro Nostr monitor with ${bootstrapRelays.length} bootstrap relays`);
    this.pool.setRelays(bootstrapRelays, 'bootstrap', cfg.allowLocalRelays);
    if (cfg.nodeMonitorMode === 'selected' && cfg.selectedNodes.length === 0) {
      this.pool.setRelays([], 'nip65', false);
    }

    // Wait briefly for initial connections before opening subscriptions
    if (bootstrapRelays.length > 0) await new Promise((r) => setTimeout(r, allowOnion ? 3500 : 1500));
    if (!this.running || generation !== this.generation) return;

    this.setupLiveSubscriptions();
    await this.refreshNodeRelaysAndMetadata(generation);
    if (!this.running || generation !== this.generation) return;
    await this.reconcileNow(generation);
    if (!this.running || generation !== this.generation) return;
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
    this.generation++;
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

  async applyConfigUpdate(forceReconnectRelays = false): Promise<void> {
    if (!this.running) return;
    const generation = ++this.generation;
    const cfg = this.configStore.get();
    const allowOnion = this.allowOnionRelays();
    const bootstrapRelays = cfg.relays
      .map((u) => sanitizeRelayUrl(u, cfg.allowLocalRelays, allowOnion))
      .filter((u): u is string => Boolean(u));

    // Drop relays that are no longer allowed (e.g. .onion after Tor is turned off)
    // BEFORE reconnecting, so nothing is ever dialed through the wrong path.
    this.pool.setRelays(bootstrapRelays, 'bootstrap', cfg.allowLocalRelays);
    if (!allowOnion) this.pool.removeOnionRelays();
    if (cfg.nodeMonitorMode === 'selected' && cfg.selectedNodes.length === 0) {
      this.pool.setRelays([], 'nip65', false);
    }
    if (forceReconnectRelays) {
      this.pool.reconnectAll();
    }

    // If no bootstrap relay is connected yet (e.g. relay list or Tor proxy just changed), wait briefly for handshakes
    const hasConnectedRelay = this.pool.getStatuses().some((r) => r.connected);
    if (!hasConnectedRelay && bootstrapRelays.length > 0) {
      await new Promise((r) => setTimeout(r, allowOnion ? 3500 : 1500));
      if (!this.running || generation !== this.generation) return;
    }

    this.clearLiveSubscriptions();
    this.setupLiveSubscriptions();
    this.scheduleReconciliation();
    await this.refreshNodeRelaysAndMetadata(generation);
    if (!this.running || generation !== this.generation) return;
    await this.reconcileNow(generation);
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
    if (cfg.nodeMonitorMode === 'selected') {
      // An empty selection means no authors, never an unfiltered subscription.
      return cfg.selectedNodes.map((pubkey) => pubkey.toLowerCase());
    }
    return undefined;
  }

  private isAuthorAllowed(pubkey: string): boolean {
    const authors = this.getMonitoredAuthors();
    return authors === undefined || authors.includes(pubkey.toLowerCase());
  }

  private nodeWriteOptions(pubkey: string) {
    const cfg = this.configStore.get();
    const selected = cfg.nodeMonitorMode === 'selected' ? cfg.selectedNodes : [];
    return {
      protected: selected.some((selectedPubkey) => selectedPubkey.toLowerCase() === pubkey.toLowerCase()),
      protectedPubkeys: selected
    };
  }

  private compareRevisions(
    createdAt: number,
    eventId: string,
    previous: OrderRevision | undefined
  ): boolean {
    if (!previous) return true;
    if (createdAt !== previous.createdAt) return createdAt > previous.createdAt;
    // Lexicographic comparison is locale-independent and matches storage's
    // conflict rule. Exact duplicates do not need to be emitted again.
    return eventId > previous.eventId;
  }

  private shouldEmitOrder(order: MostroOrder, retryIfMissing = false): boolean {
    const eventId = order.eventId || '';
    const previous = this.latestOrderEvents.get(order.orderKey);
    if (!this.compareRevisions(order.eventCreatedAt, eventId, previous)) {
      const isSameRevision =
        previous?.createdAt === order.eventCreatedAt && previous.eventId === eventId;
      return Boolean(
        retryIfMissing &&
        isSameRevision &&
        !this.orderRepo.getOrder(order.orderKey)
      );
    }

    this.latestOrderEvents.delete(order.orderKey);
    this.latestOrderEvents.set(order.orderKey, { createdAt: order.eventCreatedAt, eventId });
    while (this.latestOrderEvents.size > MAX_ORDER_REVISIONS) {
      const oldest = this.latestOrderEvents.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.latestOrderEvents.delete(oldest);
    }
    return true;
  }

  private setupLiveSubscriptions(): void {
    const authors = this.getMonitoredAuthors();
    const hasMonitoredAuthors = !authors || authors.length > 0;
    const sinceRecent = Math.floor(Date.now() / 1000) - 24 * 60 * 60;

    // 1. Orders subscription (kind 38383) — strictly scoped to monitored authors (fail-closed if empty)
    if (hasMonitoredAuthors) {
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
    } else {
      log.info('Selected-node mode has no selected nodes; order monitoring paused (node discovery active)');
    }

    // 2. Always discover public Mostro nodes (kind 38385 info) so users can browse & select nodes in the UI.
    //    Health, profiles, and exchange rates remain strictly scoped to monitored authors.
    const metaFilters: Filter[] = [
      {
        kinds: [MOSTRO_KINDS.INFO],
        '#y': ['mostro'],
        '#z': ['info'],
        since: Math.floor(Date.now() / 1000) - 7 * 24 * 60 * 60
      }
    ];
    if (hasMonitoredAuthors) {
      metaFilters.push(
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
      );
      if (authors) {
        metaFilters.push({
          kinds: [MOSTRO_KINDS.PROFILE],
          authors,
          since: Math.floor(Date.now() / 1000) - 7 * 24 * 60 * 60
        });
      }
    }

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

    if (!this.isAuthorAllowed(order.nodePubkey)) return;

    // Conflict resolution across relays: newest created_at, then event id.
    if (!this.shouldEmitOrder(order)) return;

    // Ensure node exists in repo even if we haven't seen its kind 38385 yet
    const existingNode = this.orderRepo.getNode(order.nodePubkey);
    if (!existingNode) {
      const stubNode = {
        pubkey: order.nodePubkey,
        npub: order.nodeNpub,
        name: order.nodeName,
        lastSeenAt: order.eventCreatedAt * 1000
      };
      this.orderRepo.upsertNode(stubNode, this.nodeWriteOptions(order.nodePubkey));
      this.emit('nodeDiscovered', stubNode);
    } else if (!order.nodeName && existingNode.name) {
      order.nodeName = existingNode.name;
    }

    this.emit('order', order);
  }

  private handleMetadataEvent(event: NostrEvent): void {
    if (!isValidNostrEvent(event)) return;
    if (event.kind === MOSTRO_KINDS.INFO) {
      // Allow public Mostro node discovery (kind 38385) regardless of selected-node filter
      // so the Web UI can list available nodes for users to pick from. Only record node health
      // stats for monitored authors; orders, NIP-65 relays, and exchange rates stay fail-closed.
      const info = parseNodeInfoEvent(event);
      if (info) {
        const accepted = this.orderRepo.upsertNodeEvent(
          info,
          'info',
          event.created_at * 1000,
          event.id,
          this.nodeWriteOptions(info.pubkey)
        );
        if (!accepted) return;
        if (this.isAuthorAllowed(info.pubkey)) {
          this.statsRepo.recordNodeCheck(info.pubkey, !info.maintenanceMode);
        }
        this.emit('nodeDiscovered', this.orderRepo.getNode(info.pubkey) || info);
      }
      return;
    }

    if (!this.isAuthorAllowed(event.pubkey)) return;

    if (event.kind === MOSTRO_KINDS.PROFILE) {
      const profile = parseNodeProfileEvent(event);
      if (profile && profile.pubkey) {
        const existing = this.orderRepo.getNode(profile.pubkey);
        if (existing) {
          const accepted = this.orderRepo.upsertNodeEvent(
            {
              ...existing,
              ...profile,
              lastSeenAt: Math.max(existing.lastSeenAt, profile.lastSeenAt || 0)
            },
            'profile',
            event.created_at * 1000,
            event.id,
            this.nodeWriteOptions(profile.pubkey)
          );
          if (accepted) this.emit('nodeDiscovered', this.orderRepo.getNode(profile.pubkey)!);
        }
      }
    } else if (event.kind === MOSTRO_KINDS.HEALTH) {
      const health = parseHealthEvent(event);
      if (health) {
        const existing = this.orderRepo.getNode(health.pubkey);
        if (existing) {
          const accepted = this.orderRepo.upsertNodeEvent(
            {
              ...existing,
              healthStatus: health.status,
              healthUpdatedAt: health.updatedAt,
              lastSeenAt: Math.max(existing.lastSeenAt, health.updatedAt)
            },
            'health',
            event.created_at * 1000,
            event.id,
            this.nodeWriteOptions(health.pubkey)
          );
          if (!accepted) return;
          this.statsRepo.recordNodeCheck(health.pubkey, health.status === 'ok');
          this.emit('nodeDiscovered', this.orderRepo.getNode(health.pubkey)!);
        }
      }
    } else if (event.kind === MOSTRO_KINDS.EXCHANGE_RATES) {
      // A valid Nostr signature proves control of a key, not that the key is a
      // trusted price source. In discovery/all mode, use the Yadio fallback.
      const cfg = this.configStore.get();
      if (cfg.nodeMonitorMode !== 'selected' || cfg.selectedNodes.length === 0) return;
      const rates = parseExchangeRatesEvent(event);
      if (rates) this.emit('ratesUpdated', rates);
    }
  }

  private async refreshNodeRelaysAndMetadata(expectedGeneration = this.generation): Promise<void> {
    if (!this.running || expectedGeneration !== this.generation) return;
    const cfg = this.configStore.get();
    const selectedAuthors = cfg.selectedNodes.map((pubkey) => pubkey.toLowerCase());
    const knownPubkeys = new Set<string>(
      cfg.nodeMonitorMode === 'selected'
        ? selectedAuthors
        : [...selectedAuthors, ...this.orderRepo.listNodes().map((node) => node.pubkey.toLowerCase())]
    );

    // Ensure pinned nodes are seeded in DB
    for (const pubkey of selectedAuthors) {
      if (!this.orderRepo.getNode(pubkey)) {
        this.orderRepo.upsertNode(
          {
            pubkey,
            npub: pubkeyToNpub(pubkey),
            lastSeenAt: 0
          },
          { protected: true, protectedPubkeys: selectedAuthors }
        );
      }
    }

    if (knownPubkeys.size === 0) {
      if (cfg.nodeMonitorMode === 'selected') this.pool.setRelays([], 'nip65', false);
      // Even with no selected nodes yet, run a one-shot discovery query for kind 38385
      // so the Nodes & Relays directory populates immediately after startup.
      const { events: discovered } = await this.pool.query(
        [
          {
            kinds: [MOSTRO_KINDS.INFO],
            '#y': ['mostro'],
            '#z': ['info'],
            since: Math.floor(Date.now() / 1000) - 7 * 24 * 60 * 60
          }
        ],
        { timeoutMs: 6000 }
      );
      if (!this.running || expectedGeneration !== this.generation) return;
      for (const ev of discovered) {
        this.handleMetadataEvent(ev);
      }
      return;
    }
    const authors = Array.from(knownPubkeys).slice(0, 100);

    const { events } = await this.pool.query(
      [
        { kinds: [MOSTRO_KINDS.PROFILE, MOSTRO_KINDS.RELAY_LIST], authors },
        { kinds: [MOSTRO_KINDS.INFO], authors, '#y': ['mostro'], '#z': ['info'] }
      ],
      { timeoutMs: 6000 }
    );
    if (!this.running || expectedGeneration !== this.generation) return;

    const nip65Relays = new Set<string>();
    const latestByAuthorKind = new Map<string, NostrEvent>();

    for (const ev of events) {
      if (!isValidNostrEvent(ev)) continue;
      try {
        // Verify before newest-event selection so a forged candidate cannot
        // shadow an older valid event from the same author/kind.
        if (!verifyNostrEvent(ev)) continue;
      } catch {
        continue;
      }
      const author = ev.pubkey.toLowerCase();
      if (!knownPubkeys.has(author) || !this.isAuthorAllowed(author)) continue;
      const key = `${author}:${ev.kind}`;
      const existing = latestByAuthorKind.get(key);
      if (
        !existing ||
        ev.created_at > existing.created_at ||
        (ev.created_at === existing.created_at && ev.id.toLowerCase() > existing.id.toLowerCase())
      ) {
        latestByAuthorKind.set(key, ev);
      }
    }

    for (const ev of latestByAuthorKind.values()) {
      if (ev.kind === MOSTRO_KINDS.RELAY_LIST) {
        // Untrusted NIP-65 relay lists must never target loopback/private addresses
        // even when the operator enabled `allowLocalRelays` for explicit bootstrap relays.
        const relays = parseRelayListEvent(ev, false, this.allowOnionRelays());
        if (relays.length > 0) {
          const existing = this.orderRepo.getNode(ev.pubkey.toLowerCase());
          if (existing) {
            this.orderRepo.upsertNodeEvent(
              { ...existing, relays, lastSeenAt: Math.max(existing.lastSeenAt, ev.created_at * 1000) },
              'relays',
              ev.created_at * 1000,
              ev.id,
              this.nodeWriteOptions(ev.pubkey)
            );
          }
          // Only auto-connect NIP-65 relays of monitored nodes (capped to avoid relay explosion)
          if (cfg.nodeMonitorMode === 'selected' && selectedAuthors.includes(ev.pubkey.toLowerCase())) {
            for (const r of relays.slice(0, 5)) nip65Relays.add(r);
          }
        }
      } else {
        this.handleMetadataEvent(ev);
      }
    }

    if (cfg.nodeMonitorMode === 'selected') {
      this.pool.setRelays(Array.from(nip65Relays).slice(0, 12), 'nip65', false);
    }
  }

  private scheduleReconciliation(): void {
    if (!this.running) return;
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

  /** Run retention locally even when every relay is unavailable. */
  private runLocalCleanup(): void {
    const cfg = this.configStore.get();
    this.orderRepo.runRetentionCleanup({
      selectedNodes: cfg.nodeMonitorMode === 'selected' ? cfg.selectedNodes : []
    });
    this.statsRepo.pruneOld();
  }

  /**
   * Reconciles local tracked pending orders against live relay state.
   * Absence from a selective relay response is never evidence of deletion:
   * only signed terminal events, local expiration, and retention cleanup can
   * remove an order.
   */
  async reconcileNow(expectedGeneration = this.generation): Promise<void> {
    if (this.reconciling || !this.running || expectedGeneration !== this.generation) return;
    this.reconciling = true;

    try {
      const now = Date.now();
      const pendingOrders = this.orderRepo.getPendingOrders();

      // Check local expires_at and persisted NIP-40 expiration first.
      for (const row of pendingOrders) {
        if (
          (typeof row.expires_at === 'number' && row.expires_at <= now) ||
          (typeof row.expiration === 'number' && row.expiration <= now)
        ) {
          log.info(`Order ${row.order_id} reached a local expiration`);
          this.emit('orderMissing', row.order_key, 'expired');
        }
      }

      // Age or relay absence alone is not proof that an order is inactive.
      // Hard storage caps bound non-expiring orders without deleting live ones.

      const authors = this.getMonitoredAuthors();
      if (authors && authors.length === 0) {
        log.debug('Reconciliation has no selected authors; skipping relay query');
        return;
      }

      const filter: Filter = {
        kinds: [MOSTRO_KINDS.ORDER],
        '#y': ['mostro'],
        '#z': ['order'],
        since: Math.floor(Date.now() / 1000) - 48 * 60 * 60,
        ...(authors ? { authors } : {})
      };

      const { events, respondedRelays } = await this.pool.query([filter], { timeoutMs: 10000 });
      if (!this.running || expectedGeneration !== this.generation) return;
      if (respondedRelays.size === 0) {
        log.warn('No Nostr relay responded; retaining orders and running local cleanup');
        return;
      }

      // Deduplicate by orderKey keeping newest created_at, then greatest id.
      const newestOrders = new Map<string, MostroOrder>();
      const seenNodes = new Set<string>();
      for (const ev of events) {
        const order = parseOrderEvent(ev);
        if (!order || !this.isAuthorAllowed(order.nodePubkey)) continue;
        seenNodes.add(order.nodePubkey);
        const existing = newestOrders.get(order.orderKey);
        if (
          !existing ||
          order.eventCreatedAt > existing.eventCreatedAt ||
          (order.eventCreatedAt === existing.eventCreatedAt &&
            (order.eventId || '') > (existing.eventId || ''))
        ) {
          newestOrders.set(order.orderKey, order);
        }
      }

      for (const nodePubkey of seenNodes) {
        this.statsRepo.recordNodeCheck(nodePubkey, true);
      }

      for (const order of newestOrders.values()) {
        if (this.shouldEmitOrder(order, true)) this.emit('order', order);
      }

      // Deliberately no absence-based deletion here. Selective relays may
      // legitimately omit an order; storage retention handles stale rows.
      log.debug(`Reconciliation complete (${respondedRelays.size} relays, ${newestOrders.size} orders)`);
    } catch (err) {
      log.error('Reconciliation error', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      try {
        this.runLocalCleanup();
      } catch (err) {
        log.warn('Local retention cleanup failed', { error: err instanceof Error ? err.message : String(err) });
      }
      this.reconciling = false;
    }
  }
}
