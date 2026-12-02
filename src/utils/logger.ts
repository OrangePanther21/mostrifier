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
    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      scope,
      message,
      ...(meta && Object.keys(meta).length > 0 ? { meta } : {})
    };
    this.buffer.push(entry);
    if (this.buffer.length > MAX_LOG_BUFFER) {
      this.buffer.shift();
    }
    this.emit('log', entry);

    if (meta && Object.keys(meta).length > 0) {
      this.pinoLogger[level]({ scope, ...meta }, message);
    } else {
      this.pinoLogger[level]({ scope }, message);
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
