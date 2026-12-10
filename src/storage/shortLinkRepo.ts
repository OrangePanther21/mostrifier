import crypto from 'crypto';
import { AppDatabase } from './db.js';

export interface ShortLinkRow {
  code: string;
  order_key: string;
  target_url: string;
  created_at: number;
  expires_at: number;
}

const CODE_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
const CODE_LENGTH = 7;
export const SHORT_CODE_REGEX = /^[a-z0-9]{4,32}$/;
const DEFAULT_MAX_SHORT_LINKS = 25_000;

function generateShortCode(): string {
  const bytes = crypto.randomBytes(CODE_LENGTH);
  let out = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

export class ShortLinkRepository {
  constructor(private readonly database: AppDatabase) {}

  /**
   * Returns an existing non-expired short code for `(orderKey, targetUrl)`,
   * or creates a fresh random code with the requested TTL.
   */
  getOrCreate(
    orderKey: string,
    targetUrl: string,
    ttlMs: number,
    nowMs = Date.now()
  ): ShortLinkRow {
    const safeTtlMs = Number.isFinite(ttlMs) ? Math.max(60_000, Math.floor(ttlMs)) : 7 * 24 * 60 * 60 * 1000;
    const expiresAt = nowMs + safeTtlMs;

    const existing = this.database.db
      .prepare(
        `SELECT * FROM short_links
         WHERE order_key = ? AND target_url = ? AND expires_at > ?
         ORDER BY created_at DESC
         LIMIT 1`
      )
      .get(orderKey, targetUrl, nowMs) as ShortLinkRow | undefined;

    if (existing) {
      if (expiresAt > existing.expires_at) {
        this.database.db
          .prepare('UPDATE short_links SET expires_at = ? WHERE code = ?')
          .run(expiresAt, existing.code);
        return { ...existing, expires_at: expiresAt };
      }
      return existing;
    }

    const insert = this.database.db.prepare(
      `INSERT INTO short_links (code, order_key, target_url, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?)`
    );

    for (let attempt = 0; attempt < 8; attempt++) {
      const code = generateShortCode();
      try {
        insert.run(code, orderKey, targetUrl, nowMs, expiresAt);
        return {
          code,
          order_key: orderKey,
          target_url: targetUrl,
          created_at: nowMs,
          expires_at: expiresAt
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!message.includes('UNIQUE constraint failed')) {
          throw err;
        }
      }
    }

    throw new Error('Unable to allocate a unique short link code');
  }

  resolve(code: string, nowMs = Date.now()): ShortLinkRow | null {
    const normalized = code.trim().toLowerCase();
    if (!SHORT_CODE_REGEX.test(normalized)) return null;
    const row = this.database.db
      .prepare('SELECT * FROM short_links WHERE code = ? AND expires_at > ?')
      .get(normalized, nowMs) as ShortLinkRow | undefined;
    return row ?? null;
  }

  countActive(nowMs = Date.now()): number {
    const row = this.database.db
      .prepare('SELECT COUNT(*) AS count FROM short_links WHERE expires_at > ?')
      .get(nowMs) as { count: number };
    return row.count;
  }

  cleanupExpired(nowMs = Date.now(), maxLinks = DEFAULT_MAX_SHORT_LINKS): number {
    const expired = this.database.db
      .prepare('DELETE FROM short_links WHERE expires_at <= ?')
      .run(nowMs).changes;

    const countRow = this.database.db
      .prepare('SELECT COUNT(*) AS count FROM short_links')
      .get() as { count: number };

    let overflow = 0;
    if (countRow.count > maxLinks) {
      const toDelete = countRow.count - maxLinks;
      overflow = this.database.db
        .prepare(
          `DELETE FROM short_links
           WHERE code IN (
             SELECT code FROM short_links ORDER BY created_at ASC LIMIT ?
           )`
        )
        .run(toDelete).changes;
    }

    return expired + overflow;
  }
}
