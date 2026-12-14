import { ClosingMode } from '../config/schema.js';

export interface ClosingMessageConfig {
  closingMode: ClosingMode;
  closingMessage: string;
  randomMessages?: string[];
}

export const DEFAULT_RANDOM_CLOSING_MESSAGES = [
  'Stay humble, stack sats. ⚡',
  'Not your keys, not your coins. 🔑',
  'Trade peer-to-peer, keep your privacy. 🧌',
  'Fix the money, fix the world. 🧡',
  'No KYC, no middlemen — just Bitcoin & Nostr. ⚡'
];

export function selectClosingMessage(cfg: ClosingMessageConfig): string | null {
  if (cfg.closingMode === 'none') return null;

  if (cfg.closingMode === 'fixed') {
    const trimmed = cfg.closingMessage.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  if (cfg.closingMode === 'random') {
    const pool =
      cfg.randomMessages && cfg.randomMessages.length > 0
        ? cfg.randomMessages.filter((m) => m.trim().length > 0)
        : DEFAULT_RANDOM_CLOSING_MESSAGES;
    if (pool.length === 0) return null;
    const index = Math.floor(Math.random() * pool.length);
    return pool[index].trim();
  }

  return null;
}
