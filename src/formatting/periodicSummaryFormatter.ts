import {
  AppConfig,
  Language,
  PeriodicSummaryConfig,
  PeriodicSummaryPeriod,
  RouteRule
} from '../config/schema.js';
import { MostroNodeInfo } from '../nostr/types.js';
import {
  formatMonthYear,
  formatPeriodDateRange,
  PeriodWindow
} from '../scheduler/periodWindows.js';
import { resolveAllowedNodes } from '../scheduler/dailySummary.js';
import { PeriodStats } from '../storage/statsRepo.js';
import { selectClosingMessage } from './closingMessages.js';

export interface PeriodicStrings {
  periodName: Record<PeriodicSummaryPeriod, string>;
  periodBadge: Record<PeriodicSummaryPeriod, string>;
  prevPeriodLabel: Record<PeriodicSummaryPeriod, string>;
  totalVolume: string;
  totalTrades: string;
  avgTradeSize: string;
  medianTradeSize: string;
  avgTradesPerDay: string;
  medianPremium: string;
  avgPremium: string;
  completionRate: string;
  fillRate: string;
  nodeUptime: string;
  buySellSplit: string;
  buy: string;
  sell: string;
  volumeTrend: string;
  currencies: string;
  allTimeTitle: string;
  allTimeSince: (monthYear: string) => string;
  tradesWord: (count: number) => string;
  noTrades: string;
  subtitleFallback: string;
}

export const PERIODIC_STRINGS: Record<Language, PeriodicStrings> = {
  EN: {
    periodName: {
      weekly: 'Weekly Trade Summary',
      monthly: 'Monthly Trade Summary',
      quarterly: 'Quarterly Trade Summary'
    },
    periodBadge: {
      weekly: 'WEEKLY REPORT',
      monthly: 'MONTHLY REPORT',
      quarterly: 'QUARTERLY REPORT'
    },
    prevPeriodLabel: {
      weekly: 'vs prev week',
      monthly: 'vs prev month',
      quarterly: 'vs prev quarter'
    },
    totalVolume: 'Total Volume',
    totalTrades: 'Completed Trades',
    avgTradeSize: 'Avg Trade Size',
    medianTradeSize: 'Median Trade Size',
    avgTradesPerDay: 'Avg Trades / Day',
    medianPremium: 'Median Premium',
    avgPremium: 'Avg Premium',
    completionRate: 'Completion Rate',
    fillRate: 'Order Fill Rate',
    nodeUptime: 'Node Uptime',
    buySellSplit: 'Buy / Sell Split',
    buy: 'BUY',
    sell: 'SELL',
    volumeTrend: 'Volume Trend',
    currencies: 'Top Currencies',
    allTimeTitle: 'All-Time Traded',
    allTimeSince: (my) => `since ${my}`,
    tradesWord: (n) => (n === 1 ? 'trade' : 'trades'),
    noTrades: 'No settled trades recorded in this period.',
    subtitleFallback: 'P2P Bitcoin · Lightning over Nostr'
  },
  ES: {
    periodName: {
      weekly: 'Resumen Semanal de Operaciones',
      monthly: 'Resumen Mensual de Operaciones',
      quarterly: 'Resumen Trimestral de Operaciones'
    },
    periodBadge: {
      weekly: 'REPORTE SEMANAL',
      monthly: 'REPORTE MENSUAL',
      quarterly: 'REPORTE TRIMESTRAL'
    },
    prevPeriodLabel: {
      weekly: 'vs sem. ant.',
      monthly: 'vs mes ant.',
      quarterly: 'vs trim. ant.'
    },
    totalVolume: 'Volumen Total',
    totalTrades: 'Operaciones Completadas',
    avgTradeSize: 'Monto Promedio',
    medianTradeSize: 'Monto Mediano',
    avgTradesPerDay: 'Ops. Prom. / Día',
    medianPremium: 'Prima Mediana',
    avgPremium: 'Prima Promedio',
    completionRate: 'Tasa de Éxito',
    fillRate: 'Tasa de Llenado',
    nodeUptime: 'Disponibilidad Nodo',
    buySellSplit: 'Compra / Venta',
    buy: 'COMPRA',
    sell: 'VENTA',
    volumeTrend: 'Tendencia de Volumen',
    currencies: 'Monedas Principales',
    allTimeTitle: 'Volumen Histórico',
    allTimeSince: (my) => `desde ${my}`,
    tradesWord: (n) => (n === 1 ? 'operación' : 'operaciones'),
    noTrades: 'No se registraron operaciones completadas en este período.',
    subtitleFallback: 'Bitcoin P2P · Lightning sobre Nostr'
  }
};

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function formatSatsCompact(sats: number): string {
  const safe = Math.max(0, Math.round(sats || 0));
  if (safe >= 100_000_000) return `${(safe / 100_000_000).toFixed(2)} BTC`;
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(2)}M sats`;
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(1)}K sats`;
  return `${safe.toLocaleString('en-US')} sats`;
}

export function formatBtcEquivalent(sats: number): string {
  const btc = Math.max(0, sats || 0) / 100_000_000;
  if (btc >= 1) return `${btc.toFixed(3)} BTC`;
  if (btc >= 0.01) return `${btc.toFixed(4)} BTC`;
  return `${btc.toFixed(5)} BTC`;
}

export function formatFiatCompact(amount: number, currency: string): string {
  if (!Number.isFinite(amount) || amount <= 0) return '';
  if (amount >= 1_000_000_000) return `${(amount / 1_000_000_000).toFixed(2)}B ${currency}`;
  if (amount >= 1_000_000) return `${(amount / 1_000_000).toFixed(2)}M ${currency}`;
  if (amount >= 10_000) return `${(amount / 1_000).toFixed(1)}K ${currency}`;
  return `${Math.round(amount).toLocaleString('en-US')} ${currency}`;
}

export function formatPremiumSigned(val: number): string {
  const sign = val > 0 ? '+' : '';
  return `${sign}${val.toFixed(1)}%`;
}

export function formatDeltaSigned(val: number): string {
  const arrow = val >= 0 ? '↑' : '↓';
  const sign = val >= 0 ? '+' : '';
  return `${arrow} ${sign}${val.toFixed(1)}%`;
}

/**
 * Resolves which nodes belong to a periodic summary for a given route (or global preview).
 * If a route pins specific nodes, those take precedence (intersected with global selectedNodes).
 * Otherwise, if `periodicSummary.nodeScope === 'specific'` and a `specificNode` is set, that node is used.
 */
export function resolvePeriodicAllowedNodes(
  cfg: AppConfig,
  periodicConfig: PeriodicSummaryConfig,
  route?: RouteRule
): string[] | undefined {
  if (route && route.nodes.length > 0) {
    return resolveAllowedNodes(cfg, route);
  }
  if (periodicConfig.nodeScope === 'specific' && periodicConfig.specificNode.trim()) {
    return [periodicConfig.specificNode.trim().toLowerCase()];
  }
  return resolveAllowedNodes(cfg, route);
}

/**
 * Resolves the single Mostro node in scope (if exactly one node is targeted),
 * used to auto-populate the default title and `kind:0` node icon.
 */
export function resolveScopedSingleNode(
  allowedNodes: string[] | undefined,
  nodesByPubkey: Map<string, MostroNodeInfo>
): MostroNodeInfo | undefined {
  if (allowedNodes && allowedNodes.length === 1) {
    const target = allowedNodes[0].toLowerCase();
    for (const [key, node] of nodesByPubkey.entries()) {
      if (key.toLowerCase() === target) return node;
    }
    return undefined;
  }
  if (allowedNodes === undefined && nodesByPubkey.size === 1) {
    return Array.from(nodesByPubkey.values())[0];
  }
  return undefined;
}

export function resolveBrandingDisplay(
  periodicConfig: PeriodicSummaryConfig,
  singleNode: MostroNodeInfo | undefined,
  language: Language
): { title: string; subtitle: string; footer: string } {
  const s = PERIODIC_STRINGS[language] || PERIODIC_STRINGS.EN;
  const title = periodicConfig.branding.title.trim() || singleNode?.name?.trim() || 'Mostro';
  const subtitle = periodicConfig.branding.subtitle.trim() || s.subtitleFallback;
  const footer = periodicConfig.branding.footer.trim();
  return { title, subtitle, footer };
}

export function buildSamplePeriodStats(
  window: PeriodWindow,
  currencies: string[] = ['PYG', 'USD']
): PeriodStats {
  const curList = currencies.length > 0 ? currencies.slice(0, 3) : ['PYG', 'USD'];
  const multiplier = window.period === 'quarterly' ? 12 : window.period === 'monthly' ? 4 : 1;
  const baseVolumes = [820_000, 1_150_000, 940_000, 1_480_000, 1_920_000, 1_310_000, 1_050_000];
  const baseTrades = [4, 6, 5, 8, 10, 7, 5];

  const chartBuckets = window.chartBuckets.map((b, idx) => {
    const vol = baseVolumes[idx % baseVolumes.length] * multiplier;
    const trades = baseTrades[idx % baseTrades.length] * multiplier;
    return {
      label: b.label,
      startMs: b.startMs,
      endMs: b.endMs,
      volumeSats: vol,
      trades
    };
  });

  const totalVolumeSats = chartBuckets.reduce((sum, b) => sum + b.volumeSats, 0);
  const totalTrades = chartBuckets.reduce((sum, b) => sum + b.trades, 0);
  const buyTrades = Math.round(totalTrades * 0.56);
  const sellTrades = totalTrades - buyTrades;
  const daysInPeriod = Math.max(1, Math.round((window.endMs - window.startMs) / (24 * 60 * 60 * 1000)));
  const averageTradeSats = totalTrades > 0 ? Math.round(totalVolumeSats / totalTrades) : 0;
  const medianTradeSats = Math.round(averageTradeSats * 0.84);

  const weights = curList.length === 1 ? [1] : curList.length === 2 ? [0.68, 0.32] : [0.58, 0.27, 0.15];
  const byCurrency: PeriodStats['settled']['byCurrency'] = {};
  curList.forEach((code, idx) => {
    const w = weights[idx] ?? 0.1;
    const trades = Math.max(1, Math.round(totalTrades * w));
    const vol = Math.round(totalVolumeSats * w);
    byCurrency[code] = {
      trades,
      buyTrades: Math.round(trades * 0.55),
      sellTrades: trades - Math.round(trades * 0.55),
      volumeSats: vol,
      volumeFiat: code === 'PYG' ? Math.round(vol * 7.4) : Math.round((vol / 100_000_000) * 95_000),
      medianPremium: idx === 0 ? 1.8 : 2.3,
      averagePremium: idx === 0 ? 2.0 : 2.5
    };
  });

  const listedCount = Math.round(totalTrades * 1.45);
  const takenCount = Math.round(totalTrades * 1.06);
  const prevVolumeSats = Math.round(totalVolumeSats * 0.85);
  const prevTrades = Math.round(totalTrades * 0.89);

  return {
    startMs: window.startMs,
    endMs: window.endMs,
    daysInPeriod,
    settled: {
      totalTrades,
      buyTrades,
      sellTrades,
      totalVolumeSats,
      averageTradeSats,
      medianTradeSats,
      averageTradesPerDay: totalTrades / daysInPeriod,
      medianPremium: 1.9,
      averagePremium: 2.1,
      buyMedianPremium: 1.5,
      sellMedianPremium: 2.3,
      buyAveragePremium: 1.7,
      sellAveragePremium: 2.5,
      byCurrency
    },
    listedCount,
    takenCount,
    completionRate: Math.round((totalTrades / takenCount) * 1000) / 10,
    fillRate: Math.round((totalTrades / listedCount) * 1000) / 10,
    comparison: {
      prevVolumeSats,
      prevTrades,
      volumeChangePercent: Math.round(((totalVolumeSats - prevVolumeSats) / prevVolumeSats) * 1000) / 10,
      tradesChangePercent: Math.round(((totalTrades - prevTrades) / prevTrades) * 1000) / 10
    },
    chartBuckets,
    nodeHealthPercent: 99.6,
    allTime: {
      totalTrades: totalTrades * 6,
      totalVolumeSats: totalVolumeSats * 6,
      firstTradeMs: window.startMs - 150 * 24 * 60 * 60 * 1000,
      byCurrency: Object.fromEntries(
        Object.entries(byCurrency).map(([code, c]) => [
          code,
          { trades: c.trades * 6, volumeSats: c.volumeSats * 6, volumeFiat: c.volumeFiat * 6 }
        ])
      )
    }
  };
}

function truncateCaption(text: string, maxLen = 1000): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1).trimEnd()}…`;
}

export function formatPeriodicSummary(params: {
  window: PeriodWindow;
  stats: PeriodStats;
  periodicConfig: PeriodicSummaryConfig;
  language: Language;
  singleNode?: MostroNodeInfo;
}): {
  whatsappText: string;
  telegramHtml: string;
  captionText: string;
  captionHtml: string;
} {
  const { window, stats, periodicConfig, language, singleNode } = params;
  const s = PERIODIC_STRINGS[language] || PERIODIC_STRINGS.EN;
  const m = periodicConfig.metrics;
  const branding = resolveBrandingDisplay(periodicConfig, singleNode, language);
  const dateRange = formatPeriodDateRange(window, language);
  const titleLine = `${branding.title} — ${s.periodName[window.period]}`;

  const wa: string[] = [`📊 *${titleLine}*`, `🗓️ ${dateRange}`, `━━━━━━━━━━━━━━━━━`];
  const tg: string[] = [
    `📊 <b>${escapeHtml(titleLine)}</b>`,
    `🗓️ ${escapeHtml(dateRange)}`,
    `━━━━━━━━━━━━━━━━━`
  ];

  const capWa: string[] = [`📊 *${titleLine}*`, `🗓️ ${dateRange}`];
  const capTg: string[] = [`📊 <b>${escapeHtml(titleLine)}</b>`, `🗓️ ${escapeHtml(dateRange)}`];

  if (stats.settled.totalTrades === 0) {
    wa.push(s.noTrades);
    tg.push(escapeHtml(s.noTrades));
    capWa.push(s.noTrades);
    capTg.push(escapeHtml(s.noTrades));
  } else {
    if (m.totalVolume) {
      let delta = '';
      if (m.periodComparison && stats.comparison?.volumeChangePercent !== null && stats.comparison?.volumeChangePercent !== undefined) {
        delta = ` (${formatDeltaSigned(stats.comparison.volumeChangePercent)} ${s.prevPeriodLabel[window.period]})`;
      }
      const volStr = `${formatSatsCompact(stats.settled.totalVolumeSats)} (${formatBtcEquivalent(stats.settled.totalVolumeSats)})${delta}`;
      wa.push(`⚡ *${s.totalVolume}:* ${volStr}`);
      tg.push(`⚡ <b>${escapeHtml(s.totalVolume)}:</b> ${escapeHtml(volStr)}`);
      capWa.push(`⚡ *${s.totalVolume}:* ${formatSatsCompact(stats.settled.totalVolumeSats)}${delta}`);
      capTg.push(`⚡ <b>${escapeHtml(s.totalVolume)}:</b> ${escapeHtml(formatSatsCompact(stats.settled.totalVolumeSats))}${escapeHtml(delta)}`);
    }

    if (m.totalTrades) {
      const split = m.buySellSplit
        ? ` (${stats.settled.buyTrades} ${s.buy} | ${stats.settled.sellTrades} ${s.sell})`
        : '';
      wa.push(`🤝 *${s.totalTrades}:* ${stats.settled.totalTrades}${split}`);
      tg.push(`🤝 <b>${escapeHtml(s.totalTrades)}:</b> ${stats.settled.totalTrades}${escapeHtml(split)}`);
      capWa.push(`🤝 *${s.totalTrades}:* ${stats.settled.totalTrades}`);
      capTg.push(`🤝 <b>${escapeHtml(s.totalTrades)}:</b> ${stats.settled.totalTrades}`);
    }

    if (m.averageTradeAmount && stats.settled.averageTradeSats !== null) {
      const avg = formatSatsCompact(stats.settled.averageTradeSats);
      wa.push(`📏 *${s.avgTradeSize}:* ${avg}`);
      tg.push(`📏 <b>${escapeHtml(s.avgTradeSize)}:</b> ${escapeHtml(avg)}`);
    }

    if (m.medianTradeAmount && stats.settled.medianTradeSats !== null) {
      const med = formatSatsCompact(stats.settled.medianTradeSats);
      wa.push(`📐 *${s.medianTradeSize}:* ${med}`);
      tg.push(`📐 <b>${escapeHtml(s.medianTradeSize)}:</b> ${escapeHtml(med)}`);
    }

    if (m.averageTradesPerDay) {
      const perDay = stats.settled.averageTradesPerDay.toFixed(1);
      wa.push(`📆 *${s.avgTradesPerDay}:* ${perDay}`);
      tg.push(`📆 <b>${escapeHtml(s.avgTradesPerDay)}:</b> ${escapeHtml(perDay)}`);
    }

    if (m.averagePremium) {
      const useMedian = periodicConfig.premiumStat !== 'average';
      const overall = useMedian ? stats.settled.medianPremium : stats.settled.averagePremium;
      const buyP = useMedian ? stats.settled.buyMedianPremium : stats.settled.buyAveragePremium;
      const sellP = useMedian ? stats.settled.sellMedianPremium : stats.settled.sellAveragePremium;
      const label = useMedian ? s.medianPremium : s.avgPremium;
      if (overall !== null) {
        const parts: string[] = [];
        if (buyP !== null) parts.push(`${formatPremiumSigned(buyP)} ${s.buy}`);
        if (sellP !== null) parts.push(`${formatPremiumSigned(sellP)} ${s.sell}`);
        const detail = parts.length > 0 ? ` (${parts.join(' / ')})` : '';
        wa.push(`🏷️ *${label}:* ${formatPremiumSigned(overall)}${detail}`);
        tg.push(`🏷️ <b>${escapeHtml(label)}:</b> ${escapeHtml(formatPremiumSigned(overall))}${escapeHtml(detail)}`);
      }
    }

    if (m.completionRate && stats.completionRate !== null) {
      wa.push(`✅ *${s.completionRate}:* ${stats.completionRate.toFixed(1)}%`);
      tg.push(`✅ <b>${escapeHtml(s.completionRate)}:</b> ${stats.completionRate.toFixed(1)}%`);
    }

    if (m.fillRate && stats.fillRate !== null) {
      wa.push(`🎯 *${s.fillRate}:* ${stats.fillRate.toFixed(1)}%`);
      tg.push(`🎯 <b>${escapeHtml(s.fillRate)}:</b> ${stats.fillRate.toFixed(1)}%`);
    }

    if (m.nodeHealth && stats.nodeHealthPercent !== null) {
      wa.push(`🧌 *${s.nodeUptime}:* ${stats.nodeHealthPercent.toFixed(1)}%`);
      tg.push(`🧌 <b>${escapeHtml(s.nodeUptime)}:</b> ${stats.nodeHealthPercent.toFixed(1)}%`);
    }

    const topCurrencies = Object.entries(stats.settled.byCurrency)
      .sort((a, b) => b[1].volumeSats - a[1].volumeSats || b[1].trades - a[1].trades)
      .slice(0, periodicConfig.maxCurrencies);

    if (topCurrencies.length > 0) {
      wa.push('');
      tg.push('');
      wa.push(`💱 *${s.currencies}*`);
      tg.push(`💱 <b>${escapeHtml(s.currencies)}</b>`);
      for (const [code, c] of topCurrencies) {
        const fiatPart = c.volumeFiat > 0 ? ` (~${formatFiatCompact(c.volumeFiat, code)})` : '';
        wa.push(`• *${code}:* ${formatSatsCompact(c.volumeSats)}${fiatPart} · ${c.trades} ${s.tradesWord(c.trades)}`);
        tg.push(
          `• <b>${escapeHtml(code)}:</b> ${escapeHtml(formatSatsCompact(c.volumeSats))}${escapeHtml(fiatPart)} · ${c.trades} ${escapeHtml(s.tradesWord(c.trades))}`
        );
      }
    }
  }

  if (m.allTimeVolume && stats.allTime.totalTrades > 0) {
    const sincePart = stats.allTime.firstTradeMs
      ? ` (${s.allTimeSince(formatMonthYear(stats.allTime.firstTradeMs, language, periodicConfig.timezone))})`
      : '';
    const lineVal = `${formatSatsCompact(stats.allTime.totalVolumeSats)} · ${stats.allTime.totalTrades.toLocaleString('en-US')} ${s.tradesWord(stats.allTime.totalTrades)}${sincePart}`;
    wa.push('');
    tg.push('');
    wa.push(`🏆 *${s.allTimeTitle}:* ${lineVal}`);
    tg.push(`🏆 <b>${escapeHtml(s.allTimeTitle)}:</b> ${escapeHtml(lineVal)}`);
    capWa.push(`🏆 *${s.allTimeTitle}:* ${formatSatsCompact(stats.allTime.totalVolumeSats)}${sincePart}`);
    capTg.push(`🏆 <b>${escapeHtml(s.allTimeTitle)}:</b> ${escapeHtml(formatSatsCompact(stats.allTime.totalVolumeSats))}${escapeHtml(sincePart)}`);
  }

  const closing = selectClosingMessage(periodicConfig);
  if (closing) {
    wa.push('', closing);
    tg.push('', escapeHtml(closing));
    capWa.push('', closing);
    capTg.push('', escapeHtml(closing));
  }

  return {
    whatsappText: wa.join('\n').trim(),
    telegramHtml: tg.join('\n').trim(),
    captionText: truncateCaption(capWa.join('\n').trim(), 1000),
    captionHtml: truncateCaption(capTg.join('\n').trim(), 1000)
  };
}
