import { EventEmitter } from 'events';
import dns from 'node:dns';
import type http from 'node:http';
import type { LookupFunction } from 'node:net';
import WebSocket from 'ws';
import { matchFilters, type Event as NostrEvent, type Filter } from 'nostr-tools';
import { isGlobalIpAddress, isValidNostrEvent } from './parser.js';
import { RelayStatus } from './types.js';
import { logger } from '../utils/logger.js';
import { isOnionHostname, TorProxyManager } from '../utils/tor.js';

const log = logger.child('nostr-pool');

export const RELAY_POOL_LIMITS = {
  maxPayload: 256 * 1024,
  maxQueryEvents: 500,
  maxQueryBytes: 2 * 1024 * 1024,
  rateWindowMs: 10_000,
  maxMessagesPerWindow: 1000,
  maxBytesPerWindow: 4 * 1024 * 1024
} as const;

interface RelayConnection {
  url: string;
  source: 'bootstrap' | 'nip65';
  ws: WebSocket | null;
  connected: boolean;
  lastConnectedAt: number | null;
  lastError: string | null;
  reconnectTimer: NodeJS.Timeout | null;
  stableTimer: NodeJS.Timeout | null;
  backoffMs: number;
  destroyed: boolean;
  allowLocal: boolean;
  rateWindowStartedAt: number;
  rateMessageCount: number;
  rateByteCount: number;
}

interface ActiveSubscription {
  id: string;
  filters: Filter[];
  onEvent: (event: NostrEvent, relayUrl: string) => void;
}

interface PendingQuery {
  filters: Filter[];
  events: NostrEvent[];
  eventBytes: number;
  maxEvents: number;
  maxBytes: number;
  targetRelays: Set<string>;
  resolve: (result: { events: NostrEvent[]; respondedRelays: Set<string> }) => void;
  respondedRelays: Set<string>;
  pendingRelays: Set<string>;
  timer: NodeJS.Timeout | null;
  settled: boolean;
}

function boundedLimit(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(1, Math.floor(value)));
}

export function createValidatingLookup(allowLocal: boolean): LookupFunction {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true, verbatim: true }, (err, addresses) => {
      if (err) {
        callback(err, [], 0);
        return;
      }
      if (
        addresses.length === 0 ||
        (!allowLocal && addresses.some(({ address }) => !isGlobalIpAddress(address)))
      ) {
        const error = new Error('Relay DNS resolution returned a non-public address') as NodeJS.ErrnoException;
        error.code = 'EADDRNOTAVAIL';
        callback(error, [], 0);
        return;
      }
      if (options.all) {
        callback(null, addresses);
        return;
      }
      const selected = addresses.find(({ family }) => !options.family || family === options.family) || addresses[0];
      callback(null, selected.address, selected.family);
    });
  };
}

/**
 * Lightweight, resilient Nostr WebSocket relay pool using `ws`.
 * Supports persistent live subscriptions and one-shot queries with EOSE tracking.
 */
export class NostrRelayPool extends EventEmitter {
  private relays = new Map<string, RelayConnection>();
  private subscriptions = new Map<string, ActiveSubscription>();
  private pendingQueries = new Map<string, PendingQuery>();
  private subCounter = 0;
  private torProxy?: TorProxyManager;

  constructor(torProxy?: TorProxyManager) {
    super();
    this.torProxy = torProxy;
  }

  setTorProxy(torProxy?: TorProxyManager): void {
    this.torProxy = torProxy;
  }

  /** Forces all active relays to reconnect (e.g. when Tor proxy settings change). */
  reconnectAll(): void {
    const entries = Array.from(this.relays.values()).map((c) => ({
      url: c.url,
      source: c.source,
      allowLocal: c.allowLocal
    }));
    for (const entry of entries) {
      this.removeRelay(entry.url);
      this.addRelay(entry.url, entry.source, entry.allowLocal);
    }
  }

  /** Removes every relay whose hostname is a Tor `.onion` address. */
  removeOnionRelays(): void {
    for (const url of Array.from(this.relays.keys())) {
      try {
        if (isOnionHostname(new URL(url).hostname)) this.removeRelay(url);
      } catch {
        this.removeRelay(url);
      }
    }
  }

  setRelays(
    urls: string[],
    source: 'bootstrap' | 'nip65' = 'bootstrap',
    allowLocal = false
  ): void {
    const desired = new Set(urls);

    // Remove relays of the same source no longer desired
    for (const [url, conn] of this.relays.entries()) {
      if (conn.source === source && !desired.has(url)) {
        this.removeRelay(url);
      }
    }

    for (const url of desired) {
      const existing = this.relays.get(url);
      // A node's NIP-65 list must never downgrade or take over a relay the operator
      // configured explicitly as a bootstrap relay.
      if (existing && source === 'nip65' && existing.source === 'bootstrap') continue;
      if (existing && existing.allowLocal !== allowLocal) {
        this.removeRelay(url);
        this.addRelay(url, source, allowLocal);
      } else if (!existing) {
        this.addRelay(url, source, allowLocal);
      } else if (source === 'bootstrap') {
        existing.source = 'bootstrap';
      }
    }
    this.emitStatus();
  }

  addRelay(url: string, source: 'bootstrap' | 'nip65' = 'bootstrap', allowLocal = false): void {
    if (this.relays.has(url)) return;
    const conn: RelayConnection = {
      url,
      source,
      ws: null,
      connected: false,
      lastConnectedAt: null,
      lastError: null,
      reconnectTimer: null,
      stableTimer: null,
      backoffMs: 2000,
      destroyed: false,
      allowLocal,
      rateWindowStartedAt: -1,
      rateMessageCount: 0,
      rateByteCount: 0
    };
    this.relays.set(url, conn);
    this.connectRelay(conn);
  }

  removeRelay(url: string): void {
    const conn = this.relays.get(url);
    if (!conn) return;
    conn.destroyed = true;
    conn.connected = false;
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    if (conn.stableTimer) {
      clearTimeout(conn.stableTimer);
      conn.stableTimer = null;
    }
    // A fake or already-closed socket is not required to emit close. Settle
    // queries explicitly so removal cannot leave a promise pending forever.
    this.settleRelayQueries(url);
    if (conn.ws) {
      try {
        conn.ws.close();
      } catch {
        // ignore
      }
      conn.ws = null;
    }
    this.relays.delete(url);
    this.emitStatus();
  }

  getStatuses(): RelayStatus[] {
    return Array.from(this.relays.values()).map((relay) => ({
      url: relay.url,
      connected: relay.connected,
      lastConnectedAt: relay.lastConnectedAt,
      lastError: relay.lastError,
      source: relay.source
    }));
  }

  private emitStatus(): void {
    this.emit('status', this.getStatuses());
  }

  private connectRelay(conn: RelayConnection): void {
    if (conn.destroyed) return;
    try {
      const useTor = Boolean(this.torProxy?.isActiveFor('nostr'));
      // Fail closed: an .onion name must never reach the clearnet DNS resolver.
      if (!useTor && isOnionHostname(new URL(conn.url).hostname)) {
        throw new Error('.onion relays require the outbound Tor proxy for Nostr to be enabled');
      }
      const agent: http.Agent | undefined = useTor ? this.torProxy!.getAgentFor('nostr') : undefined;
      const ws = new WebSocket(conn.url, {
        handshakeTimeout: useTor ? 25000 : 10000,
        maxPayload: RELAY_POOL_LIMITS.maxPayload,
        perMessageDeflate: false,
        followRedirects: false,
        // When routing through Tor SOCKS5H, let the proxy perform remote DNS resolution
        // (supports .onion relays and prevents clearnet DNS leaks).
        ...(agent ? { agent } : { lookup: createValidatingLookup(conn.allowLocal) })
      });
      conn.ws = ws;

      ws.on('open', () => {
        if (conn.destroyed || conn.ws !== ws) {
          try {
            ws.close();
          } catch {
            // ignore stale socket close errors
          }
          return;
        }
        conn.connected = true;
        conn.lastConnectedAt = Date.now();
        conn.lastError = null;
        if (conn.stableTimer) clearTimeout(conn.stableTimer);
        conn.stableTimer = setTimeout(() => {
          conn.stableTimer = null;
          if (!conn.destroyed && conn.connected) conn.backoffMs = 2000;
        }, 60000);
        log.info(`Connected to relay ${conn.url}`);
        this.emitStatus();

        // Re-send all active persistent subscriptions
        for (const sub of this.subscriptions.values()) {
          this.sendReq(ws, sub.id, sub.filters);
        }
      });

      ws.on('message', (raw) => {
        try {
          if (conn.ws === ws) this.handleMessage(conn.url, raw.toString('utf8'));
        } catch {
          // RawData implementations and malformed UTF-8 must not escape the
          // socket callback and terminate the process.
        }
      });

      ws.on('unexpected-response', (_req, res) => {
        if (this.relays.get(conn.url) !== conn || conn.ws !== ws) return;
        conn.lastError = `Relay returned HTTP ${res.statusCode ?? 'error'}`;
        log.debug(`Relay unexpected HTTP response (${conn.url}): ${res.statusCode}`);
        try {
          res.resume();
          ws.terminate();
        } catch {
          // ignore
        }
      });

      ws.on('error', (err) => {
        if (this.relays.get(conn.url) !== conn || conn.ws !== ws) return;
        const message = err instanceof Error ? err.message : String(err);
        conn.lastError = message;
        log.debug(`Relay error (${conn.url}): ${message}`);
      });

      ws.on('close', () => {
        const wasConnected = conn.connected;
        // A removed/replaced connection must not settle queries belonging to
        // a new connection that happens to use the same URL.
        const isCurrent =
          this.relays.get(conn.url) === conn && (conn.ws === ws || conn.ws === null);
        if (conn.stableTimer) {
          clearTimeout(conn.stableTimer);
          conn.stableTimer = null;
        }
        if (isCurrent) {
          conn.connected = false;
          conn.ws = null;
          this.settleRelayQueries(conn.url);
        }
        if (wasConnected && isCurrent) {
          log.warn(`Disconnected from relay ${conn.url}`);
        }
        this.emitStatus();

        if (!conn.destroyed && isCurrent && !conn.reconnectTimer) {
          const delay = conn.backoffMs;
          conn.backoffMs = Math.min(conn.backoffMs * 2, 60000);
          conn.reconnectTimer = setTimeout(() => {
            conn.reconnectTimer = null;
            this.connectRelay(conn);
          }, delay);
        }
      });
    } catch (err) {
      if (this.relays.get(conn.url) !== conn || conn.destroyed) return;
      conn.lastError = err instanceof Error ? err.message : String(err);
      conn.connected = false;
      conn.ws = null;
      this.settleRelayQueries(conn.url);
      this.emitStatus();
      if (!conn.destroyed && !conn.reconnectTimer) {
        const delay = conn.backoffMs;
        conn.backoffMs = Math.min(conn.backoffMs * 2, 60000);
        conn.reconnectTimer = setTimeout(() => {
          conn.reconnectTimer = null;
          this.connectRelay(conn);
        }, delay);
      }
    }
  }

  private sendReq(ws: WebSocket, subId: string, filters: Filter[]): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(['REQ', subId, ...filters]));
    } catch {
      // ignore send errors on closing socket
    }
  }

  private sendClose(ws: WebSocket, subId: string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(['CLOSE', subId]));
    } catch {
      // ignore
    }
  }

  private consumeRateLimit(conn: RelayConnection, bytes: number): boolean {
    const now = Date.now();
    if (
      !Number.isFinite(conn.rateWindowStartedAt) ||
      !Number.isFinite(conn.rateMessageCount) ||
      !Number.isFinite(conn.rateByteCount) ||
      conn.rateWindowStartedAt < 0 ||
      now - conn.rateWindowStartedAt >= RELAY_POOL_LIMITS.rateWindowMs ||
      now < conn.rateWindowStartedAt
    ) {
      conn.rateWindowStartedAt = now;
      conn.rateMessageCount = 0;
      conn.rateByteCount = 0;
    }
    if (
      conn.rateMessageCount >= RELAY_POOL_LIMITS.maxMessagesPerWindow ||
      conn.rateByteCount + bytes > RELAY_POOL_LIMITS.maxBytesPerWindow
    ) {
      conn.lastError = 'Relay message rate limit exceeded';
      try {
        conn.ws?.close();
      } catch {
        // ignore
      }
      return false;
    }
    conn.rateMessageCount += 1;
    conn.rateByteCount += bytes;
    return true;
  }

  private settleQuery(subId: string, supplied?: PendingQuery): void {
    const query = supplied ?? this.pendingQueries.get(subId);
    if (!query || query.settled) return;
    // Mark and remove before resolving. Resolve callbacks can synchronously
    // start another query or cause another socket callback.
    query.settled = true;
    this.pendingQueries.delete(subId);
    if (query.timer) {
      clearTimeout(query.timer);
      query.timer = null;
    }
    for (const url of query.pendingRelays) {
      const conn = this.relays.get(url);
      if (conn?.ws) this.sendClose(conn.ws, subId);
    }
    query.pendingRelays.clear();
    query.resolve({ events: query.events, respondedRelays: query.respondedRelays });
  }

  private finishQueryRelay(subId: string, query: PendingQuery, relayUrl: string, responded: boolean): void {
    if (
      query.settled ||
      !query.targetRelays.has(relayUrl) ||
      !query.pendingRelays.has(relayUrl)
    ) {
      return;
    }
    if (responded) query.respondedRelays.add(relayUrl);
    query.pendingRelays.delete(relayUrl);
    const conn = this.relays.get(relayUrl);
    if (conn?.ws) this.sendClose(conn.ws, subId);
    if (query.pendingRelays.size === 0) this.settleQuery(subId, query);
  }

  private settleRelayQueries(relayUrl: string): void {
    for (const [subId, query] of Array.from(this.pendingQueries.entries())) {
      this.finishQueryRelay(subId, query, relayUrl, false);
    }
  }

  private handleMessage(relayUrl: string, raw: string): void {
    try {
      if (typeof raw !== 'string' || raw.length === 0) return;
      const byteLength = Buffer.byteLength(raw, 'utf8');
      const conn = this.relays.get(relayUrl);
      if (conn?.destroyed) return;
      if (conn && !this.consumeRateLimit(conn, byteLength)) return;
      if (byteLength > RELAY_POOL_LIMITS.maxPayload) return;

      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed) || parsed.length < 2 || typeof parsed[0] !== 'string') return;
      const type = parsed[0];
      if (typeof parsed[1] !== 'string' || parsed[1].length === 0 || parsed[1].length > 128) return;
      const subId = parsed[1];

      if (type === 'EVENT' && parsed.length >= 3) {
        const candidate: unknown = parsed[2];
        if (!isValidNostrEvent(candidate)) return;
        const event = candidate;
        const sub = this.subscriptions.get(subId);
        if (sub) {
          let matches = false;
          try {
            matches = matchFilters(sub.filters, event);
          } catch {
            return;
          }
          if (!matches) return;
          try {
            sub.onEvent(event, relayUrl);
          } catch (err) {
            log.warn('Subscription event handler threw error', {
              error: err instanceof Error ? err.message : String(err)
            });
          }
          return;
        }

        const query = this.pendingQueries.get(subId);
        if (!query || query.settled) return;
        // A relay can only contribute to a query for which it was an original
        // target, and only before its EOSE/disconnect.
        if (!query.targetRelays.has(relayUrl) || !query.pendingRelays.has(relayUrl)) return;
        let matches = false;
        try {
          matches = matchFilters(query.filters, event);
        } catch {
          return;
        }
        if (!matches) return;

        let eventBytes: number;
        try {
          eventBytes = Buffer.byteLength(JSON.stringify(event), 'utf8');
        } catch {
          return;
        }
        if (
          query.events.length >= query.maxEvents ||
          query.eventBytes + eventBytes > query.maxBytes
        ) {
          // Keep the normal EOSE/timeout lifecycle, but never grow the result
          // beyond either cap. Per-relay rate limits bound excess traffic.
          return;
        }
        query.events.push(event);
        query.eventBytes += eventBytes;
        return;
      }

      if (type === 'EOSE') {
        const query = this.pendingQueries.get(subId);
        if (query) this.finishQueryRelay(subId, query, relayUrl, true);
        return;
      }

      if (type === 'CLOSED') {
        const query = this.pendingQueries.get(subId);
        if (query) this.finishQueryRelay(subId, query, relayUrl, false);
      }
    } catch {
      // Invalid JSON, hostile object shapes, and callback edge cases are all
      // isolated to this message.
    }
  }

  subscribe(filters: Filter[], onEvent: (event: NostrEvent, relayUrl: string) => void): string {
    const id = `sub-${++this.subCounter}`;
    const sub: ActiveSubscription = { id, filters, onEvent };
    this.subscriptions.set(id, sub);

    for (const conn of this.relays.values()) {
      if (conn.connected && conn.ws) {
        this.sendReq(conn.ws, id, filters);
      }
    }
    return id;
  }

  unsubscribe(subId: string): void {
    if (!this.subscriptions.has(subId)) return;
    this.subscriptions.delete(subId);
    for (const conn of this.relays.values()) {
      if (conn.connected && conn.ws) {
        this.sendClose(conn.ws, subId);
      }
    }
  }

  /** One-shot query across connected relays (or a subset of URLs) until EOSE or timeout. */
  query(
    filters: Filter[],
    options: { relayUrls?: string[]; timeoutMs?: number; maxEvents?: number; maxBytes?: number } = {}
  ): Promise<{ events: NostrEvent[]; respondedRelays: Set<string> }> {
    const requestedTimeout = options.timeoutMs ?? 8000;
    const timeoutMs = Number.isFinite(requestedTimeout)
      ? Math.min(30000, Math.max(0, Math.floor(requestedTimeout)))
      : 8000;
    const requestedTargets = options.relayUrls && options.relayUrls.length > 0
      ? new Set(options.relayUrls)
      : null;
    const targets = Array.from(this.relays.values()).filter((conn) => {
      if (!conn.connected || !conn.ws || conn.destroyed) return false;
      return !requestedTargets || requestedTargets.has(conn.url);
    });

    if (targets.length === 0) {
      return Promise.resolve({ events: [], respondedRelays: new Set() });
    }

    const subId = `qry-${++this.subCounter}`;
    return new Promise((resolve) => {
      const pendingRelays = new Set(targets.map((target) => target.url));
      const query: PendingQuery = {
        filters,
        events: [],
        eventBytes: 0,
        maxEvents: boundedLimit(options.maxEvents, RELAY_POOL_LIMITS.maxQueryEvents, RELAY_POOL_LIMITS.maxQueryEvents),
        maxBytes: boundedLimit(options.maxBytes, RELAY_POOL_LIMITS.maxQueryBytes, RELAY_POOL_LIMITS.maxQueryBytes),
        targetRelays: new Set(pendingRelays),
        resolve,
        respondedRelays: new Set<string>(),
        pendingRelays,
        timer: null,
        settled: false
      };
      this.pendingQueries.set(subId, query);
      query.timer = setTimeout(() => this.settleQuery(subId, query), timeoutMs);

      for (const conn of targets) {
        if (conn.ws) this.sendReq(conn.ws, subId, filters);
      }
    });
  }

  closeAll(): void {
    // Settle first, while connections are still available for best-effort CLOSE.
    for (const [subId, query] of Array.from(this.pendingQueries.entries())) {
      this.settleQuery(subId, query);
    }
    for (const subId of Array.from(this.subscriptions.keys())) {
      this.unsubscribe(subId);
    }
    for (const url of Array.from(this.relays.keys())) {
      this.removeRelay(url);
    }
  }
}
