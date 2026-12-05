import { afterEach, describe, expect, it } from 'vitest';
import { LogEntry, logger } from '../src/utils/logger.js';

afterEach(() => {
  logger.removeAllListeners('log');
  logger.setLevel(process.env.LOG_LEVEL || 'info');
});

describe('logger filtering and redaction', () => {
  it('applies the configured level before buffer and SSE emission', () => {
    const marker = `filtered-${Date.now()}`;
    const emitted: LogEntry[] = [];
    logger.on('log', (entry) => emitted.push(entry));
    logger.setLevel('error');

    logger.child('test').warn(marker);
    logger.child('test').debug(marker);

    expect(emitted).toHaveLength(0);
    expect(logger.getRecentLogs(1000).some((entry) => entry.message === marker)).toBe(false);
  });

  it('redacts Telegram tokens, nsec values, and target identifiers from messages and metadata', () => {
    const token = '123456:abcDEF1234567890';
    const nsec = `nsec1${'q'.repeat(59)}`;
    const chatId = '-1001234567890';
    const emitted: LogEntry[] = [];
    logger.setLevel('info');
    logger.on('log', (entry) => emitted.push(entry));

    logger.child('test').info(`credentials ${token} ${nsec}`, {
      nested: { authorization: `Bearer ${token}`, chatId },
      targetKey: chatId,
      safe: 'visible'
    });

    const entry = emitted.at(-1)!;
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain(nsec);
    expect(serialized).not.toContain(chatId);
    expect(serialized).toContain('[REDACTED]');
    expect(entry.meta?.safe).toBe('visible');
  });

  it('strips credentials, query strings, and fragments from logged URLs', () => {
    const emitted: LogEntry[] = [];
    logger.setLevel('info');
    logger.on('log', (entry) => emitted.push(entry));
    logger.child('test').info(
      'relay wss://user:password@relay.example/path?token=secret-value#fragment failed'
    );

    const message = emitted.at(-1)!.message;
    expect(message).not.toContain('password');
    expect(message).not.toContain('secret-value');
    expect(message).not.toContain('fragment');
    expect(message).toContain('relay.example');
  });
});
