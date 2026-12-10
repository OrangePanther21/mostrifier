import { DailySummaryConfig, Language, PremiumSource } from '../config/schema.js';
import { MostroNodeInfo } from '../nostr/types.js';
import { CurrencyPriceData } from '../pricing/priceService.js';
import { CurrencyStats24h, Stats24h } from '../storage/statsRepo.js';
import { selectClosingMessage } from './closingMessages.js';

const STRINGS: Record<
  Language,
  {
    dailySummary: string;
    btcPrice: string;
    offers: string;
    total: string;
    buy: string;
    sell: string;
    volume: string;
    medianPremium: string;
    premiumSettled: string;
    premiumListed: string;
    nodeHealth: string;
    priceUnavailable: string;
    moreCurrencies: (count: number, orders: number) => string;
  }
> = {
  EN: {
    dailySummary: 'Mostro Daily Summary',
    btcPrice: 'BTC Price',
    offers: 'Orders',
    total: 'Total',
    buy: 'BUY',
    sell: 'SELL',
    volume: 'Volume',
    medianPremium: 'Median Premium',
    premiumSettled: 'settled',
    premiumListed: 'listed',
    nodeHealth: 'Mostro Node Health',
    priceUnavailable: 'Price unavailable',
    moreCurrencies: (count, orders) =>
      `+${count} more ${count === 1 ? 'currency' : 'currencies'} (${orders} ${orders === 1 ? 'order' : 'orders'})`
  },
  ES: {
    dailySummary: 'Resumen Diario Mostro',
    btcPrice: 'Precio BTC',
    offers: 'Órdenes',
    total: 'Total',
    buy: 'COMPRA',
    sell: 'VENTA',
    volume: 'Volumen',
    medianPremium: 'Prima Mediana',
    premiumSettled: 'completadas',
    premiumListed: 'publicadas',
    nodeHealth: 'Salud de Nodos Mostro',
    priceUnavailable: 'Precio no disponible',
    moreCurrencies: (count, orders) =>
      `+${count} ${count === 1 ? 'moneda más' : 'monedas más'} (${orders} ${orders === 1 ? 'orden' : 'órdenes'})`
  }
};

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function getHealthEmoji(percent: number): string {
  if (percent >= 95) return '✅';
  if (percent >= 60) return '⚠️';
  if (percent >= 20) return '❌';
  return '☠️';
}

function formatSats(sats: number): string {
  if (sats >= 1_000_000) return `${(sats / 1_000_000).toFixed(2)}M sats`;
  if (sats >= 1_000) return `${(sats / 1_000).toFixed(1)}K sats`;
  return `${Math.round(sats)} sats`;
}

function resolveCurrencyPremiums(
  cStats: CurrencyStats24h,
  source: PremiumSource
): { buyAvg: number | null; sellAvg: number | null; basis: 'settled' | 'listed' } {
  const completedBuy = cStats.completedPremiums?.buy.median ?? null;
  const completedSell = cStats.completedPremiums?.sell.median ?? null;
  const hasCompleted = completedBuy !== null || completedSell !== null;

  if (source === 'completed_only') {
    return { buyAvg: completedBuy, sellAvg: completedSell, basis: 'settled' };
  }
  if (source === 'completed_fallback' && hasCompleted) {
    return { buyAvg: completedBuy, sellAvg: completedSell, basis: 'settled' };
  }
  return {
    buyAvg: cStats.premiums.buy.median,
    sellAvg: cStats.premiums.sell.median,
    basis: 'listed'
  };
}

export function selectTopCurrencies(
  candidateCurrencies: string[],
  stats: Stats24h,
  maxCurrencies: number
): { displayed: string[]; omittedCount: number; omittedOrders: number } {
  const limit = Math.max(1, maxCurrencies);
  const pool = (
    candidateCurrencies.length > 0
      ? Array.from(new Set(candidateCurrencies.map((c) => c.toUpperCase())))
      : Object.keys(stats.offersByCurrency)
  ).slice(0, 100);
  const originalPositions = new Map(pool.map((code, index) => [code, index]));

  // Rank currencies with 24h activity first (by volume desc, then order count desc), preserving order for zero-activity ties
  const ranked = [...pool].sort((a, b) => {
    const sa = stats.offersByCurrency[a];
    const sb = stats.offersByCurrency[b];
    const volA = sa?.totalVolumeSats || 0;
    const volB = sb?.totalVolumeSats || 0;
    if (volA !== volB) return volB - volA;
    const countA = (sa?.buyCount || 0) + (sa?.sellCount || 0);
    const countB = (sb?.buyCount || 0) + (sb?.sellCount || 0);
    if (countA !== countB) return countB - countA;
    return (originalPositions.get(a) || 0) - (originalPositions.get(b) || 0);
  });

  const displayed = ranked.slice(0, limit);
  const omitted = ranked.slice(limit).filter((code) => {
    const st = stats.offersByCurrency[code];
    return st && st.buyCount + st.sellCount > 0;
  });

  const omittedOrders = omitted.reduce((sum, code) => {
    const st = stats.offersByCurrency[code];
    return sum + (st ? st.buyCount + st.sellCount : 0);
  }, 0);

  return { displayed, omittedCount: omitted.length, omittedOrders };
}

export function formatDailySummary(params: {
  stats: Stats24h;
  prices: CurrencyPriceData[];
  currencies: string[];
  nodesByPubkey: Map<string, MostroNodeInfo>;
  summaryConfig: DailySummaryConfig;
  language: Language;
  now?: Date;
}): { whatsappText: string; telegramHtml: string } {
  const { stats, prices, currencies, nodesByPubkey, summaryConfig, language, now = new Date() } = params;
  const s = STRINGS[language] || STRINGS.EN;
  const sections = summaryConfig.sections;
  const maxCurrencies = summaryConfig.maxCurrencies ?? 3;
  const { displayed: displayedCurrencies, omittedCount, omittedOrders } = selectTopCurrencies(
    currencies,
    stats,
    maxCurrencies
  );
  const displayedSet = new Set(displayedCurrencies);

  const dateStr = now.toLocaleDateString(language === 'ES' ? 'es-ES' : 'en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  });

  const wa: string[] = [`📊 *${s.dailySummary} — ${dateStr}*`, `━━━━━━━━━━━━━━━━━`];
  const tg: string[] = [`📊 <b>${escapeHtml(s.dailySummary)} — ${escapeHtml(dateStr)}</b>`, `━━━━━━━━━━━━━━━━━`];

  if (sections.btcPrice) {
    wa.push(`💰 *${s.btcPrice}*`);
    tg.push(`💰 <b>${escapeHtml(s.btcPrice)}</b>`);
    let hasPrices = false;
    const filteredPrices =
      displayedSet.size > 0
        ? prices.filter((p) => displayedSet.has(p.currency.toUpperCase())).slice(0, maxCurrencies)
        : prices.slice(0, maxCurrencies);

    for (const p of filteredPrices) {
      if (p.price && p.price > 0) {
        hasPrices = true;
        const priceFormatted = Math.round(p.price).toLocaleString('en-US');
        let move = '';
        if (sections.priceMovement && p.change24h !== null && Number.isFinite(p.change24h)) {
          const sign = p.change24h >= 0 ? '+' : '';
          move = ` (${sign}${p.change24h.toFixed(1)}% 24h)`;
        }
        wa.push(`*${p.currency}:* ${priceFormatted}${move}`);
        tg.push(`<b>${escapeHtml(p.currency)}:</b> ${escapeHtml(priceFormatted)}${escapeHtml(move)}`);
      }
    }
    if (!hasPrices) {
      wa.push(s.priceUnavailable);
      tg.push(escapeHtml(s.priceUnavailable));
    }
    wa.push('');
    tg.push('');
  }

  if (sections.offerStats) {
    for (const code of displayedCurrencies) {
      const cStats = stats.offersByCurrency[code];
      if (!cStats || cStats.buyCount + cStats.sellCount === 0) continue;

      wa.push(`📈 *${s.offers} ${code} (24h)*`);
      tg.push(`📈 <b>${escapeHtml(s.offers)} ${escapeHtml(code)} (24h)</b>`);

      if (sections.offerCount) {
        const total = cStats.buyCount + cStats.sellCount;
        wa.push(`*${s.total}:* ${total} (${cStats.buyCount} ${s.buy} | ${cStats.sellCount} ${s.sell})`);
        tg.push(`<b>${escapeHtml(s.total)}:</b> ${total} (${cStats.buyCount} ${s.buy} | ${cStats.sellCount} ${s.sell})`);
        if (cStats.totalVolumeSats > 0) {
          wa.push(`*${s.volume}:* ${formatSats(cStats.totalVolumeSats)}`);
          tg.push(`<b>${escapeHtml(s.volume)}:</b> ${escapeHtml(formatSats(cStats.totalVolumeSats))}`);
        }
      }

      if (sections.premiumAnalysis) {
        const premiumSource: PremiumSource = summaryConfig.premiumSource ?? 'completed_fallback';
        const { buyAvg, sellAvg, basis } = resolveCurrencyPremiums(cStats, premiumSource);
        if (buyAvg !== null || sellAvg !== null) {
          const parts: string[] = [];
          if (buyAvg !== null) parts.push(`${buyAvg >= 0 ? '+' : ''}${buyAvg.toFixed(1)}% (${s.buy})`);
          if (sellAvg !== null) parts.push(`${sellAvg >= 0 ? '+' : ''}${sellAvg.toFixed(1)}% (${s.sell})`);
          const basisTag = basis === 'settled' ? s.premiumSettled : s.premiumListed;
          const label = `${s.medianPremium} (${basisTag})`;
          wa.push(`*${label}:* ${parts.join(' / ')}`);
          tg.push(`<b>${escapeHtml(label)}:</b> ${escapeHtml(parts.join(' / '))}`);
        }
      }

      wa.push('');
      tg.push('');
    }

    if (omittedCount > 0) {
      const moreLine = s.moreCurrencies(omittedCount, omittedOrders);
      wa.push(`_${moreLine}_`);
      tg.push(`<i>${escapeHtml(moreLine)}</i>`);
      wa.push('');
      tg.push('');
    }
  }

  if (sections.nodeHealth && stats.nodesSorted.length > 0) {
    wa.push(`🧌 *${s.nodeHealth}*`);
    tg.push(`🧌 <b>${escapeHtml(s.nodeHealth)}</b>`);

    const topNodes = stats.nodesSorted.slice(0, 10);
    topNodes.forEach((nodeStat, idx) => {
      const info = nodesByPubkey.get(nodeStat.pubkey);
      const name = info?.name || `${info?.npub?.slice(0, 12) || nodeStat.pubkey.slice(0, 10)}…`;
      const emoji = getHealthEmoji(nodeStat.healthPercent);

      const volParts: string[] = [];
      const filterCurrencies =
        displayedCurrencies.length > 0
          ? displayedCurrencies
          : Object.keys(nodeStat.volumeByCurrency).slice(0, maxCurrencies);
      for (const cur of filterCurrencies) {
        const v = nodeStat.volumeByCurrency[cur];
        if (v && v > 0) volParts.push(`${cur}: ${formatSats(v)}`);
      }
      const volSuffix = volParts.length > 0 ? ` (${volParts.join(' | ')} 💧)` : '';

      wa.push(`*${idx + 1}. ${name}:* ${nodeStat.healthPercent}% ${emoji}${volSuffix}`);
      tg.push(`<b>${idx + 1}. ${escapeHtml(name)}:</b> ${nodeStat.healthPercent}% ${emoji}${escapeHtml(volSuffix)}`);
    });

    wa.push('');
    tg.push('');
  }

  const closing = selectClosingMessage(summaryConfig);
  if (closing) {
    wa.push(closing);
    tg.push(escapeHtml(closing));
  }

  return {
    whatsappText: wa.join('\n').trim(),
    telegramHtml: tg.join('\n').trim()
  };
}
