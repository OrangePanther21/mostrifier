export type OrderKind = 'buy' | 'sell';
export type OrderStatus = 'pending' | 'in-progress' | 'canceled' | 'success' | 'expired';

export interface MakerRating {
  totalReviews: number;
  totalRating: number;
  /** Unix timestamp (seconds) of user's first trade, truncated to UTC day */
  since?: number;
  /** Deprecated fallback from older daemons */
  days?: number;
}

export interface MostroOrder {
  /** Composite key `${nodePubkey}:${orderId}` */
  orderKey: string;
  orderId: string;
  /** Nostr event id, used to resolve equal-timestamp revisions deterministically. */
  eventId?: string;
  nodePubkey: string;
  nodeNpub: string;
  nodeName?: string;
  kind: OrderKind;
  status: OrderStatus;
  fiatCode: string;
  /** Fixed fiat amount when not a range order */
  fiatAmount: number | null;
  /** Range bounds when order is a range order */
  minAmount: number | null;
  maxAmount: number | null;
  isRange: boolean;
  /** Satoshis amount (0 or null means market price computed at take time) */
  satsAmount: number | null;
  /** Premium percentage (e.g., 2.5 or -1) */
  premium: number | null;
  paymentMethods: string[];
  rating: MakerRating | null;
  network: string;
  layer: string;
  makerName?: string;
  geohash?: string;
  bond?: number;
  cashuMintUrl?: string;
  source?: string;
  /** Unix timestamp in ms */
  publishedAt: number;
  /** Unix timestamp in ms when order expires */
  expiresAt: number | null;
  /** NIP-40 event expiration in ms */
  expiration: number | null;
  /** Nostr event created_at in seconds */
  eventCreatedAt: number;
}

export interface MostroNodeInfo {
  pubkey: string;
  npub: string;
  name?: string;
  about?: string;
  picture?: string;
  website?: string;
  version?: string;
  fee?: number;
  minOrderAmount?: number;
  maxOrderAmount?: number;
  fiatCurrencies?: string[];
  protocolVersion?: string;
  escrowMode?: string;
  maintenanceMode?: boolean;
  bondEnabled?: boolean;
  relays?: string[];
  healthStatus?: 'ok' | 'degraded' | 'unhealthy' | 'unknown';
  healthUpdatedAt?: number;
  lastSeenAt: number;
}

export interface ExchangeRatesPayload {
  nodePubkey: string;
  publishedAt: number;
  source: string;
  rates: Record<string, number>;
}

export interface RelayStatus {
  url: string;
  connected: boolean;
  lastConnectedAt: number | null;
  lastError: string | null;
  source: 'bootstrap' | 'nip65';
}

export interface OrderMonitor {
  start(): Promise<void>;
  stop(): Promise<void>;
  reconcileNow(): Promise<void>;
  getRelayStatuses(): RelayStatus[];
  getNextReconcileTime(): number | null;
  isReconciling(): boolean;
  on(event: 'order', listener: (order: MostroOrder) => void): this;
  on(event: 'orderMissing', listener: (orderKey: string, reason: string) => void): this;
  on(event: 'nodeDiscovered', listener: (node: MostroNodeInfo) => void): this;
  on(event: 'ratesUpdated', listener: (payload: ExchangeRatesPayload) => void): this;
  on(event: 'relayStatusChanged', listener: (statuses: RelayStatus[]) => void): this;
}
