import { isIP } from 'node:net';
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

/** These limits also keep JSON and tag processing bounded for untrusted relays. */
export const NOSTR_EVENT_LIMITS = {
  maxContentLength: 64 * 1024,
  maxTags: 128,
  maxTagValues: 32,
  maxTagStringLength: 4096,
  maxOrderIdLength: 128,
  maxCurrencyLength: 16,
  maxCurrencies: 128,
  maxRate: 1e15,
  maxAmount: 1e15,
  maxSats: 2_100_000_000_000_000,
  futureToleranceSec: 5 * 60
} as const;

const MAX_TIMESTAMP_SECONDS = Math.floor(Number.MAX_SAFE_INTEGER / 1000);
const HEX_32 = /^[0-9a-f]{64}$/i;
const HEX_64 = /^[0-9a-f]{128}$/i;
const CURRENCY_CODE = /^[A-Z0-9]{2,16}$/;
const ORDER_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const NUMBER_TEXT = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasValidText(value: string, maxLength: number): boolean {
  return value.length > 0 && value.length <= maxLength && !CONTROL_CHARACTERS.test(value);
}

function optionalText(raw: string | undefined, maxLength: number): string | null | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  return hasValidText(value, maxLength) ? value : null;
}

function optionalHttpsUrl(raw: string | undefined, maxLength: number): string | null | undefined {
  const value = optionalText(raw, maxLength);
  if (value === undefined || value === null) return value;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    return value;
  } catch {
    return null;
  }
}

function requiredText(raw: string | undefined, maxLength: number): string | null {
  if (raw === undefined) return null;
  const value = raw.trim();
  return hasValidText(value, maxLength) ? value : null;
}

function getTagValue(tags: string[][], name: string): string | undefined {
  const found = tags.find((tag) => tag[0] === name && tag.length >= 2);
  return found ? found[1] : undefined;
}

function getTagValues(tags: string[][], name: string): string[] {
  const found = tags.find((tag) => tag[0] === name && tag.length >= 2);
  return found ? found.slice(1).filter(Boolean) : [];
}

function findIdentifyingTag(tags: string[][], name: string, value: string): string[] | undefined {
  return tags.find(
    (tag) => tag[0] === name && tag.length >= 2 && tag[1].toLowerCase() === value
  );
}

/**
 * Validates the complete event shape before any event property is consumed.
 * This is deliberately exported for the relay/monitor boundary, where data is
 * still untrusted even though TypeScript describes it as NostrEvent.
 */
export function isValidNostrEvent(event: unknown): event is NostrEvent {
  try {
    if (!isRecord(event)) return false;
    const candidate = event as Record<string, unknown>;
    if (!Number.isSafeInteger(candidate.kind) || (candidate.kind as number) < 0) return false;
    if (
      !Number.isSafeInteger(candidate.created_at) ||
      (candidate.created_at as number) < 0 ||
      (candidate.created_at as number) > Math.floor(Date.now() / 1000) + NOSTR_EVENT_LIMITS.futureToleranceSec
    ) {
      return false;
    }
    if (typeof candidate.pubkey !== 'string' || !HEX_32.test(candidate.pubkey)) return false;
    if (typeof candidate.id !== 'string' || !HEX_32.test(candidate.id)) return false;
    if (typeof candidate.sig !== 'string' || !HEX_64.test(candidate.sig)) return false;
    if (typeof candidate.content !== 'string' || candidate.content.length > NOSTR_EVENT_LIMITS.maxContentLength) {
      return false;
    }
    if (!Array.isArray(candidate.tags) || candidate.tags.length > NOSTR_EVENT_LIMITS.maxTags) return false;
    for (const tag of candidate.tags) {
      if (!Array.isArray(tag) || tag.length === 0 || tag.length > NOSTR_EVENT_LIMITS.maxTagValues) {
        return false;
      }
      for (const value of tag) {
        if (typeof value !== 'string' || value.length > NOSTR_EVENT_LIMITS.maxTagStringLength) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** Returns undefined when absent, null when malformed, and seconds otherwise. */
function parseTimestamp(raw: string | undefined): number | null | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!value || value.length > 32 || !/^\d+$/.test(value)) return null;
  const timestamp = Number(value);
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp > MAX_TIMESTAMP_SECONDS) return null;
  return timestamp;
}

function getNip40Expiration(tags: string[][]): number | null | undefined {
  const tag = tags.find((candidate) => candidate[0] === 'expiration');
  if (!tag) return undefined;
  if (tag.length < 2) return null;
  return parseTimestamp(tag[1]);
}

function copyEventForVerification(event: NostrEvent): NostrEvent {
  return {
    kind: event.kind,
    created_at: event.created_at,
    tags: event.tags,
    content: event.content,
    pubkey: event.pubkey,
    id: event.id,
    sig: event.sig
  };
}

/** Verify a field-only copy so nostr-tools' cached verification symbol cannot be inherited. */
export function verifyNostrEvent(event: unknown): event is NostrEvent {
  if (!isValidNostrEvent(event)) return false;
  const expiration = getNip40Expiration(event.tags);
  if (expiration === null || (expiration !== undefined && expiration <= Math.floor(Date.now() / 1000))) {
    return false;
  }
  try {
    return verifyEvent(copyEventForVerification(event));
  } catch {
    return false;
  }
}

/**
 * Validate, apply NIP-40, and verify a fresh copy. A fresh copy matters because
 * nostr-tools caches verification on event objects; a caller must not be able
 * to mutate a previously verified object and reuse that cached result.
 */
function validateAndVerify(event: unknown, kind?: number): NostrEvent | null {
  try {
    if (!isValidNostrEvent(event)) return null;
    if (kind !== undefined && event.kind !== kind) return null;

    const expiration = getNip40Expiration(event.tags);
    if (expiration === null || (expiration !== undefined && expiration <= Math.floor(Date.now() / 1000))) {
      return null;
    }

    const freshEvent = copyEventForVerification(event);
    return verifyEvent(freshEvent) ? freshEvent : null;
  } catch {
    return null;
  }
}

function parseBoundedNumber(
  raw: string | undefined,
  min: number,
  max: number,
  integer = false
): number | null | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!value || value.length > 64 || !NUMBER_TEXT.test(value)) return null;
  const parsed = Number(value);
  if (
    !Number.isFinite(parsed) ||
    parsed < min ||
    parsed > max ||
    (integer && !Number.isSafeInteger(parsed))
  ) {
    return null;
  }
  return parsed;
}

/**
 * Parses NIP-69 / Mostro rating tag.
 * Supports both Mostro's `["rating", { total_reviews, total_rating, since, days }]`
 * and bare NIP-69 `{ total_reviews, total_rating, since, days }`.
 */
export function parseRatingTag(raw?: string): MakerRating | null {
  if (!raw || raw.length > 8192) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    let obj: Record<string, unknown> | null = null;
    if (Array.isArray(parsed) && parsed.length >= 2 && isRecord(parsed[1])) {
      obj = parsed[1];
    } else if (isRecord(parsed)) {
      obj = parsed;
    }
    if (!obj || Object.keys(obj).length === 0 || Object.keys(obj).length > 32) return null;

    const totalReviews = Number(obj.total_reviews ?? 0);
    const totalRating = Number(obj.total_rating ?? 0);
    const since = typeof obj.since === 'number' ? obj.since : undefined;
    const days = typeof obj.days === 'number' ? obj.days : undefined;

    if (
      !Number.isFinite(totalReviews) ||
      !Number.isFinite(totalRating) ||
      totalReviews < 0 ||
      totalReviews > 1e9 ||
      totalRating < 0 ||
      totalRating > 5
    ) {
      return null;
    }
    if (since !== undefined && (!Number.isSafeInteger(since) || since < 0 || since > MAX_TIMESTAMP_SECONDS)) {
      return null;
    }
    if (days !== undefined && (!Number.isFinite(days) || days < 0 || days > 36500)) return null;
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
  if (typeof rating.since === 'number' && Number.isFinite(rating.since) && rating.since > 0) {
    const diffDays = Math.floor((nowMs / 1000 - rating.since) / 86400);
    return Math.max(0, diffDays);
  }
  if (typeof rating.days === 'number' && Number.isFinite(rating.days) && rating.days >= 0) {
    return Math.floor(rating.days);
  }
  return null;
}

/**
 * Parses and verifies a kind 38383 Mostro NIP-69 order event.
 * The optional second argument is retained only for source compatibility;
 * signature verification can never be skipped.
 */
export function parseOrderEvent(event: NostrEvent, _legacyOption?: boolean): MostroOrder | null {
  const verified = validateAndVerify(event, MOSTRO_KINDS.ORDER);
  if (!verified) return null;
  event = verified;

  const tags = event.tags;
  const yTag = findIdentifyingTag(tags, 'y', 'mostro');
  const zValue = getTagValue(tags, 'z');
  if (!yTag || zValue?.toLowerCase() !== 'order') return null;

  const orderId = requiredText(getTagValue(tags, 'd'), NOSTR_EVENT_LIMITS.maxOrderIdLength);
  const kindRaw = getTagValue(tags, 'k')?.toLowerCase();
  const statusRaw = getTagValue(tags, 's')?.toLowerCase();
  const fiatCodeRaw = requiredText(getTagValue(tags, 'f'), NOSTR_EVENT_LIMITS.maxCurrencyLength);
  const fiatCode = fiatCodeRaw?.toUpperCase();

  if (!orderId || !ORDER_ID_PATTERN.test(orderId) || !fiatCode || !CURRENCY_CODE.test(fiatCode)) return null;
  if (kindRaw !== 'buy' && kindRaw !== 'sell') return null;
  if (!statusRaw || !VALID_STATUSES.has(statusRaw as OrderStatus)) return null;

  const faTag = tags.find((tag) => tag[0] === 'fa');
  const faValues = faTag ? faTag.slice(1) : [];
  if (faTag && (faValues.length === 0 || faValues.length > 2 || faValues.some((value) => !value))) {
    return null;
  }
  let fiatAmount: number | null = null;
  let minAmount: number | null = null;
  let maxAmount: number | null = null;
  let isRange = false;

  if (faValues.length === 2) {
    const min = parseBoundedNumber(faValues[0], 0, NOSTR_EVENT_LIMITS.maxAmount);
    const max = parseBoundedNumber(faValues[1], 0, NOSTR_EVENT_LIMITS.maxAmount);
    if (min == null || max == null || min > max) return null;
    minAmount = min;
    maxAmount = max;
    isRange = true;
  } else if (faValues.length === 1) {
    const amount = parseBoundedNumber(faValues[0], 0, NOSTR_EVENT_LIMITS.maxAmount);
    if (amount == null) return null;
    fiatAmount = amount;
  }

  const amtNum = parseBoundedNumber(getTagValue(tags, 'amt'), 0, NOSTR_EVENT_LIMITS.maxSats);
  if (amtNum === null) return null;
  const roundedSats = amtNum === undefined ? 0 : Math.round(amtNum);
  const satsAmount = Number.isSafeInteger(roundedSats) && roundedSats > 0 ? roundedSats : null;
  const premium = parseBoundedNumber(getTagValue(tags, 'premium'), -1000, 1000);
  if (premium === null) return null;

  const paymentMethods: string[] = [];
  for (const value of getTagValues(tags, 'pm').flatMap((v) => v.split(','))) {
    const method = value.trim();
    if (!method) continue;
    if (!hasValidText(method, 128) || paymentMethods.length >= 32) return null;
    paymentMethods.push(method);
  }

  const rating = parseRatingTag(getTagValue(tags, 'rating'));
  const nowSec = Math.floor(Date.now() / 1000);
  const publishedParsed = parseTimestamp(getTagValue(tags, 'published_at'));
  const expiresAtSec = parseTimestamp(getTagValue(tags, 'expires_at'));
  const expirationSec = getNip40Expiration(tags);
  if (publishedParsed === null || expiresAtSec === null || expirationSec === null) return null;
  const publishedSec = publishedParsed ?? event.created_at;
  if (publishedSec > nowSec + NOSTR_EVENT_LIMITS.futureToleranceSec) return null;

  const nodeName = optionalText(yTag[2], 128);
  const network = optionalText(getTagValue(tags, 'network'), 32);
  const layer = optionalText(getTagValue(tags, 'layer'), 32);
  const makerName = optionalText(getTagValue(tags, 'name'), 128);
  const geohash = optionalText(getTagValue(tags, 'g'), 64);
  const cashuMintUrl = optionalHttpsUrl(getTagValue(tags, 'cashu_mint_url'), 2048);
  const source = optionalText(getTagValue(tags, 'source'), 2048);
  if (
    nodeName === null ||
    network === null ||
    layer === null ||
    makerName === null ||
    geohash === null ||
    cashuMintUrl === null ||
    source === null
  ) {
    return null;
  }
  const bond = parseBoundedNumber(getTagValue(tags, 'bond'), 0, NOSTR_EVENT_LIMITS.maxSats);
  if (bond === null) return null;

  const nodePubkey = event.pubkey.toLowerCase();
  return {
    orderKey: `${nodePubkey}:${orderId}`,
    orderId,
    eventId: event.id.toLowerCase(),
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
    premium: premium ?? null,
    paymentMethods,
    rating,
    network: network || 'mainnet',
    layer: layer || 'lightning',
    makerName,
    geohash,
    bond: bond ?? undefined,
    cashuMintUrl,
    source,
    publishedAt: publishedSec * 1000,
    expiresAt: expiresAtSec === undefined ? null : expiresAtSec * 1000,
    expiration: expirationSec === undefined ? null : expirationSec * 1000,
    eventCreatedAt: event.created_at
  };
}

/** Parses a kind 38385 Mostro instance info event. */
export function parseNodeInfoEvent(event: NostrEvent, _legacyOption?: boolean): MostroNodeInfo | null {
  const verified = validateAndVerify(event, MOSTRO_KINDS.INFO);
  if (!verified) return null;
  event = verified;

  const tags = event.tags;
  const yTag = findIdentifyingTag(tags, 'y', 'mostro');
  const zValue = getTagValue(tags, 'z');
  // Info events without both identifying tags are not Mostro node info.
  if (!yTag || zValue?.toLowerCase() !== 'info') return null;

  const name = optionalText(yTag[2], 128);
  const version = optionalText(getTagValue(tags, 'mostro_version'), 64);
  const protocolVersion = optionalText(getTagValue(tags, 'protocol_version'), 32);
  const escrowMode = optionalText(getTagValue(tags, 'escrow_mode'), 32);
  if (name === null || version === null || protocolVersion === null || escrowMode === null) return null;

  const fee = parseBoundedNumber(getTagValue(tags, 'fee'), 0, 1);
  const minOrderAmount = parseBoundedNumber(getTagValue(tags, 'min_order_amount'), 0, NOSTR_EVENT_LIMITS.maxSats);
  const maxOrderAmount = parseBoundedNumber(getTagValue(tags, 'max_order_amount'), 0, NOSTR_EVENT_LIMITS.maxSats);
  if (fee === null || minOrderAmount === null || maxOrderAmount === null) return null;
  if (minOrderAmount !== undefined && maxOrderAmount !== undefined && minOrderAmount > maxOrderAmount) return null;

  const fiatRaw = optionalText(getTagValue(tags, 'fiat_currencies_accepted'), 2048);
  if (fiatRaw === null) return null;
  let fiatCurrencies: string[] | undefined;
  if (fiatRaw) {
    const currencies = fiatRaw.split(',').map((currency) => currency.trim().toUpperCase()).filter(Boolean);
    if (currencies.length > 64 || currencies.some((currency) => !CURRENCY_CODE.test(currency))) return null;
    fiatCurrencies = Array.from(new Set(currencies));
  }

  const pubkey = event.pubkey.toLowerCase();
  return {
    pubkey,
    npub: pubkeyToNpub(pubkey),
    name,
    version,
    fee,
    minOrderAmount,
    maxOrderAmount,
    fiatCurrencies,
    protocolVersion,
    escrowMode: escrowMode || 'lightning',
    maintenanceMode: getTagValue(tags, 'maintenance_mode') === 'true',
    bondEnabled: getTagValue(tags, 'bond_enabled') === 'true',
    lastSeenAt: event.created_at * 1000
  };
}

/** Parses a kind 0 profile metadata event for a Mostro node. */
export function parseNodeProfileEvent(event: NostrEvent, _legacyOption?: boolean): Partial<MostroNodeInfo> | null {
  const verified = validateAndVerify(event, MOSTRO_KINDS.PROFILE);
  if (!verified) return null;
  event = verified;

  try {
    const parsed: unknown = JSON.parse(event.content);
    if (!isRecord(parsed)) return null;
    const name = typeof parsed.name === 'string' ? optionalText(parsed.name, 128) : undefined;
    const about = typeof parsed.about === 'string' ? optionalText(parsed.about, 2000) : undefined;
    const picture = typeof parsed.picture === 'string' ? optionalText(parsed.picture, 2048) : undefined;
    const website = typeof parsed.website === 'string' ? optionalText(parsed.website, 2048) : undefined;
    if (name === null || about === null || picture === null || website === null) return null;
    const pubkey = event.pubkey.toLowerCase();
    return {
      pubkey,
      npub: pubkeyToNpub(pubkey),
      name,
      about,
      picture,
      website,
      lastSeenAt: event.created_at * 1000
    };
  } catch {
    return null;
  }
}

/** Parses a kind 10002 NIP-65 relay list event. */
export function parseRelayListEvent(
  event: NostrEvent,
  allowLocalRelays = false,
  allowOnionRelays = false
): string[] {
  const verified = validateAndVerify(event, MOSTRO_KINDS.RELAY_LIST);
  if (!verified) return [];
  event = verified;

  const relays: string[] = [];
  for (const tag of event.tags) {
    if (tag[0] !== 'r' || !tag[1]) continue;
    const normalized = sanitizeRelayUrl(tag[1], allowLocalRelays, allowOnionRelays);
    if (normalized) relays.push(normalized);
    if (relays.length >= 50) break;
  }
  return Array.from(new Set(relays));
}

function ipv4Number(host: string): number | null {
  if (isIP(host) !== 4) return null;
  const parts = host.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function inIpv4Range(value: number, base: number, prefix: number): boolean {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (value & mask) >>> 0 === (base & mask) >>> 0;
}

function isGlobalIpv4(host: string): boolean {
  const value = ipv4Number(host);
  if (value === null) return false;
  const ranges: Array<[number, number]> = [
    [0x00000000, 8], // "this host" and 0/8
    [0x0a000000, 8], // RFC1918
    [0x64400000, 10], // CGNAT
    [0x7f000000, 8], // loopback, all of 127/8
    [0xa9fe0000, 16], // link-local
    [0xac100000, 12], // RFC1918
    [0xc0000000, 24], // IETF protocol assignments
    [0xc0000200, 24], // TEST-NET-1
    [0xc0586300, 24], // 6to4 relay anycast
    [0xc0a80000, 16], // RFC1918
    [0xc6120000, 15], // benchmarking
    [0xc6336400, 24], // TEST-NET-2
    [0xcb007100, 24], // TEST-NET-3
    [0xe0000000, 4], // multicast
    [0xf0000000, 4] // reserved, including broadcast
  ];
  return !ranges.some(([base, prefix]) => inIpv4Range(value, base, prefix));
}

function parseIpv6Bytes(host: string): number[] | null {
  if (!host || host.includes('%')) return null;
  let address = host.toLowerCase();
  if (address.includes('.')) {
    const lastColon = address.lastIndexOf(':');
    const ipv4 = address.slice(lastColon + 1);
    const number = ipv4Number(ipv4);
    if (number === null) return null;
    const high = ((number >>> 16) & 0xffff).toString(16);
    const low = (number & 0xffff).toString(16);
    address = `${address.slice(0, lastColon)}:${high}:${low}`;
  }

  const halves = address.split('::');
  if (halves.length > 2) return null;
  const parseParts = (part: string): string[] | null => {
    if (!part) return [];
    const parts = part.split(':');
    return parts.every((value) => /^[0-9a-f]{1,4}$/.test(value)) ? parts : null;
  };
  const left = parseParts(halves[0]);
  const right = halves.length === 2 ? parseParts(halves[1]) : [];
  if (!left || !right) return null;
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length >= 8) return null;

  const parts = halves.length === 2
    ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
    : left;
  if (parts.length !== 8) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    const value = parseInt(part, 16);
    bytes.push((value >>> 8) & 0xff, value & 0xff);
  }
  return bytes;
}

function isGlobalIpv6(host: string): boolean {
  const bytes = parseIpv6Bytes(host);
  if (!bytes) return false;

  // IPv4-mapped addresses must be checked as IPv4, not treated as public v6.
  const mapped = bytes.slice(0, 10).every((value) => value === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  if (mapped) {
    const ipv4 = bytes.slice(12).join('.');
    return isGlobalIpv4(ipv4);
  }

  // Only global unicast 2000::/3 is accepted. This excludes unspecified,
  // loopback, unique-local, link-local, multicast, and other special ranges.
  if ((bytes[0] & 0xe0) !== 0x20) return false;
  const is = (...values: number[]) => values.every((value, index) => bytes[index] === value);
  if (is(0x20, 0x01, 0x0d, 0xb8)) return false; // documentation 2001:db8::/32
  // 2001::/23 contains the IETF special-purpose assignments (Teredo,
  // benchmarking, ORCHID, etc.). None are needed for a public relay literal.
  if (is(0x20, 0x01) && bytes[2] <= 0x01) return false;
  if (is(0x20, 0x02)) return false; // 6to4, including embedded private v4
  if (is(0x3f, 0xff)) return false; // documentation 3fff::/20 (conservatively /16)
  return true;
}

export function isGlobalIpAddress(host: string): boolean {
  const normalized = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const version = isIP(normalized);
  if (version === 4) return isGlobalIpv4(normalized);
  if (version === 6) return isGlobalIpv6(normalized);
  return false;
}

export function sanitizeRelayUrl(
  raw: string,
  allowLocalRelays = false,
  allowOnionRelays = false
): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return null;
  try {
    const url = new URL(raw.trim());
    if (url.username || url.password || !url.hostname) return null;

    const hostname = url.hostname.toLowerCase();
    const dnsName = hostname.replace(/\.$/, '');
    const isOnion = dnsName.endsWith('.onion') && dnsName.length > '.onion'.length;

    if (isOnion) {
      if (!allowOnionRelays) return null;
      if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return null;
      return url.toString().replace(/\/$/, '');
    }

    if (url.protocol !== 'wss:' && !(allowLocalRelays && url.protocol === 'ws:')) return null;

    const literal = hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname;
    if (!allowLocalRelays) {
      if (isIP(literal) !== 0) {
        if (!isGlobalIpAddress(literal)) return null;
      } else {
        if (
          dnsName === 'localhost' ||
          dnsName === 'local' ||
          dnsName === 'internal' ||
          dnsName === 'home.arpa' ||
          dnsName === 'localhost.localdomain' ||
          dnsName.endsWith('.localhost') ||
          dnsName.endsWith('.local') ||
          dnsName.endsWith('.internal') ||
          dnsName.endsWith('.localdomain') ||
          dnsName.endsWith('.home.arpa')
        ) {
          return null;
        }
      }
    }
    return url.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

/** Parses a kind 30078 Mostro exchange rates event (`d = mostro-rates`). */
export function parseExchangeRatesEvent(
  event: NostrEvent,
  _legacyOption?: boolean
): ExchangeRatesPayload | null {
  const verified = validateAndVerify(event, MOSTRO_KINDS.EXCHANGE_RATES);
  if (!verified) return null;
  event = verified;
  const tags = event.tags;
  if (getTagValue(tags, 'd') !== 'mostro-rates') return null;

  const publishedParsed = parseTimestamp(getTagValue(tags, 'published_at'));
  if (publishedParsed === null) return null;
  const publishedSec = publishedParsed ?? event.created_at;
  if (publishedSec > Math.floor(Date.now() / 1000) + NOSTR_EVENT_LIMITS.futureToleranceSec) return null;
  const source = optionalText(getTagValue(tags, 'source'), 64);
  if (source === null) return null;

  try {
    const parsed: unknown = JSON.parse(event.content);
    if (!isRecord(parsed) || !isRecord(parsed.BTC)) return null;
    const entries = Object.entries(parsed.BTC);
    if (entries.length === 0 || entries.length > NOSTR_EVENT_LIMITS.maxCurrencies) return null;
    const rates: Record<string, number> = {};
    for (const [rawCode, value] of entries) {
      const code = rawCode.trim().toUpperCase();
      if (
        !CURRENCY_CODE.test(code) ||
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        value <= 0 ||
        value > NOSTR_EVENT_LIMITS.maxRate
      ) {
        continue;
      }
      rates[code] = value;
    }
    if (Object.keys(rates).length === 0) return null;
    return {
      nodePubkey: event.pubkey.toLowerCase(),
      publishedAt: publishedSec * 1000,
      source: source || 'mostro',
      rates
    };
  } catch {
    return null;
  }
}

/** Parses a kind 38389 Mostro health event. */
export function parseHealthEvent(
  event: NostrEvent,
  _legacyOption?: boolean
): { pubkey: string; status: 'ok' | 'degraded' | 'unhealthy'; updatedAt: number } | null {
  const verified = validateAndVerify(event, MOSTRO_KINDS.HEALTH);
  if (!verified) return null;
  event = verified;

  const tags = event.tags;
  const zValue = getTagValue(tags, 'z');
  if (zValue && zValue.toLowerCase() !== 'health') return null;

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
