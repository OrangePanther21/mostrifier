import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';
import UPNG from 'upng-js';
import { PeriodicSummaryTheme } from '../config/schema.js';
import { DashboardStats } from '../storage/statsRepo.js';
import {
  formatBtcEquivalent,
  formatDeltaSigned,
  formatFiatCompact,
  formatPremiumSigned,
  formatSatsCompact
} from './periodicSummaryFormatter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const STATS_CARD_WIDTH = 1200;
export const STATS_CARD_HEIGHT = 760;

export interface RenderStatsCardParams {
  stats: DashboardStats;
  rangeLabel: string;
  scopeLabel: string;
  theme: PeriodicSummaryTheme;
  liveBtcPrice: number | null;
}

export interface RenderedStatsCard {
  buffer: Buffer;
  width: number;
  height: number;
  bytes: number;
  svg: string;
}

interface CardPalette {
  bg: string;
  border: string;
  surface: string;
  surfaceBorder: string;
  inset: string;
  textPrimary: string;
  textStrong: string;
  textMuted: string;
  textSecondary: string;
  lime: string;
  limeText: string;
  limeBg: string;
  orange: string;
  orangeText: string;
  sell: string;
  sellBg: string;
  cyan: string;
  yellow: string;
  barEmpty: string;
  gridLine: string;
}

const DARK_PALETTE: CardPalette = {
  bg: '#12161F',
  border: '#232D42',
  surface: '#1A2030',
  surfaceBorder: '#283247',
  inset: '#141925',
  textPrimary: '#EEF1F6',
  textStrong: '#D6DCE8',
  textMuted: '#9AA6BC',
  textSecondary: '#8B97AD',
  lime: '#92D64F',
  limeText: '#92D64F',
  limeBg: '#1E2D22',
  orange: '#F7931A',
  orangeText: '#F7931A',
  sell: '#FF8B8B',
  sellBg: '#321E24',
  cyan: '#58C4DC',
  yellow: '#F2D14B',
  barEmpty: '#263044',
  gridLine: '#232C3F'
};

const LIGHT_PALETTE: CardPalette = {
  bg: '#F4F6F4',
  border: '#DCE2DB',
  surface: '#FFFFFF',
  surfaceBorder: '#DFE5DE',
  inset: '#F0F3EF',
  textPrimary: '#12161F',
  textStrong: '#2A303C',
  textMuted: '#4A5364',
  textSecondary: '#5A6474',
  lime: '#7EC33B',
  limeText: '#3E6B1C',
  limeBg: '#E8F4DC',
  orange: '#E07B0A',
  orangeText: '#C96A04',
  sell: '#D94848',
  sellBg: '#FDECEC',
  cyan: '#1B8DA6',
  yellow: '#B58900',
  barEmpty: '#E3E8E2',
  gridLine: '#E6EBE5'
};

const DAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function truncateText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function resolveFontFiles(): string[] {
  const candidates = [
    path.join(__dirname, 'fonts', 'Outfit-Regular.ttf'),
    path.join(__dirname, 'fonts', 'Outfit-SemiBold.ttf'),
    path.join(__dirname, 'fonts', 'Outfit-Bold.ttf')
  ];
  return candidates.filter((file) => fs.existsSync(file));
}

function formatPriceShort(price: number, currency: string): string {
  if (price >= 1_000_000) return `${(price / 1_000_000).toFixed(2)}M ${currency}`;
  if (price >= 10_000) return `${Math.round(price).toLocaleString('en-US')} ${currency}`;
  return `${price.toLocaleString('en-US', { maximumFractionDigits: 1 })} ${currency}`;
}

function formatPremOpt(val: number | null): string {
  return val !== null && Number.isFinite(val) ? formatPremiumSigned(val) : '—';
}

export function buildStatsCardSvg(params: RenderStatsCardParams): string {
  const { stats, rangeLabel, scopeLabel, theme, liveBtcPrice } = params;
  const p = theme === 'light' ? LIGHT_PALETTE : DARK_PALETTE;
  const W = STATS_CARD_WIDTH;
  const H = STATS_CARD_HEIGHT;
  const PAD = 36;
  const INNER_W = W - PAD * 2;

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`,
    '<defs>',
    `<linearGradient id="accent" x1="0" y1="0" x2="1" y2="0">`,
    `<stop offset="0%" stop-color="${p.lime}"/>`,
    `<stop offset="60%" stop-color="${p.cyan}"/>`,
    `<stop offset="100%" stop-color="${p.orange}"/>`,
    '</linearGradient>',
    `<linearGradient id="barGrad" x1="0" y1="0" x2="0" y2="1">`,
    `<stop offset="0%" stop-color="${p.lime}"/>`,
    `<stop offset="100%" stop-color="${p.lime}" stop-opacity="0.55"/>`,
    '</linearGradient>',
    '</defs>',
    `<rect x="0" y="0" width="${W}" height="${H}" rx="22" fill="${p.bg}"/>`,
    `<rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="21" fill="none" stroke="${p.border}" stroke-width="2"/>`,
    `<rect x="${PAD}" y="22" width="${INNER_W}" height="4" rx="2" fill="url(#accent)"/>`
  );

  // Header
  const headerY = 66;
  parts.push(
    `<text x="${PAD}" y="${headerY}" font-family="Outfit" font-weight="700" font-size="28" fill="${p.textPrimary}">Mostrifier Analytics</text>`,
    `<text x="${PAD}" y="${headerY + 26}" font-family="Outfit" font-weight="500" font-size="14.5" fill="${p.textMuted}">${escapeXml(truncateText(`${scopeLabel} · ${rangeLabel} (${stats.timezone})`, 82))}</text>`
  );

  if (liveBtcPrice !== null && liveBtcPrice > 0) {
    const badgeText = `BTC ${formatPriceShort(liveBtcPrice, stats.priceCurrency)}`;
    const badgeW = Math.max(150, badgeText.length * 8.6 + 28);
    parts.push(
      `<rect x="${W - PAD - badgeW}" y="42" width="${badgeW}" height="34" rx="17" fill="${p.surface}" stroke="${p.orange}" stroke-opacity="0.6" stroke-width="1.2"/>`,
      `<text x="${W - PAD - badgeW / 2}" y="64" text-anchor="middle" font-family="Outfit" font-weight="700" font-size="13.5" fill="${p.orangeText}">${escapeXml(badgeText)}</text>`
    );
  }

  // KPI strip (4 cards)
  const kpiY = 112;
  const kpiH = 104;
  const kpiGap = 14;
  const kpiW = (INNER_W - kpiGap * 3) / 4;

  const volDelta = stats.comparison?.volumeChangePercent ?? null;
  const tradesDelta = stats.comparison?.tradesChangePercent ?? null;
  const topCurrencies = Object.entries(stats.settled.byCurrency).sort((a, b) => b[1].volumeSats - a[1].volumeSats);
  const volSub =
    topCurrencies.length === 1 && topCurrencies[0][1].volumeFiat > 0
      ? `${formatBtcEquivalent(stats.settled.totalVolumeSats)} · ${formatFiatCompact(topCurrencies[0][1].volumeFiat, topCurrencies[0][0])}`
      : formatBtcEquivalent(stats.settled.totalVolumeSats);

  const kpis = [
    {
      label: 'SETTLED VOLUME',
      value: formatSatsCompact(stats.settled.totalVolumeSats),
      sub: volSub,
      delta: volDelta,
      accent: p.limeText
    },
    {
      label: 'SETTLED TRADES',
      value: stats.settled.totalTrades.toLocaleString('en-US'),
      sub: `${stats.settled.buyTrades} Buy · ${stats.settled.sellTrades} Sell`,
      delta: tradesDelta,
      accent: p.textPrimary
    },
    {
      label: 'MEDIAN PREMIUM',
      value: formatPremOpt(stats.settled.medianPremium),
      sub: `Buy ${formatPremOpt(stats.settled.buyMedianPremium)} · Sell ${formatPremOpt(stats.settled.sellMedianPremium)}`,
      delta: null,
      accent: p.cyan
    },
    {
      label: 'COMPLETION / FILL',
      value: stats.completionRate !== null ? `${stats.completionRate.toFixed(1)}%` : '—',
      sub: `Fill ${stats.fillRate !== null ? `${stats.fillRate.toFixed(1)}%` : '—'} · ${stats.listedCount} listed`,
      delta: null,
      accent: p.yellow
    }
  ];

  kpis.forEach((k, idx) => {
    const x = PAD + idx * (kpiW + kpiGap);
    parts.push(
      `<rect x="${x}" y="${kpiY}" width="${kpiW}" height="${kpiH}" rx="14" fill="${p.surface}" stroke="${p.surfaceBorder}" stroke-width="1"/>`,
      `<text x="${x + 18}" y="${kpiY + 26}" font-family="Outfit" font-weight="600" font-size="11.5" letter-spacing="0.8" fill="${p.textSecondary}">${escapeXml(k.label)}</text>`,
      `<text x="${x + 18}" y="${kpiY + 62}" font-family="Outfit" font-weight="700" font-size="27" fill="${k.accent}">${escapeXml(k.value)}</text>`,
      `<text x="${x + 18}" y="${kpiY + 86}" font-family="Outfit" font-weight="400" font-size="12.5" fill="${p.textMuted}">${escapeXml(truncateText(k.sub, 32))}</text>`
    );
    if (k.delta !== null && Number.isFinite(k.delta)) {
      const positive = k.delta >= 0;
      const dText = formatDeltaSigned(k.delta);
      const pillW = Math.max(58, dText.length * 7.6 + 16);
      parts.push(
        `<rect x="${x + kpiW - pillW - 14}" y="${kpiY + 14}" width="${pillW}" height="22" rx="11" fill="${positive ? p.limeBg : p.sellBg}"/>`,
        `<text x="${x + kpiW - pillW / 2 - 14}" y="${kpiY + 29}" text-anchor="middle" font-family="Outfit" font-weight="700" font-size="11.5" fill="${positive ? p.limeText : p.sell}">${escapeXml(dText)}</text>`
      );
    }
  });

  // Main row: Left = Volume + BTC Price Overlay Chart, Right = Busiest Hours Heatmap
  const mainY = kpiY + kpiH + 16;
  const mainH = 330;
  const leftW = Math.round(INNER_W * 0.57);
  const rightW = INNER_W - leftW - 16;
  const rightX = PAD + leftW + 16;

  // Left panel: Volume + BTC price overlay
  parts.push(
    `<rect x="${PAD}" y="${mainY}" width="${leftW}" height="${mainH}" rx="14" fill="${p.surface}" stroke="${p.surfaceBorder}" stroke-width="1"/>`,
    `<text x="${PAD + 20}" y="${mainY + 28}" font-family="Outfit" font-weight="700" font-size="14" fill="${p.textPrimary}">Volume &amp; BTC Price (${escapeXml(stats.priceCurrency)})</text>`
  );

  const buckets = stats.timeline;
  const plotX = PAD + 22;
  const plotY = mainY + 50;
  const plotW = leftW - 44;
  const plotH = mainH - 92;
  const maxVol = Math.max(1, ...buckets.map((b) => b.volumeSats));

  // Horizontal grid lines
  for (let i = 0; i <= 3; i++) {
    const gy = plotY + (plotH * i) / 3;
    parts.push(`<line x1="${plotX}" y1="${gy}" x2="${plotX + plotW}" y2="${gy}" stroke="${p.gridLine}" stroke-width="1"/>`);
  }

  if (buckets.length > 0) {
    const step = plotW / buckets.length;
    const barW = Math.max(4, Math.min(30, step * 0.68));
    const labelEvery = Math.max(1, Math.ceil(buckets.length / 7));

    buckets.forEach((b, i) => {
      const cx = plotX + i * step + step / 2;
      const ratio = b.volumeSats / maxVol;
      const bh = b.volumeSats > 0 ? Math.max(4, Math.round(ratio * plotH)) : 2;
      const by = plotY + plotH - bh;
      parts.push(
        `<rect x="${(cx - barW / 2).toFixed(1)}" y="${by}" width="${barW.toFixed(1)}" height="${bh}" rx="3" fill="${b.volumeSats > 0 ? 'url(#barGrad)' : p.barEmpty}"/>`
      );
      if (i % labelEvery === 0 || i === buckets.length - 1) {
        parts.push(
          `<text x="${cx.toFixed(1)}" y="${plotY + plotH + 20}" text-anchor="middle" font-family="Outfit" font-weight="500" font-size="10.5" fill="${p.textSecondary}">${escapeXml(b.label)}</text>`
        );
      }
    });

    // BTC price overlay polyline
    const pricePoints = buckets
      .map((b, i) => (b.btcPrice !== null ? { i, price: b.btcPrice } : null))
      .filter((pt): pt is { i: number; price: number } => pt !== null);

    if (pricePoints.length >= 2) {
      const prices = pricePoints.map((pt) => pt.price);
      const rawMinP = Math.min(...prices);
      const rawMaxP = Math.max(...prices);
      const minSpan = Math.max(rawMaxP * 0.015, 1);
      const rawSpan = rawMaxP - rawMinP;
      const padHalf = rawSpan < minSpan ? (minSpan - rawSpan) / 2 : 0;
      const minP = Math.max(0, rawMinP - padHalf);
      const spanP = Math.max(rawSpan, minSpan);
      const polyPts = pricePoints
        .map((pt) => {
          const cx = plotX + pt.i * step + step / 2;
          const py = plotY + plotH - ((pt.price - minP) / spanP) * (plotH - 16) - 8;
          return `${cx.toFixed(1)},${py.toFixed(1)}`;
        })
        .join(' ');
      parts.push(
        `<polyline fill="none" stroke="${p.orange}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" points="${polyPts}"/>`
      );
      const last = pricePoints[pricePoints.length - 1];
      const lastX = plotX + last.i * step + step / 2;
      const lastY = plotY + plotH - ((last.price - minP) / spanP) * (plotH - 16) - 8;
      parts.push(
        `<circle cx="${lastX.toFixed(1)}" cy="${lastY.toFixed(1)}" r="4" fill="${p.orange}"/>`,
        `<text x="${PAD + leftW - 20}" y="${mainY + 28}" text-anchor="end" font-family="Outfit" font-weight="600" font-size="12" fill="${p.orangeText}">— BTC Price (${escapeXml(stats.priceSource)})</text>`
      );
    }
  }

  // Right panel: Hourly Activity Heatmap (7x24)
  parts.push(
    `<rect x="${rightX}" y="${mainY}" width="${rightW}" height="${mainH}" rx="14" fill="${p.surface}" stroke="${p.surfaceBorder}" stroke-width="1"/>`,
    `<text x="${rightX + 20}" y="${mainY + 28}" font-family="Outfit" font-weight="700" font-size="14" fill="${p.textPrimary}">Hourly Activity Heatmap</text>`
  );
  const peakText =
    stats.heatmap.peakHour !== null
      ? `Peak ${String(stats.heatmap.peakHour.hour).padStart(2, '0')}:00${stats.heatmap.peakDayOfWeek !== null ? ` · ${DAY_LABELS[stats.heatmap.peakDayOfWeek]}` : ''}`
      : 'No activity yet';
  parts.push(
    `<text x="${rightX + rightW - 20}" y="${mainY + 28}" text-anchor="end" font-family="Outfit" font-weight="600" font-size="12" fill="${p.limeText}">${escapeXml(peakText)}</text>`
  );

  const hmLabelW = 34;
  const hmX = rightX + 18 + hmLabelW;
  const hmY = mainY + 52;
  const hmW = rightW - 36 - hmLabelW;
  const hmH = mainH - 96;
  const cellGap = 3;
  const cellW = (hmW - cellGap * 23) / 24;
  const cellH = (hmH - cellGap * 6) / 7;
  const useTrades = stats.settled.totalTrades > 0;
  const hmMax = Math.max(1, useTrades ? stats.heatmap.maxCellTrades : stats.heatmap.maxCellListed);

  for (let d = 0; d < 7; d++) {
    const cy = hmY + d * (cellH + cellGap);
    parts.push(
      `<text x="${hmX - 8}" y="${(cy + cellH * 0.68).toFixed(1)}" text-anchor="end" font-family="Outfit" font-weight="500" font-size="11" fill="${p.textSecondary}">${DAY_LABELS[d]}</text>`
    );
    for (let h = 0; h < 24; h++) {
      const cell = stats.heatmap.cells[d * 24 + h];
      const val = useTrades ? cell.trades : cell.listed;
      const intensity = val > 0 ? Math.max(0.22, Math.min(1, val / hmMax)) : 0;
      const cx = hmX + h * (cellW + cellGap);
      parts.push(
        `<rect x="${cx.toFixed(1)}" y="${cy.toFixed(1)}" width="${cellW.toFixed(1)}" height="${cellH.toFixed(1)}" rx="3" fill="${intensity > 0 ? p.lime : p.barEmpty}" fill-opacity="${intensity > 0 ? intensity.toFixed(2) : '1'}"/>`
      );
    }
  }
  for (const h of [0, 6, 12, 18, 23]) {
    const cx = hmX + h * (cellW + cellGap) + cellW / 2;
    parts.push(
      `<text x="${cx.toFixed(1)}" y="${hmY + hmH + 18}" text-anchor="middle" font-family="Outfit" font-weight="500" font-size="10.5" fill="${p.textSecondary}">${String(h).padStart(2, '0')}h</text>`
    );
  }

  // Bottom strip: Top currencies + All-time summary
  const botY = mainY + mainH + 16;
  const botH = 122;
  parts.push(
    `<rect x="${PAD}" y="${botY}" width="${INNER_W}" height="${botH}" rx="14" fill="${p.surface}" stroke="${p.surfaceBorder}" stroke-width="1"/>`
  );

  // Left half of bottom strip: top currencies
  parts.push(
    `<text x="${PAD + 20}" y="${botY + 26}" font-family="Outfit" font-weight="700" font-size="13" letter-spacing="0.6" fill="${p.textSecondary}">TOP CURRENCIES</text>`
  );
  const shownCurrencies = topCurrencies.slice(0, 4);
  if (shownCurrencies.length === 0) {
    parts.push(
      `<text x="${PAD + 20}" y="${botY + 66}" font-family="Outfit" font-weight="500" font-size="14" fill="${p.textMuted}">No settled trades in selected range</text>`
    );
  } else {
    const cColW = (INNER_W * 0.62) / shownCurrencies.length;
    shownCurrencies.forEach(([code, data], idx) => {
      const cx = PAD + 20 + idx * cColW;
      parts.push(
        `<text x="${cx}" y="${botY + 56}" font-family="Outfit" font-weight="700" font-size="17" fill="${p.textPrimary}">${escapeXml(code)}</text>`,
        `<text x="${cx}" y="${botY + 78}" font-family="Outfit" font-weight="600" font-size="14" fill="${p.limeText}">${escapeXml(formatSatsCompact(data.volumeSats))}</text>`,
        `<text x="${cx}" y="${botY + 98}" font-family="Outfit" font-weight="400" font-size="12" fill="${p.textMuted}">${escapeXml(`${data.trades} trades · ${formatPremOpt(data.medianPremium)}`)}</text>`
      );
    });
  }

  // Right side of bottom strip: All-time totals
  const dividerX = PAD + Math.round(INNER_W * 0.66);
  parts.push(
    `<line x1="${dividerX}" y1="${botY + 18}" x2="${dividerX}" y2="${botY + botH - 18}" stroke="${p.surfaceBorder}" stroke-width="1"/>`,
    `<text x="${dividerX + 24}" y="${botY + 28}" font-family="Outfit" font-weight="700" font-size="12.5" letter-spacing="0.6" fill="${p.textSecondary}">ALL-TIME CUMULATIVE</text>`,
    `<text x="${dividerX + 24}" y="${botY + 68}" font-family="Outfit" font-weight="700" font-size="28" fill="${p.orangeText}">${escapeXml(formatSatsCompact(stats.allTime.totalVolumeSats))}</text>`,
    `<text x="${dividerX + 24}" y="${botY + 94}" font-family="Outfit" font-weight="500" font-size="13.5" fill="${p.textStrong}">${escapeXml(`${stats.allTime.totalTrades.toLocaleString('en-US')} trades · ${formatBtcEquivalent(stats.allTime.totalVolumeSats)}`)}</text>`
  );

  // Footer
  const footerY = H - 22;
  parts.push(
    `<text x="${PAD}" y="${footerY}" font-family="Outfit" font-weight="500" font-size="12.5" fill="${p.textSecondary}">Generated by Mostrifier · Public Nostr NIP-69 order book stats</text>`,
    `<text x="${W - PAD}" y="${footerY}" text-anchor="end" font-family="Outfit" font-weight="600" font-size="12.5" fill="${p.textSecondary}">mostro.network</text>`,
    '</svg>'
  );

  return parts.join('');
}

export function renderStatsCardPng(params: RenderStatsCardParams): RenderedStatsCard {
  const svg = buildStatsCardSvg(params);
  const fontFiles = resolveFontFiles();

  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: STATS_CARD_WIDTH },
    font: {
      fontFiles,
      loadSystemFonts: fontFiles.length === 0,
      defaultFontFamily: 'Outfit'
    }
  });

  const rendered = resvg.render();
  const rgba = rendered.pixels;
  const rgbaBuffer = rgba.buffer.slice(rgba.byteOffset, rgba.byteOffset + rgba.byteLength) as ArrayBuffer;
  const optimizedPng = Buffer.from(UPNG.encode([rgbaBuffer], rendered.width, rendered.height, 256));

  return {
    buffer: optimizedPng,
    width: rendered.width,
    height: rendered.height,
    bytes: optimizedPng.length,
    svg
  };
}
