import { AppDatabase } from './db.js';
import { MostroOrder, MostroNodeInfo, OrderStatus } from '../nostr/types.js';
import { ChannelType } from '../config/schema.js';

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
  event_created_at: number;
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

  upsertOrder(order: MostroOrder): { isNew: boolean; previousStatus: OrderStatus | null } {
    const existing = this.getOrder(order.orderKey);
    const now = Date.now();

    if (existing && existing.event_created_at > order.eventCreatedAt) {
      // Stale event from lagging relay — ignore
      return { isNew: false, previousStatus: existing.status };
    }

    this.database.db
      .prepare(
        `INSERT INTO tracked_orders (
          order_key, order_id, node_pubkey, kind, status, fiat_code,
          fiat_amount, min_amount, max_amount, sats_amount, premium,
          payment_methods, expires_at, event_created_at, first_seen_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(order_key) DO UPDATE SET
          status = excluded.status,
          fiat_amount = excluded.fiat_amount,
          min_amount = excluded.min_amount,
          max_amount = excluded.max_amount,
          sats_amount = excluded.sats_amount,
          premium = excluded.premium,
          payment_methods = excluded.payment_methods,
          expires_at = excluded.expires_at,
          event_created_at = excluded.event_created_at,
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
        order.eventCreatedAt,
        existing ? existing.first_seen_at : now,
        now
      );

    return {
      isNew: !existing,
      previousStatus: existing ? existing.status : null
    };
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
  }): void {
    this.database.db
      .prepare(
        `INSERT OR REPLACE INTO sent_messages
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

  getPendingDeletions(): SentMessageRow[] {
    return this.database.db
      .prepare('SELECT * FROM sent_messages WHERE delete_pending = 1 AND delete_attempts < 10')
      .all() as SentMessageRow[];
  }

  markMessageDeletePending(id: number): void {
    this.database.db
      .prepare('UPDATE sent_messages SET delete_pending = 1, delete_attempts = delete_attempts + 1 WHERE id = ?')
      .run(id);
  }

  removeSentMessage(id: number): void {
    this.database.db.prepare('DELETE FROM sent_messages WHERE id = ?').run(id);
  }

  clearAllOrders(): void {
    this.database.db.prepare('DELETE FROM sent_messages').run();
    this.database.db.prepare('DELETE FROM tracked_orders').run();
  }

  cleanupOldInactiveOrders(maxAgeMs = 48 * 60 * 60 * 1000): number {
    const cutoff = Date.now() - maxAgeMs;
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

  upsertNode(node: MostroNodeInfo): void {
    const existing = this.getNode(node.pubkey);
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
      fiatCurrencies: row.fiat_currencies ? (JSON.parse(String(row.fiat_currencies)) as string[]) : undefined,
      protocolVersion: row.protocol_version ? String(row.protocol_version) : undefined,
      escrowMode: row.escrow_mode ? String(row.escrow_mode) : undefined,
      maintenanceMode: Boolean(row.maintenance_mode),
      bondEnabled: Boolean(row.bond_enabled),
      relays: row.relays_json ? (JSON.parse(String(row.relays_json)) as string[]) : undefined,
      healthStatus: row.health_status ? (String(row.health_status) as MostroNodeInfo['healthStatus']) : undefined,
      healthUpdatedAt: typeof row.health_updated_at === 'number' ? row.health_updated_at : undefined,
      lastSeenAt: Number(row.last_seen_at)
    };
  }
}
