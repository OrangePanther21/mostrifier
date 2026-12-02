import { EventEmitter } from 'events';
import WebSocket from 'ws';
import type { Event as NostrEvent, Filter } from 'nostr-tools';
import { RelayStatus } from './types.js';
import { logger } from '../utils/logger.js';

const log = logger.child('nostr-pool');

interface RelayConnection {
  url: string;
  source: 'bootstrap' | 'nip65';
  ws: WebSocket | null;
  connected: boolean;
  lastConnectedAt: number | null;
  lastError: string | null;
  reconnectTimer: NodeJS.Timeout | null;
  backoffMs: number;
  destroyed: boolean;
}

interface ActiveSubscription {
  id: string;
  filters: Filter[];
  onEvent: (event: NostrEvent, relayUrl: string) => void;
}

/**
 * Lightweight, resilient Nostr WebSocket relay pool using `ws`.
 * Supports persistent live subscriptions and one-shot queries with EOSE tracking.
 */
export class NostrRelayPool extends EventEmitter {
  private relays = new Map<string, RelayConnection>();
  private subscriptions = new Map<string, ActiveSubscription>();
  private pendingQueries = new Map<
    string,
    {
      events: NostrEvent[];
      resolve: (result: { events: NostrEvent[]; respondedRelays: Set<string> }) => void;
      respondedRelays: Set<string>;
      pendingRelays: Set<string>;
      timer: NodeJS.Timeout;
    }
  >();
  private subCounter = 0;

  setRelays(urls: string[], source: 'bootstrap' | 'nip65' = 'bootstrap'): void {
    const desired = new Set(urls);

    // Remove relays of the same source no longer desired
    for (const [url, conn] of this.relays.entries()) {
      if (conn.source === source && !desired.has(url)) {
        this.removeRelay(url);
      }
    }

    for (const url of desired) {
      if (!this.relays.has(url)) {
        this.addRelay(url, source);
      } else if (source === 'bootstrap') {
        this.relays.get(url)!.source = 'bootstrap';
      }
    }
    this.emitStatus();
  }

  addRelay(url: string, source: 'bootstrap' | 'nip65' = 'bootstrap'): void {
    if (this.relays.has(url)) return;
    const conn: RelayConnection = {
      url,
      source,
      ws: null,
      connected: false,
      lastConnectedAt: null,
      lastError: null,
      reconnectTimer: null,
      backoffMs: 2000,
      destroyed: false
    };
    this.relays.set(url, conn);
    this.connectRelay(conn);
  }

  removeRelay(url: string): void {
    const conn = this.relays.get(url);
    if (!conn) return;
    conn.destroyed = true;
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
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
    return Array.from(this.relays.values()).map((r) => ({
      url: r.url,
      connected: r.connected,
      lastConnectedAt: r.lastConnectedAt,
      lastError: r.lastError,
      source: r.source
    }));
  }

  private emitStatus(): void {
    this.emit('status', this.getStatuses());
  }

  private connectRelay(conn: RelayConnection): void {
    if (conn.destroyed) return;
    try {
      const ws = new WebSocket(conn.url, { handshakeTimeout: 10000 });
      conn.ws = ws;

      ws.on('open', () => {
        if (conn.destroyed) {
          ws.close();
          return;
        }
        conn.connected = true;
        conn.lastConnectedAt = Date.now();
        conn.lastError = null;
        conn.backoffMs = 2000;
        log.info(`Connected to relay ${conn.url}`);
        this.emitStatus();

        // Re-send all active persistent subscriptions
        for (const sub of this.subscriptions.values()) {
          this.sendReq(ws, sub.id, sub.filters);
        }
      });

      ws.on('message', (raw) => {
        this.handleMessage(conn.url, raw.toString('utf8'));
      });

      ws.on('error', (err) => {
        conn.lastError = err.message;
        log.debug(`Relay error (${conn.url}): ${err.message}`);
      });

      ws.on('close', () => {
        const wasConnected = conn.connected;
        conn.connected = false;
        conn.ws = null;
        if (wasConnected) {
          log.warn(`Disconnected from relay ${conn.url}`);
        }
        this.emitStatus();

        // Mark any pending queries waiting on this relay
        for (const q of this.pendingQueries.values()) {
          if (q.pendingRelays.has(conn.url)) {
            q.pendingRelays.delete(conn.url);
            if (q.pendingRelays.size === 0) {
              clearTimeout(q.timer);
              q.resolve({ events: q.events, respondedRelays: q.respondedRelays });
            }
          }
        }

        if (!conn.destroyed) {
          const delay = conn.backoffMs;
          conn.backoffMs = Math.min(conn.backoffMs * 2, 60000);
          conn.reconnectTimer = setTimeout(() => {
            conn.reconnectTimer = null;
            this.connectRelay(conn);
          }, delay);
        }
      });
    } catch (err) {
      conn.lastError = err instanceof Error ? err.message : String(err);
      this.emitStatus();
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

  private handleMessage(relayUrl: string, raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(parsed) || parsed.length < 2) return;

    const type = parsed[0];
    if (type === 'EVENT' && parsed.length >= 3) {
      const subId = String(parsed[1]);
      const event = parsed[2] as NostrEvent;
      const sub = this.subscriptions.get(subId);
      if (sub) {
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
      if (query) {
        query.events.push(event);
      }
    } else if (type === 'EOSE') {
      const subId = String(parsed[1]);
      const query = this.pendingQueries.get(subId);
      if (query) {
        query.respondedRelays.add(relayUrl);
        query.pendingRelays.delete(relayUrl);
        const conn = this.relays.get(relayUrl);
        if (conn?.ws) this.sendClose(conn.ws, subId);

        if (query.pendingRelays.size === 0) {
          clearTimeout(query.timer);
          this.pendingQueries.delete(subId);
          query.resolve({ events: query.events, respondedRelays: query.respondedRelays });
        }
      }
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

  /**
   * One-shot query across connected relays (or a subset of URLs) until EOSE or timeout.
   */
  query(
    filters: Filter[],
    options: { relayUrls?: string[]; timeoutMs?: number } = {}
  ): Promise<{ events: NostrEvent[]; respondedRelays: Set<string> }> {
    const timeoutMs = options.timeoutMs ?? 8000;
    const targets = Array.from(this.relays.values()).filter((conn) => {
      if (!conn.connected || !conn.ws) return false;
      if (options.relayUrls && options.relayUrls.length > 0) {
        return options.relayUrls.includes(conn.url);
      }
      return true;
    });

    if (targets.length === 0) {
      return Promise.resolve({ events: [], respondedRelays: new Set() });
    }

    const subId = `qry-${++this.subCounter}`;
    return new Promise((resolve) => {
      const pendingRelays = new Set(targets.map((t) => t.url));
      const respondedRelays = new Set<string>();
      const events: NostrEvent[] = [];

      const timer = setTimeout(() => {
        this.pendingQueries.delete(subId);
        for (const url of pendingRelays) {
          const conn = this.relays.get(url);
          if (conn?.ws) this.sendClose(conn.ws, subId);
        }
        resolve({ events, respondedRelays });
      }, timeoutMs);

      this.pendingQueries.set(subId, {
        events,
        resolve,
        respondedRelays,
        pendingRelays,
        timer
      });

      for (const conn of targets) {
        if (conn.ws) this.sendReq(conn.ws, subId, filters);
      }
    });
  }

  closeAll(): void {
    for (const subId of Array.from(this.subscriptions.keys())) {
      this.unsubscribe(subId);
    }
    for (const url of Array.from(this.relays.keys())) {
      this.removeRelay(url);
    }
  }
}
