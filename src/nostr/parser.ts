import { verifyEvent, type Event as NostrEvent } from 'nostr-tools';
import { pubkeyToNpub } from '../config/store.js';
import {
  ExchangeRatesPayload,
  MakerRating,
  MostroNodeInfo,
  MostroOrder,
  OrderKind,
  OrderStatus
} from './types.js';

export const MOSTRO_KINDS = {
  PROFILE: 0,
  RELAY_LIST: 10002,
  EXCHANGE_RATES: 30078,
  ORDER: 38383,
  INFO: 38385,
  HEALTH: 38389
} as const;

const VALID_STATUSES = new Set<OrderStatus>([
  'pending',
  'in-progress',
  'canceled',
  'success',
  'expired'
]);

function getTagValue(tags: string[][], name: string): string | undefined {
  const found = tags.find((t) => t[0] === name && t.length >= 2);
  return found ? found[1] : undefined;
}

function getTagValues(tags: string[][], name: string): string[] {
  const found = tags.find((t) => t[0] === name && t.length >= 2);
  return found ? found.slice(1).filter(Boolean) : [];
}

function parseNumber(val?: string): number | null {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

/**
 * Parses NIP-69 / Mostro rating tag.
 * Supports both Mostro's `["rating", { total_reviews, total_rating, since, days }]`
 * and bare NIP-69 `{ total_reviews, total_rating, since, days }`.
 */
export function parseRatingTag(raw?: string): MakerRating | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    let obj: Record<string, unknown> | null = null;
    if (Array.isArray(parsed) && parsed.length >= 2 && typeof parsed[1] === 'object' && parsed[1] !== null) {
      obj = parsed[1] as Record<string, unknown>;
    } else if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      obj = parsed as Record<string, unknown>;
    }
    if (!obj || Object.keys(obj).length === 0) return null;

    const totalReviews = Number(obj.total_reviews ?? 0);
    const totalRating = Number(obj.total_rating ?? 0);
    const since = typeof obj.since === 'number' ? obj.since : undefined;
    const days = typeof obj.days === 'number' ? obj.days : undefined;

    if (!Number.isFinite(totalReviews) || !Number.isFinite(totalRating)) return null;
    if (totalReviews === 0 && totalRating === 0 && !since && !days) return null;

    return {
      totalReviews,
      totalRating,
      ...(since !== undefined ? { since } : {}),
      ...(days !== undefined ? { days } : {})
    };
  } catch {
    return null;
  }
}

export function computeMakerDays(rating: MakerRating | null, nowMs = Date.now()): number | null {
  if (!rating) return null;
  if (typeof rating.since === 'number' && rating.since > 0) {
    const diffDays = Math.floor((nowMs / 1000 - rating.since) / 86400);
    return Math.max(0, diffDays);
  }
  if (typeof rating.days === 'number' && rating.days >= 0) {
    return Math.floor(rating.days);
  }
  return null;
}

/**
 * Parses and verifies a kind 38383 Mostro NIP-69 order event.
 * Returns null if invalid signature, not Mostro, or missing mandatory tags.
 */
export function parseOrderEvent(event: NostrEvent, skipSigCheck = false): MostroOrder | null {
  if (event.kind !== MOSTRO_KINDS.ORDER) return null;
  if (!skipSigCheck && !verifyEvent(event)) return null;

  const tags = event.tags || [];
  const yValues = getTagValues(tags, 'y');
  const zValue = getTagValue(tags, 'z');

  // Must be a Mostro order event
  if (!yValues.some((v) => v.toLowerCase() === 'mostro')) return null;
  if (zValue && zValue.toLowerCase() !== 'order') return null;

  const orderId = getTagValue(tags, 'd');
  const kindRaw = getTagValue(tags, 'k')?.toLowerCase();
  const statusRaw = getTagValue(tags, 's')?.toLowerCase();
  const fiatCode = getTagValue(tags, 'f')?.toUpperCase();

  if (!orderId || !fiatCode) return null;
  if (kindRaw !== 'buy' && kindRaw !== 'sell') return null;
  if (!statusRaw || !VALID_STATUSES.has(statusRaw as OrderStatus)) return null;

  const faValues = getTagValues(tags, 'fa');
  let fiatAmount: number | null = null;
  let minAmount: number | null = null;
  let maxAmount: number | null = null;
  let isRange = false;

  if (faValues.length >= 2) {
    const min = parseNumber(faValues[0]);
    const max = parseNumber(faValues[1]);
    if (min !== null && max !== null) {
      minAmount = min;
      maxAmount = max;
      isRange = true;
    }
  } else if (faValues.length === 1) {
    fiatAmount = parseNumber(faValues[0]);
  }

  const amtNum = parseNumber(getTagValue(tags, 'amt'));
  const satsAmount = amtNum !== null && amtNum > 0 ? Math.round(amtNum) : null;
  const premium = parseNumber(getTagValue(tags, 'premium'));

  const pmTag = getTagValues(tags, 'pm');
  const paymentMethods = pmTag
    .flatMap((v) => v.split(','))
    .map((v) => v.trim())
    .filter(Boolean);

  const rating = parseRatingTag(getTagValue(tags, 'rating'));
  const publishedSec = parseNumber(getTagValue(tags, 'published_at')) ?? event.created_at;
  const expiresAtSec = parseNumber(getTagValue(tags, 'expires_at'));
  const expirationSec = parseNumber(getTagValue(tags, 'expiration'));

  const nodePubkey = event.pubkey.toLowerCase();
  const nodeName = yValues.length >= 2 ? yValues[1] : undefined;

  return {
    orderKey: `${nodePubkey}:${orderId}`,
    orderId,
    nodePubkey,
    nodeNpub: pubkeyToNpub(nodePubkey),
    nodeName,
    kind: kindRaw as OrderKind,
    status: statusRaw as OrderStatus,
    fiatCode,
    fiatAmount,
    minAmount,
    maxAmount,
    isRange,
    satsAmount,
    premium,
    paymentMethods,
    rating,
    network: getTagValue(tags, 'network') || 'mainnet',
    layer: getTagValue(tags, 'layer') || 'lightning',
    makerName: getTagValue(tags, 'name') || undefined,
    geohash: getTagValue(tags, 'g') || undefined,
    bond: parseNumber(getTagValue(tags, 'bond')) ?? undefined,
    cashuMintUrl: getTagValue(tags, 'cashu_mint_url') || undefined,
    source: getTagValue(tags, 'source') || undefined,
    publishedAt: publishedSec * 1000,
    expiresAt: expiresAtSec ? expiresAtSec * 1000 : null,
    expiration: expirationSec ? expirationSec * 1000 : null,
    eventCreatedAt: event.created_at
  };
}

/**
 * Parses a kind 38385 Mostro instance info event.
 */
export function parseNodeInfoEvent(event: NostrEvent, skipSigCheck = false): MostroNodeInfo | null {
  if (event.kind !== MOSTRO_KINDS.INFO) return null;
  if (!skipSigCheck && !verifyEvent(event)) return null;

  const tags = event.tags || [];
  const yValues = getTagValues(tags, 'y');
  const zValue = getTagValue(tags, 'z');
  if (yValues.length > 0 && !yValues.some((v) => v.toLowerCase() === 'mostro')) return null;
  if (zValue && zValue.toLowerCase() !== 'info') return null;

  const pubkey = event.pubkey.toLowerCase();
  const fiatRaw = getTagValue(tags, 'fiat_currencies_accepted');
  const fiatCurrencies = fiatRaw
    ? fiatRaw.split(',').map((c) => c.trim().toUpperCase()).filter(Boolean)
    : undefined;

  return {
    pubkey,
    npub: pubkeyToNpub(pubkey),
    name: yValues.length >= 2 ? yValues[1] : undefined,
    version: getTagValue(tags, 'mostro_version') || undefined,
    fee: parseNumber(getTagValue(tags, 'fee')) ?? undefined,
    minOrderAmount: parseNumber(getTagValue(tags, 'min_order_amount')) ?? undefined,
    maxOrderAmount: parseNumber(getTagValue(tags, 'max_order_amount')) ?? undefined,
    fiatCurrencies,
    protocolVersion: getTagValue(tags, 'protocol_version') || undefined,
    escrowMode: getTagValue(tags, 'escrow_mode') || 'lightning',
    maintenanceMode: getTagValue(tags, 'maintenance_mode') === 'true',
    bondEnabled: getTagValue(tags, 'bond_enabled') === 'true',
    lastSeenAt: event.created_at * 1000
  };
}

/**
 * Parses a kind 0 profile metadata event for a Mostro node.
 */
export function parseNodeProfileEvent(event: NostrEvent, skipSigCheck = false): Partial<MostroNodeInfo> | null {
  if (event.kind !== MOSTRO_KINDS.PROFILE) return null;
  if (!skipSigCheck && !verifyEvent(event)) return null;
  try {
    const meta = JSON.parse(event.content) as Record<string, unknown>;
    return {
      pubkey: event.pubkey.toLowerCase(),
      npub: pubkeyToNpub(event.pubkey.toLowerCase()),
      name: typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : undefined,
      about: typeof meta.about === 'string' && meta.about.trim() ? meta.about.trim() : undefined,
      picture: typeof meta.picture === 'string' && meta.picture.trim() ? meta.picture.trim() : undefined,
      website: typeof meta.website === 'string' && meta.website.trim() ? meta.website.trim() : undefined,
      lastSeenAt: event.created_at * 1000
    };
  } catch {
    return null;
  }
}

/**
 * Parses a kind 10002 NIP-65 relay list event, filtering to public wss:// relays
 * unless allowLocalRelays is enabled.
 */
export function parseRelayListEvent(
  event: NostrEvent,
  allowLocalRelays = false,
  skipSigCheck = false
): string[] {
  if (event.kind !== MOSTRO_KINDS.RELAY_LIST) return [];
  if (!skipSigCheck && !verifyEvent(event)) return [];

  const relays: string[] = [];
  for (const tag of event.tags || []) {
    if (tag[0] !== 'r' || !tag[1]) continue;
    const normalized = sanitizeRelayUrl(tag[1], allowLocalRelays);
    if (normalized) relays.push(normalized);
  }
  return Array.from(new Set(relays));
}

export function sanitizeRelayUrl(raw: string, allowLocalRelays = false): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'wss:' && !(allowLocalRelays && url.protocol === 'ws:')) {
      return null;
    }
    const host = url.hostname.toLowerCase();
    if (!allowLocalRelays) {
      if (
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '::1' ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        /^10\./.test(host) ||
        /^192\.168\./.test(host) ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
      ) {
        return null;
      }
    }
    return url.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

/**
 * Parses a kind 30078 Mostro exchange rates event (`d = mostro-rates`).
 */
export function parseExchangeRatesEvent(
  event: NostrEvent,
  skipSigCheck = false
): ExchangeRatesPayload | null {
  if (event.kind !== MOSTRO_KINDS.EXCHANGE_RATES) return null;
  if (!skipSigCheck && !verifyEvent(event)) return null;
  const tags = event.tags || [];
  if (getTagValue(tags, 'd') !== 'mostro-rates') return null;

  const expiration = parseNumber(getTagValue(tags, 'expiration'));
  if (expiration && expiration * 1000 < Date.now()) return null;

  try {
    const parsed = JSON.parse(event.content) as { BTC?: Record<string, number> };
    if (!parsed || typeof parsed.BTC !== 'object' || parsed.BTC === null) return null;
    const rates: Record<string, number> = {};
    for (const [code, val] of Object.entries(parsed.BTC)) {
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        rates[code.toUpperCase()] = val;
      }
    }
    return {
      nodePubkey: event.pubkey.toLowerCase(),
      publishedAt: (parseNumber(getTagValue(tags, 'published_at')) ?? event.created_at) * 1000,
      source: getTagValue(tags, 'source') || 'mostro',
      rates
    };
  } catch {
    return null;
  }
}

/**
 * Parses a kind 38389 Mostro health event.
 */
export function parseHealthEvent(
  event: NostrEvent,
  skipSigCheck = false
): { pubkey: string; status: 'ok' | 'degraded' | 'unhealthy'; updatedAt: number } | null {
  if (event.kind !== MOSTRO_KINDS.HEALTH) return null;
  if (!skipSigCheck && !verifyEvent(event)) return null;

  const tags = event.tags || [];
  const zValue = getTagValue(tags, 'z');
  if (zValue && zValue !== 'health') return null;

  const statusTag = getTagValue(tags, 'status')?.toLowerCase();
  const lndSynced = getTagValue(tags, 'lnd_synced');
  const overall = getTagValue(tags, 'health')?.toLowerCase();

  let status: 'ok' | 'degraded' | 'unhealthy' = 'ok';
  if (statusTag === 'unhealthy' || statusTag === 'down' || overall === 'unhealthy' || lndSynced === 'false') {
    status = 'unhealthy';
  } else if (statusTag === 'degraded' || overall === 'degraded') {
    status = 'degraded';
  }

  return {
    pubkey: event.pubkey.toLowerCase(),
    status,
    updatedAt: event.created_at * 1000
  };
}
