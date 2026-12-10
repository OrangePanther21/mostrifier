import { CURRENCY_FLAGS, Language } from '../config/schema.js';
import { computeMakerDays } from '../nostr/parser.js';
import { MostroNodeInfo, MostroOrder } from '../nostr/types.js';

export interface FormattedOrderMessage {
  /** WhatsApp-formatted text (supports *bold*, _italic_) */
  whatsappText: string;
  /** Telegram HTML-formatted text */
  telegramHtml: string;
  /** Action button label for Telegram inline keyboard */
  ctaLabel: string;
  /** Resolved deep link URL (if configured) */
  orderUrl: string | null;
}

const STRINGS: Record<
  Language,
  {
    buyHeader: string;
    sellHeader: string;
    buyCta: string;
    sellCta: string;
    amount: string;
    rate: string;
    marketPrice: string;
    payment: string;
    reputation: string;
    newTrader: string;
    reviews: string;
    days: string;
    expiresIn: string;
    escrow: string;
    seeOrder: string;
  }
> = {
  EN: {
    buyHeader: '🟢 BUY Order',
    sellHeader: '🔴 SELL Order',
    buyCta: 'Sell sats on Mostro',
    sellCta: 'Buy sats on Mostro',
    amount: 'Amount',
    rate: 'Rate',
    marketPrice: 'Market price',
    payment: 'Payment',
    reputation: 'Maker',
    newTrader: 'New trader',
    reviews: 'reviews',
    days: 'days',
    expiresIn: 'Expires in',
    escrow: 'Escrow',
    seeOrder: 'See order'
  },
  ES: {
    buyHeader: '🟢 Orden de COMPRA',
    sellHeader: '🔴 Orden de VENTA',
    buyCta: 'Vender sats en Mostro',
    sellCta: 'Comprar sats en Mostro',
    amount: 'Monto',
    rate: 'Precio',
    marketPrice: 'A mercado',
    payment: 'Pago',
    reputation: 'Maker',
    newTrader: 'Nuevo usuario',
    reviews: 'reseñas',
    days: 'días',
    expiresIn: 'Expira en',
    escrow: 'Escrow',
    seeOrder: 'Ver orden'
  }
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatNumber(n: number): string {
  return Number.isInteger(n) ? n.toLocaleString('en-US') : n.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

export function formatRelativeExpiry(expiresAtMs: number | null, nowMs = Date.now()): string | null {
  if (!expiresAtMs) return null;
  const diffMs = expiresAtMs - nowMs;
  if (diffMs <= 0) return null;

  const totalMinutes = Math.floor(diffMs / 60000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${Math.max(1, minutes)}m`;
}

export function getHealthBadge(healthPercent: number | null, healthStatus?: MostroNodeInfo['healthStatus']): string {
  if (healthStatus === 'unhealthy') return ' ❌';
  if (healthStatus === 'degraded') return ' ⚠️';
  if (healthPercent === null) return '';
  if (healthPercent >= 95) return ` ✅ ${healthPercent}%`;
  if (healthPercent >= 60) return ` ⚠️ ${healthPercent}%`;
  if (healthPercent >= 20) return ` ❌ ${healthPercent}%`;
  return ` ☠️ ${healthPercent}%`;
}

/**
 * Validates that an event's `source` tag is a genuine `mostro:<orderId>?...&mostro=<nodePubkey>`
 * URI pointing to this exact order and node (prevents spoofed links).
 */
export function isValidMostroSource(source: string | undefined, order: MostroOrder): boolean {
  if (!source) return false;
  try {
    const parsed = new URL(source);
    if (parsed.protocol !== 'mostro:') return false;
    // Reject fragments, credentials, or authority forms like `mostro://<id>`
    if (parsed.host || parsed.hash || parsed.username || parsed.password) return false;
    if (parsed.pathname !== order.orderId) return false;
    // Only permit known query parameters (`relays`, `mostro`) so attackers cannot smuggle extra params
    for (const key of parsed.searchParams.keys()) {
      if (key !== 'relays' && key !== 'mostro') return false;
    }
    const mostroParams = parsed.searchParams.getAll('mostro').map((v) => v.toLowerCase());
    return mostroParams.length === 1 && mostroParams[0] === order.nodePubkey.toLowerCase();
  } catch {
    return false;
  }
}

function sanitizeMostroLinkRelay(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash || !parsed.hostname) return null;
    const normalized = parsed.toString().replace(/\/$/, '');
    if (/[?,&#\s]/.test(normalized)) return null;
    return normalized;
  } catch {
    return null;
  }
}

/**
 * Builds the canonical `mostro:<orderId>?relays=...&mostro=<pubkey>` reference.
 * Prefers the daemon's own validated `source` tag; falls back to node NIP-65 or bootstrap relays.
 */
export function buildMostroReference(
  order: MostroOrder,
  relays: string[] = []
): string {
  if (isValidMostroSource(order.source, order)) {
    return order.source!;
  }
  const safeOrderId = encodeURIComponent(order.orderId);
  const safeRelays = relays
    .map((r) => sanitizeMostroLinkRelay(r))
    .filter((r): r is string => Boolean(r));
  const relayParam = safeRelays.join(',');
  return `mostro:${safeOrderId}?relays=${relayParam}&mostro=${encodeURIComponent(order.nodePubkey)}`;
}

export const DEFAULT_ORDER_LINK_TEMPLATE = 'https://mostro.network/app/#/order_link?link={mostroLink}';

export function buildOrderUrl(
  template: string | undefined,
  order: MostroOrder,
  relays: string[] = []
): string | null {
  const raw = (template || '').trim();
  if (!raw) return null;

  const mostroRef = buildMostroReference(order, relays);
  const encodedRef = encodeURIComponent(mostroRef);

  // If user configured a bare base URL like `https://mostro.network/app/#/order_link`
  // with no placeholders, append `?link=<encodedRef>` automatically (matching Pregonero).
  if (!raw.includes('{')) {
    const sep = raw.includes('?') ? '&' : '?';
    return `${raw}${sep}link=${encodedRef}`;
  }

  return raw
    .replace(/\{mostroLink\}/g, encodedRef)
    .replace(/\{mostroUri\}/g, mostroRef)
    .replace(/\{orderId\}/g, encodeURIComponent(order.orderId))
    .replace(/\{nodePubkey\}/g, encodeURIComponent(order.nodePubkey))
    .replace(/\{nodeNpub\}/g, encodeURIComponent(order.nodeNpub))
    .replace(/\{relays\}/g, encodeURIComponent(relays.filter(Boolean).join(',')));
}

export function formatOrderMessage(params: {
  order: MostroOrder;
  language: Language;
  node?: MostroNodeInfo;
  nodeHealthPercent?: number | null;
  btcPrice?: number | null;
  orderLinkTemplate?: string;
  orderUrlOverride?: string | null;
  relays?: string[];
  nowMs?: number;
}): FormattedOrderMessage {
  const {
    order,
    language,
    node,
    nodeHealthPercent = null,
    btcPrice = null,
    orderLinkTemplate,
    orderUrlOverride,
    relays = [],
    nowMs = Date.now()
  } = params;
  const s = STRINGS[language] || STRINGS.EN;
  const flag = CURRENCY_FLAGS[order.fiatCode] ? ` ${CURRENCY_FLAGS[order.fiatCode]}` : '';

  const sideHeader = order.kind === 'buy' ? s.buyHeader : s.sellHeader;
  const ctaLabel = order.kind === 'buy' ? s.buyCta : s.sellCta;
  const nodeLabel = node?.name || order.nodeName || `${order.nodeNpub.slice(0, 12)}…`;
  const healthBadge = getHealthBadge(nodeHealthPercent, node?.healthStatus);

  // Format fiat amount + sats estimate
  const premiumVal = order.premium ?? 0;
  const adjustedBtcPrice = btcPrice && btcPrice > 0 ? btcPrice * (1 + premiumVal / 100) : null;

  let amountLine = '';
  if (order.isRange && order.minAmount !== null && order.maxAmount !== null) {
    amountLine = `${formatNumber(order.minAmount)} - ${formatNumber(order.maxAmount)} ${order.fiatCode}${flag}`;
    if (adjustedBtcPrice) {
      const minSats = Math.round((order.minAmount / adjustedBtcPrice) * 100_000_000);
      const maxSats = Math.round((order.maxAmount / adjustedBtcPrice) * 100_000_000);
      amountLine += ` (~${minSats.toLocaleString('en-US')} - ${maxSats.toLocaleString('en-US')} sats)`;
    }
  } else if (order.fiatAmount !== null) {
    amountLine = `${formatNumber(order.fiatAmount)} ${order.fiatCode}${flag}`;
    if (order.satsAmount && order.satsAmount > 0) {
      amountLine += ` (${order.satsAmount.toLocaleString('en-US')} sats)`;
    } else if (adjustedBtcPrice) {
      const estSats = Math.round((order.fiatAmount / adjustedBtcPrice) * 100_000_000);
      amountLine += ` (~${estSats.toLocaleString('en-US')} sats)`;
    }
  } else if (order.satsAmount && order.satsAmount > 0) {
    amountLine = `${order.satsAmount.toLocaleString('en-US')} sats`;
  } else {
    amountLine = `${order.fiatCode}${flag}`;
  }

  // Format price & premium
  const premiumStr =
    order.premium !== null && order.premium !== 0
      ? `${order.premium > 0 ? '+' : ''}${order.premium}%`
      : order.premium === 0
        ? '0%'
        : '';

  let rateLine = s.marketPrice;
  if (adjustedBtcPrice) {
    rateLine = `${Math.round(adjustedBtcPrice).toLocaleString('en-US')} ${order.fiatCode}`;
    if (premiumStr) rateLine += ` (${premiumStr})`;
  } else if (premiumStr) {
    rateLine = `${s.marketPrice} (${premiumStr})`;
  }

  // Payment methods
  const paymentLine = order.paymentMethods.length > 0 ? order.paymentMethods.join(', ') : s.seeOrder;

  // Maker rating
  let ratingLine = s.newTrader;
  if (order.rating && order.rating.totalReviews > 0) {
    const stars = order.rating.totalRating.toFixed(1);
    const days = computeMakerDays(order.rating, nowMs);
    ratingLine = `⭐ ${stars} (${order.rating.totalReviews} ${s.reviews})`;
    if (days !== null && days > 0) {
      ratingLine += ` · ${days} ${s.days}`;
    }
  }

  const expiry = formatRelativeExpiry(order.expiresAt, nowMs);
  const linkRelays = node?.relays && node.relays.length > 0 ? node.relays : relays;
  const orderUrl =
    orderUrlOverride !== undefined
      ? orderUrlOverride
      : buildOrderUrl(orderLinkTemplate, order, linkRelays);
  const tagHash = `#${order.kind.toUpperCase()}${order.fiatCode}`;

  // WhatsApp text
  const waLines: string[] = [
    `*${sideHeader} — ${nodeLabel}${healthBadge}*`,
    `━━━━━━━━━━━━━━━━━━━━━`,
    `💰 *${s.amount}:* ${amountLine}`,
    `💵 *${s.rate}:* ${rateLine}`,
    `🏦 *${s.payment}:* ${paymentLine}`,
    `🧌 *${s.reputation}:* ${ratingLine}`
  ];

  if (order.cashuMintUrl) {
    waLines.push(`🥜 *${s.escrow}:* Cashu (${order.cashuMintUrl})`);
  }
  if (expiry) {
    waLines.push(`⏳ *${s.expiresIn}:* ${expiry}`);
  }
  if (orderUrl) {
    waLines.push(`🔗 ${orderUrl}`);
  }
  waLines.push(tagHash);

  // Telegram HTML
  const tgLines: string[] = [
    `<b>${escapeHtml(sideHeader)} — ${escapeHtml(nodeLabel)}${escapeHtml(healthBadge)}</b>`,
    `━━━━━━━━━━━━━━━━━━━━━`,
    `💰 <b>${escapeHtml(s.amount)}:</b> ${escapeHtml(amountLine)}`,
    `💵 <b>${escapeHtml(s.rate)}:</b> ${escapeHtml(rateLine)}`,
    `🏦 <b>${escapeHtml(s.payment)}:</b> ${escapeHtml(paymentLine)}`,
    `🧌 <b>${escapeHtml(s.reputation)}:</b> ${escapeHtml(ratingLine)}`
  ];

  if (order.cashuMintUrl) {
    tgLines.push(`🥜 <b>${escapeHtml(s.escrow)}:</b> Cashu (${escapeHtml(order.cashuMintUrl)})`);
  }
  if (expiry) {
    tgLines.push(`⏳ <b>${escapeHtml(s.expiresIn)}:</b> ${escapeHtml(expiry)}`);
  }
  tgLines.push(`<code>${escapeHtml(order.orderId)}</code>  ${escapeHtml(tagHash)}`);

  return {
    whatsappText: waLines.join('\n'),
    telegramHtml: tgLines.join('\n'),
    ctaLabel,
    orderUrl
  };
}
