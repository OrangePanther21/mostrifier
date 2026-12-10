import pino from 'pino';
import { EventEmitter } from 'events';

export interface LogEntry {
  timestamp: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  scope: string;
  message: string;
  meta?: Record<string, unknown>;
}

const MAX_LOG_BUFFER = 250;
const REDACTED = '[REDACTED]';
const SENSITIVE_KEY =
  /(?:token|secret|password|nsec|private[_-]?key|authorization|target[_-]?key|chat[_-]?id|phone(?:number)?|jid)/i;

/**
 * Strips secrets from free text: URL credentials/query strings, Telegram bot
 * tokens (including inside `/bot<token>/method` API paths), and nsec keys.
 * Exported so channel status text (served over /api/status and SSE) can reuse it.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(?:wss?|https?|socks5h?):\/\/[^\s<>"']+/gi, (raw) => {
      try {
        const url = new URL(raw);
        url.username = '';
        url.password = '';
        url.search = '';
        url.hash = '';
        return url.toString();
      } catch {
        // Unparseable URL: still never emit its userinfo.
        return raw.replace(/\/\/[^/@\s]*@/, '//[REDACTED]@');
      }
    })
    // Bot API paths: /bot123456:ABC-def... (no word boundary between "bot" and digits)
    .replace(/bot\d{3,}:[A-Za-z0-9_-]{3,}/gi, 'bot[REDACTED]')
    .replace(/\b\d{3,}:[A-Za-z0-9_-]{3,}/g, REDACTED)
    .replace(/\bnsec1[a-z0-9]{8,}\b/gi, REDACTED);
}

function redactValue(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (typeof value === 'string') return redactSecrets(value);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error) return redactSecrets(value.stack || value.message);
  if (value instanceof Date) return value.toISOString();
  if (depth >= 8) return '[Truncated]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, seen, depth + 1));
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    sanitized[key] = SENSITIVE_KEY.test(key)
      ? REDACTED
      : redactValue(nested, seen, depth + 1);
  }
  return sanitized;
}

class AppLogger extends EventEmitter {
  private pinoLogger: pino.Logger;
  private buffer: LogEntry[] = [];

  constructor() {
    super();
    this.pinoLogger = pino({
      level: process.env.LOG_LEVEL || 'info',
      base: undefined,
      timestamp: pino.stdTimeFunctions.isoTime
    });
  }

  setLevel(level: string): void {
    this.pinoLogger.level = level;
  }

  getRecentLogs(limit = 100): LogEntry[] {
    return this.buffer.slice(-limit);
  }

  private record(
    level: LogEntry['level'],
    scope: string,
    message: string,
    meta?: Record<string, unknown>
  ): void {
    // Filter before buffering or emitting to SSE subscribers, not just in pino.
    if (!this.pinoLogger.isLevelEnabled(level)) return;

    const safeMessage = redactSecrets(message);
    const safeMeta = meta ? (redactValue(meta) as Record<string, unknown>) : undefined;
    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      scope,
      message: safeMessage,
      ...(safeMeta && Object.keys(safeMeta).length > 0 ? { meta: safeMeta } : {})
    };
    this.buffer.push(entry);
    if (this.buffer.length > MAX_LOG_BUFFER) {
      this.buffer.shift();
    }
    this.emit('log', entry);

    if (safeMeta && Object.keys(safeMeta).length > 0) {
      this.pinoLogger[level]({ scope, ...safeMeta }, safeMessage);
    } else {
      this.pinoLogger[level]({ scope }, safeMessage);
    }
  }

  child(scope: string) {
    return {
      debug: (msg: string, meta?: Record<string, unknown>) => this.record('debug', scope, msg, meta),
      info: (msg: string, meta?: Record<string, unknown>) => this.record('info', scope, msg, meta),
      warn: (msg: string, meta?: Record<string, unknown>) => this.record('warn', scope, msg, meta),
      error: (msg: string, meta?: Record<string, unknown>) => this.record('error', scope, msg, meta)
    };
  }
}

export const logger = new AppLogger();
export type ScopedLogger = ReturnType<typeof logger.child>;
