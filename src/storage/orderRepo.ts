import { AppDatabase } from './db.js';
import { MostroOrder, MostroNodeInfo, OrderStatus } from '../nostr/types.js';
import { ChannelType } from '../config/schema.js';

export const MAX_DELETE_ATTEMPTS = 10;
export const DEFAULT_MAX_TRACKED_ORDERS = 5000;
export const DEFAULT_MAX_NODES = 500;
export const STALE_PENDING_ORDER_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface UpsertOrderResult {
  isNew: boolean;
  previousStatus: OrderStatus | null;
  accepted: boolean;
}

export interface NodeCleanupOptions {
  maxAgeMs?: number;
  protectedPubkeys?: Iterable<string>;
  maxNodes?: number;
}

export type NodeEventSource = 'info' | 'profile' | 'health' | 'relays';

export interface NodeWriteOptions {
  protected?: boolean;
  protectedPubkeys?: Iterable<string>;
  maxNodes?: number;
}

export interface RetentionCleanupOptions {
  selectedNodes?: Iterable<string>;
  inactiveOrderMaxAgeMs?: number;
  nodeMaxAgeMs?: number;
  maxNodes?: number;
  maxTrackedOrders?: number;
}

export interface RetentionCleanupResult {
  failedDeletions: number;
  inactiveOrders: number;
  trackedOrders: number;
  nodes: number;
}

function getOrderEventId(order: MostroOrder): string {
  const eventId = (order as MostroOrder & { eventId?: string }).eventId;
  return typeof eventId === 'string' ? eventId : '';
}

function compareEventToRow(order: MostroOrder, row: TrackedOrderRow): number {
  if (order.eventCreatedAt !== row.event_created_at) {
    return order.eventCreatedAt > row.event_created_at ? 1 : -1;
  }
  const incomingId = getOrderEventId(order);
  const existingId = row.event_id || '';
  if (incomingId === existingId) return 0;
  return incomingId > existingId ? 1 : -1;
}

function normalizeNonNegativeInteger(value: number, fallback: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;
}

export interface TrackedOrderRow {
  order_key: string;
  order_id: string;
  node_pubkey: string;
  kind: 'buy' | 'sell';
  status: OrderStatus;
  fiat_code: string;
  fiat_amount: number | null;
  min_amount: number | null;
  max_amount: number | null;
  sats_amount: number | null;
  premium: number | null;
  payment_methods: string | null;
  expires_at: number | null;
  expiration: number | null;
  event_created_at: number;
  event_id: string;
  first_seen_at: number;
  updated_at: number;
}

export interface SentMessageRow {
  id: number;
  order_key: string;
  route_id: string;
  channel: ChannelType;
  target_key: string;
  message_ref: string;
  sent_at: number;
  delete_pending: number;
  delete_attempts: number;
}

export class OrderRepository {
  constructor(private readonly database: AppDatabase) {}

  getOrder(orderKey: string): TrackedOrderRow | undefined {
    return this.database.db
      .prepare('SELECT * FROM tracked_orders WHERE order_key = ?')
      .get(orderKey) as TrackedOrderRow | undefined;
  }

  getPendingOrders(): TrackedOrderRow[] {
    return this.database.db
      .prepare("SELECT * FROM tracked_orders WHERE status = 'pending' ORDER BY first_seen_at DESC")
      .all() as TrackedOrderRow[];
  }

  getActiveOrdersByNode(nodePubkey: string): TrackedOrderRow[] {
    return this.database.db
      .prepare("SELECT * FROM tracked_orders WHERE node_pubkey = ? AND status = 'pending'")
      .all(nodePubkey) as TrackedOrderRow[];
  }

  getStalePendingOrders(maxAgeMs = 24 * 60 * 60 * 1000, limit = 500): TrackedOrderRow[] {
    const age = normalizeNonNegativeInteger(maxAgeMs, 24 * 60 * 60 * 1000);
    const boundedLimit = Math.min(1000, Math.max(1, normalizeNonNegativeInteger(limit, 500)));
    const cutoff = Date.now() - age;
    return this.database.db
      .prepare(
        `SELECT * FROM tracked_orders
         WHERE status = 'pending' AND updated_at <= ?
           AND (expires_at IS NULL OR expires_at <= ?)
           AND (expiration IS NULL OR expiration <= ?)
         ORDER BY updated_at ASC, order_key ASC
         LIMIT ?`
      )
      .all(cutoff, Date.now(), Date.now(), boundedLimit) as TrackedOrderRow[];
  }

  upsertOrder(
    order: MostroOrder,
    protectedNodePubkeys: Iterable<string> = [],
    maxOrders = DEFAULT_MAX_TRACKED_ORDERS
  ): UpsertOrderResult {
    const protectedNodes = new Set(Array.from(protectedNodePubkeys, (pubkey) => pubkey.toLowerCase()));
    const cap = Math.max(1, normalizeNonNegativeInteger(maxOrders, DEFAULT_MAX_TRACKED_ORDERS));
    const upsert = this.database.db.transaction((): UpsertOrderResult => {
      const existing = this.getOrder(order.orderKey);
      const now = Date.now();

      // Newer created_at wins. Equal timestamps are resolved by event id so
      // relay iteration order can never change the stored order state.
      if (existing && compareEventToRow(order, existing) <= 0) {
        return { isNew: false, previousStatus: existing.status, accepted: false };
      }

      if (!existing) {
        const count = this.database.db
          .prepare('SELECT COUNT(*) AS count FROM tracked_orders')
          .get() as { count: number };
        if (count.count >= cap) {
          this.enforceTrackedOrderCap(cap - 1, protectedNodes, {
            allowStalePendingEviction: true,
            allowActiveUnprotectedPendingEviction: protectedNodes.has(order.nodePubkey.toLowerCase())
          });
          const afterCleanup = this.database.db
            .prepare('SELECT COUNT(*) AS count FROM tracked_orders')
            .get() as { count: number };
          if (afterCleanup.count >= cap) {
            return { isNew: false, previousStatus: null, accepted: false };
          }
        }
      }

      this.database.db
        .prepare(
          `INSERT INTO tracked_orders (
            order_key, order_id, node_pubkey, kind, status, fiat_code,
            fiat_amount, min_amount, max_amount, sats_amount, premium,
            payment_methods, expires_at, expiration, event_created_at, event_id, first_seen_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(order_key) DO UPDATE SET
            status = excluded.status,
            fiat_amount = excluded.fiat_amount,
            min_amount = excluded.min_amount,
            max_amount = excluded.max_amount,
            sats_amount = excluded.sats_amount,
            premium = excluded.premium,
            payment_methods = excluded.payment_methods,
            expires_at = excluded.expires_at,
            expiration = excluded.expiration,
            event_created_at = excluded.event_created_at,
            event_id = excluded.event_id,
            updated_at = excluded.updated_at`
        )
        .run(
          order.orderKey,
          order.orderId,
          order.nodePubkey,
          order.kind,
          order.status,
          order.fiatCode,
          order.fiatAmount,
          order.minAmount,
          order.maxAmount,
          order.satsAmount,
          order.premium,
          JSON.stringify(order.paymentMethods),
          order.expiresAt,
          order.expiration,
          order.eventCreatedAt,
          getOrderEventId(order),
          existing ? existing.first_seen_at : now,
          now
        );

      return {
        isNew: !existing,
        previousStatus: existing ? existing.status : null,
        accepted: true
      };
    });

    return upsert();
  }

  markOrderStatus(orderKey: string, status: OrderStatus): void {
    this.database.db
      .prepare('UPDATE tracked_orders SET status = ?, updated_at = ? WHERE order_key = ?')
      .run(status, Date.now(), orderKey);
  }

  recordSentMessage(params: {
    orderKey: string;
    routeId: string;
    channel: ChannelType;
    targetKey: string;
    messageRef: string;
  }): boolean {
    const result = this.database.db
      .prepare(
        `INSERT OR IGNORE INTO sent_messages
          (order_key, route_id, channel, target_key, message_ref, sent_at, delete_pending, delete_attempts)
         VALUES (?, ?, ?, ?, ?, ?, 0, 0)`
      )
      .run(
        params.orderKey,
        params.routeId,
        params.channel,
        params.targetKey,
        params.messageRef,
        Date.now()
      );
    return result.changes === 1;
  }

  hasSentMessage(orderKey: string, routeId: string): boolean {
    const row = this.database.db
      .prepare('SELECT 1 FROM sent_messages WHERE order_key = ? AND route_id = ?')
      .get(orderKey, routeId);
    return Boolean(row);
  }

  getSentMessagesForOrder(orderKey: string): SentMessageRow[] {
    return this.database.db
      .prepare('SELECT * FROM sent_messages WHERE order_key = ?')
      .all(orderKey) as SentMessageRow[];
  }

  getPendingDeletions(limit = 500): SentMessageRow[] {
    const boundedLimit = Math.min(1000, Math.max(1, normalizeNonNegativeInteger(limit, 500)));
    return this.database.db
      .prepare(
        `SELECT * FROM sent_messages
         WHERE delete_pending = 1 AND delete_attempts < ${MAX_DELETE_ATTEMPTS}
         ORDER BY sent_at ASC, id ASC
         LIMIT ?`
      )
      .all(boundedLimit) as SentMessageRow[];
  }

  markMessageDeletePending(id: number): void {
    this.database.db
      .prepare(
        `UPDATE sent_messages
         SET delete_pending = 1, delete_attempts = delete_attempts + 1
         WHERE id = ? AND delete_attempts < ${MAX_DELETE_ATTEMPTS}`
      )
      .run(id);
  }

  getExhaustedDeletionCount(maxAttempts = MAX_DELETE_ATTEMPTS): number {
    const attempts = Math.max(1, normalizeNonNegativeInteger(maxAttempts, MAX_DELETE_ATTEMPTS));
    const result = this.database.db
      .prepare('SELECT COUNT(*) AS count FROM sent_messages WHERE delete_pending = 1 AND delete_attempts >= ?')
      .get(attempts) as { count: number };
    return result.count;
  }

  resetExhaustedDeletionRetries(): number {
    const result = this.database.db
      .prepare(
        `UPDATE sent_messages SET delete_attempts = 0
         WHERE delete_pending = 1 AND delete_attempts >= ${MAX_DELETE_ATTEMPTS}`
      )
      .run();
    return result.changes;
  }

  removeSentMessage(id: number): void {
    this.database.db.prepare('DELETE FROM sent_messages WHERE id = ?').run(id);
  }

  clearAllOrders(): void {
    this.database.db.prepare('DELETE FROM sent_messages').run();
    this.database.db.prepare('DELETE FROM tracked_orders').run();
  }

  cleanupOldInactiveOrders(maxAgeMs = 48 * 60 * 60 * 1000): number {
    const age = normalizeNonNegativeInteger(maxAgeMs, 48 * 60 * 60 * 1000);
    const cutoff = Date.now() - age;
    const res = this.database.db
      .prepare(
        `DELETE FROM tracked_orders
         WHERE status != 'pending'
           AND updated_at < ?
           AND order_key NOT IN (SELECT order_key FROM sent_messages)`
      )
      .run(cutoff);
    return res.changes;
  }

  enforceTrackedOrderCap(
    maxOrders = DEFAULT_MAX_TRACKED_ORDERS,
    protectedNodePubkeys: Iterable<string> = [],
    options: {
      allowStalePendingEviction?: boolean;
      allowActiveUnprotectedPendingEviction?: boolean;
      stalePendingMaxAgeMs?: number;
    } = {}
  ): number {
    const cap = normalizeNonNegativeInteger(maxOrders, DEFAULT_MAX_TRACKED_ORDERS);
    const protectedNodes = new Set(Array.from(protectedNodePubkeys, (pubkey) => pubkey.toLowerCase()));
    const staleAgeMs = normalizeNonNegativeInteger(
      options.stalePendingMaxAgeMs ?? STALE_PENDING_ORDER_MAX_AGE_MS,
      STALE_PENDING_ORDER_MAX_AGE_MS
    );

    const enforce = this.database.db.transaction(() => {
      const now = Date.now();
      const staleCutoff = now - staleAgeMs;
      const rows = this.database.db
        .prepare(
          `SELECT o.order_key, o.node_pubkey, o.status, o.updated_at, o.expires_at, o.expiration,
                  EXISTS(SELECT 1 FROM sent_messages s WHERE s.order_key = o.order_key) AS has_messages
           FROM tracked_orders o`
        )
        .all() as Array<{
        order_key: string;
        node_pubkey: string;
        status: OrderStatus;
        updated_at: number;
        expires_at: number | null;
        expiration: number | null;
        has_messages: number;
      }>;

      let excess = rows.length - cap;
      if (excess <= 0) return 0;

      const isStalePending = (row: (typeof rows)[number]): boolean =>
        row.status === 'pending' &&
        row.updated_at <= staleCutoff &&
        (row.expires_at === null || row.expires_at <= now) &&
        (row.expiration === null || row.expiration <= now);

      // Never evict rows that still have sent_messages receipts.
      // Evict inactive rows first (unprotected before protected), then stale
      // non-expiring pending rows (when enabled), and finally unprotected
      // pending rows only when a protected node needs capacity.
      const candidates = rows
        .filter((row) => {
          if (row.has_messages) return false;
          if (row.status !== 'pending') return true;
          if (options.allowStalePendingEviction && isStalePending(row)) return true;
          if (
            options.allowActiveUnprotectedPendingEviction &&
            !protectedNodes.has(row.node_pubkey.toLowerCase())
          ) {
            return true;
          }
          return false;
        })
        .sort((a, b) => {
          const rank = (row: (typeof rows)[number]) => {
            const isProtected = protectedNodes.has(row.node_pubkey.toLowerCase()) ? 1 : 0;
            if (row.status !== 'pending') return isProtected;
            if (isStalePending(row)) return 2 + isProtected;
            return 4 + isProtected;
          };
          return rank(a) - rank(b) || a.updated_at - b.updated_at || a.order_key.localeCompare(b.order_key);
        });

      const remove = this.database.db.prepare('DELETE FROM tracked_orders WHERE order_key = ?');
      let deleted = 0;
      for (const row of candidates) {
        if (excess <= 0) break;
        deleted += remove.run(row.order_key).changes;
        excess--;
      }
      return deleted;
    });

    return enforce();
  }

  cleanupOldNodes(options?: NodeCleanupOptions): number;
  cleanupOldNodes(maxAgeMs?: number, protectedPubkeys?: Iterable<string>, maxNodes?: number): number;
  cleanupOldNodes(
    optionsOrMaxAge: NodeCleanupOptions | number = {},
    protectedPubkeys: Iterable<string> = [],
    maxNodes = DEFAULT_MAX_NODES
  ): number {
    const options: NodeCleanupOptions =
      typeof optionsOrMaxAge === 'number'
        ? { maxAgeMs: optionsOrMaxAge, protectedPubkeys, maxNodes }
        : optionsOrMaxAge;
    const age = normalizeNonNegativeInteger(options.maxAgeMs ?? 30 * 24 * 60 * 60 * 1000, 30 * 24 * 60 * 60 * 1000);
    const cap = normalizeNonNegativeInteger(options.maxNodes ?? DEFAULT_MAX_NODES, DEFAULT_MAX_NODES);
    const protectedNodes = new Set(
      Array.from(options.protectedPubkeys ?? [], (pubkey) => pubkey.toLowerCase())
    );

    const cleanup = this.database.db.transaction(() => {
      const selectNodes = () =>
        this.database.db
          .prepare(
            `SELECT n.pubkey, n.last_seen_at,
                    EXISTS(
                      SELECT 1 FROM tracked_orders o
                      WHERE o.node_pubkey = n.pubkey AND o.status = 'pending'
                    ) AS has_pending
             FROM mostro_nodes n`
          )
          .all() as Array<{ pubkey: string; last_seen_at: number; has_pending: number }>;
      const remove = this.database.db.prepare('DELETE FROM mostro_nodes WHERE pubkey = ?');
      const cutoff = Date.now() - age;
      let deleted = 0;

      for (const node of selectNodes()) {
        if (
          node.last_seen_at < cutoff &&
          !node.has_pending &&
          !protectedNodes.has(node.pubkey.toLowerCase())
        ) {
          deleted += remove.run(node.pubkey).changes;
        }
      }

      const remaining = selectNodes();
      let excess = remaining.length - cap;
      if (excess <= 0) return deleted;

      const candidates = remaining
        .filter((node) => !node.has_pending && !protectedNodes.has(node.pubkey.toLowerCase()))
        .sort(
          (a, b) =>
            a.has_pending - b.has_pending ||
            a.last_seen_at - b.last_seen_at ||
            a.pubkey.localeCompare(b.pubkey)
        );
      for (const node of candidates) {
        if (excess <= 0) break;
        deleted += remove.run(node.pubkey).changes;
        excess--;
      }
      return deleted;
    });

    return cleanup();
  }

  cleanupStalePendingOrders(maxAgeMs = STALE_PENDING_ORDER_MAX_AGE_MS, limit = 500): number {
    const stale = this.getStalePendingOrders(maxAgeMs, limit);
    if (stale.length === 0) return 0;
    const remove = this.database.db.prepare(
      `DELETE FROM tracked_orders
       WHERE order_key = ?
         AND status = 'pending'
         AND order_key NOT IN (SELECT order_key FROM sent_messages)`
    );
    return this.database.db.transaction(() => {
      let deleted = 0;
      for (const row of stale) {
        deleted += remove.run(row.order_key).changes;
      }
      return deleted;
    })();
  }

  runRetentionCleanup(options: RetentionCleanupOptions = {}): RetentionCleanupResult {
    const selectedNodes = Array.from(options.selectedNodes ?? []);
    const failedDeletions = this.getExhaustedDeletionCount();
    const inactiveOrders = this.cleanupOldInactiveOrders(
      options.inactiveOrderMaxAgeMs ?? 48 * 60 * 60 * 1000
    );
    const stalePending = this.cleanupStalePendingOrders();
    const trackedOrders =
      stalePending +
      this.enforceTrackedOrderCap(
        options.maxTrackedOrders ?? DEFAULT_MAX_TRACKED_ORDERS,
        selectedNodes,
        { allowStalePendingEviction: true }
      );
    const nodes = this.cleanupOldNodes({
      maxAgeMs: options.nodeMaxAgeMs ?? 30 * 24 * 60 * 60 * 1000,
      protectedPubkeys: selectedNodes,
      maxNodes: options.maxNodes ?? DEFAULT_MAX_NODES
    });
    return { failedDeletions, inactiveOrders, trackedOrders, nodes };
  }

  upsertNode(node: MostroNodeInfo, options: NodeWriteOptions = {}): boolean {
    const existing = this.getNode(node.pubkey);
    const cap = Math.max(1, normalizeNonNegativeInteger(options.maxNodes ?? DEFAULT_MAX_NODES, DEFAULT_MAX_NODES));
    if (!existing) {
      const count = this.database.db.prepare('SELECT COUNT(*) AS count FROM mostro_nodes').get() as { count: number };
      if (count.count >= cap) {
        if (!options.protected) return false;
        this.cleanupOldNodes({
          maxNodes: cap - 1,
          protectedPubkeys: options.protectedPubkeys
        });
        const afterCleanup = this.database.db
          .prepare('SELECT COUNT(*) AS count FROM mostro_nodes')
          .get() as { count: number };
        if (afterCleanup.count >= cap) return false;
      }
    }

    this.database.db
      .prepare(
        `INSERT INTO mostro_nodes (
          pubkey, npub, name, about, picture, website, version, fee,
          min_order_amount, max_order_amount, fiat_currencies, protocol_version,
          escrow_mode, maintenance_mode, bond_enabled, relays_json,
          health_status, health_updated_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(pubkey) DO UPDATE SET
          name = COALESCE(excluded.name, mostro_nodes.name),
          about = COALESCE(excluded.about, mostro_nodes.about),
          picture = COALESCE(excluded.picture, mostro_nodes.picture),
          website = COALESCE(excluded.website, mostro_nodes.website),
          version = COALESCE(excluded.version, mostro_nodes.version),
          fee = COALESCE(excluded.fee, mostro_nodes.fee),
          min_order_amount = COALESCE(excluded.min_order_amount, mostro_nodes.min_order_amount),
          max_order_amount = COALESCE(excluded.max_order_amount, mostro_nodes.max_order_amount),
          fiat_currencies = COALESCE(excluded.fiat_currencies, mostro_nodes.fiat_currencies),
          protocol_version = COALESCE(excluded.protocol_version, mostro_nodes.protocol_version),
          escrow_mode = COALESCE(excluded.escrow_mode, mostro_nodes.escrow_mode),
          maintenance_mode = COALESCE(excluded.maintenance_mode, mostro_nodes.maintenance_mode),
          bond_enabled = COALESCE(excluded.bond_enabled, mostro_nodes.bond_enabled),
          relays_json = COALESCE(excluded.relays_json, mostro_nodes.relays_json),
          health_status = COALESCE(excluded.health_status, mostro_nodes.health_status),
          health_updated_at = COALESCE(excluded.health_updated_at, mostro_nodes.health_updated_at),
          last_seen_at = MAX(mostro_nodes.last_seen_at, excluded.last_seen_at)`
      )
      .run(
        node.pubkey,
        node.npub,
        node.name ?? existing?.name ?? null,
        node.about ?? existing?.about ?? null,
        node.picture ?? existing?.picture ?? null,
        node.website ?? existing?.website ?? null,
        node.version ?? existing?.version ?? null,
        node.fee ?? existing?.fee ?? null,
        node.minOrderAmount ?? existing?.minOrderAmount ?? null,
        node.maxOrderAmount ?? existing?.maxOrderAmount ?? null,
        node.fiatCurrencies ? JSON.stringify(node.fiatCurrencies) : existing?.fiatCurrencies ? JSON.stringify(existing.fiatCurrencies) : null,
        node.protocolVersion ?? existing?.protocolVersion ?? null,
        node.escrowMode ?? existing?.escrowMode ?? null,
        node.maintenanceMode !== undefined ? (node.maintenanceMode ? 1 : 0) : existing?.maintenanceMode ? 1 : 0,
        node.bondEnabled !== undefined ? (node.bondEnabled ? 1 : 0) : existing?.bondEnabled ? 1 : 0,
        node.relays ? JSON.stringify(node.relays) : existing?.relays ? JSON.stringify(existing.relays) : null,
        node.healthStatus ?? existing?.healthStatus ?? null,
        node.healthUpdatedAt ?? existing?.healthUpdatedAt ?? null,
        node.lastSeenAt
      );
    return true;
  }

  upsertNodeEvent(
    node: MostroNodeInfo,
    source: NodeEventSource,
    eventAt: number,
    eventId: string,
    options: NodeWriteOptions = {}
  ): boolean {
    if (!Number.isSafeInteger(eventAt) || eventAt < 0 || !/^[0-9a-f]{64}$/i.test(eventId)) return false;
    const atColumn = `${source}_event_at`;
    const idColumn = `${source}_event_id`;
    return this.database.db.transaction(() => {
      const existing = this.database.db
        .prepare(`SELECT ${atColumn} AS event_at, ${idColumn} AS event_id FROM mostro_nodes WHERE pubkey = ?`)
        .get(node.pubkey) as { event_at: number; event_id: string } | undefined;
      if (existing) {
        if (eventAt < existing.event_at) return false;
        if (eventAt === existing.event_at && eventId.toLowerCase() <= existing.event_id.toLowerCase()) return false;
      }

      if (!this.upsertNode(node, options)) return false;
      this.database.db
        .prepare(`UPDATE mostro_nodes SET ${atColumn} = ?, ${idColumn} = ? WHERE pubkey = ?`)
        .run(eventAt, eventId.toLowerCase(), node.pubkey);
      return true;
    })();
  }

  getNode(pubkey: string): MostroNodeInfo | undefined {
    const row = this.database.db
      .prepare('SELECT * FROM mostro_nodes WHERE pubkey = ?')
      .get(pubkey) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return this.rowToNode(row);
  }

  listNodes(): MostroNodeInfo[] {
    const rows = this.database.db
      .prepare('SELECT * FROM mostro_nodes ORDER BY last_seen_at DESC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.rowToNode(r));
  }

  private rowToNode(row: Record<string, unknown>): MostroNodeInfo {
    return {
      pubkey: String(row.pubkey),
      npub: String(row.npub),
      name: row.name ? String(row.name) : undefined,
      about: row.about ? String(row.about) : undefined,
      picture: row.picture ? String(row.picture) : undefined,
      website: row.website ? String(row.website) : undefined,
      version: row.version ? String(row.version) : undefined,
      fee: typeof row.fee === 'number' ? row.fee : undefined,
      minOrderAmount: typeof row.min_order_amount === 'number' ? row.min_order_amount : undefined,
      maxOrderAmount: typeof row.max_order_amount === 'number' ? row.max_order_amount : undefined,
      fiatCurrencies: parseOptionalStringArray(row.fiat_currencies),
      protocolVersion: row.protocol_version ? String(row.protocol_version) : undefined,
      escrowMode: row.escrow_mode ? String(row.escrow_mode) : undefined,
      maintenanceMode: Boolean(row.maintenance_mode),
      bondEnabled: Boolean(row.bond_enabled),
      relays: parseOptionalStringArray(row.relays_json),
      healthStatus: row.health_status ? (String(row.health_status) as MostroNodeInfo['healthStatus']) : undefined,
      healthUpdatedAt: typeof row.health_updated_at === 'number' ? row.health_updated_at : undefined,
      lastSeenAt: Number(row.last_seen_at)
    };
  }
}

function parseOptionalStringArray(raw: unknown): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : undefined;
  } catch {
    return undefined;
  }
}
