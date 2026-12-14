import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';
import UPNG from 'upng-js';
import { Language, PeriodicSummaryConfig } from '../config/schema.js';
import { MostroNodeInfo } from '../nostr/types.js';
import {
  formatMonthYear,
  formatPeriodDateRange,
  PeriodWindow
} from '../scheduler/periodWindows.js';
import { PeriodStats } from '../storage/statsRepo.js';
import {
  formatBtcEquivalent,
  formatDeltaSigned,
  formatFiatCompact,
  formatPremiumSigned,
  formatSatsCompact,
  PERIODIC_STRINGS,
  resolveBrandingDisplay
} from './periodicSummaryFormatter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const INFOGRAPHIC_WIDTH = 900;
export const INFOGRAPHIC_HEIGHT = 1125;

let cachedFontFiles: string[] | null = null;

function resolveFontFiles(): string[] {
  if (cachedFontFiles) return cachedFontFiles;
  const searchDirs = [
    path.resolve(__dirname, 'fonts'),
    path.resolve(process.cwd(), 'src', 'formatting', 'fonts'),
    path.resolve(process.cwd(), 'dist', 'formatting', 'fonts')
  ];
  const names = ['Outfit-Regular.ttf', 'Outfit-SemiBold.ttf', 'Outfit-Bold.ttf'];
  for (const dir of searchDirs) {
    const files = names.map((name) => path.join(dir, name)).filter((p) => fs.existsSync(p));
    if (files.length === names.length) {
      cachedFontFiles = files;
      return files;
    }
  }
  return [];
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function truncateText(text: string, maxChars: number): string {
  const clean = text.replace(/[\r\n\t]+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

interface KpiTile {
  label: string;
  value: string;
  sub?: string;
  accent: string;
}

export interface RenderInfographicParams {
  window: PeriodWindow;
  stats: PeriodStats;
  periodicConfig: PeriodicSummaryConfig;
  language: Language;
  singleNode?: MostroNodeInfo;
  /** Optional `data:image/png;base64,...` or `data:image/jpeg;base64,...` */
  iconDataUrl?: string | null;
}

export interface RenderedInfographic {
  buffer: Buffer;
  width: number;
  height: number;
  bytes: number;
  svg: string;
}

export function buildInfographicSvg(params: RenderInfographicParams): string {
  const { window, stats, periodicConfig, language, singleNode, iconDataUrl } = params;
  const s = PERIODIC_STRINGS[language] || PERIODIC_STRINGS.EN;
  const m = periodicConfig.metrics;
  const branding = resolveBrandingDisplay(periodicConfig, singleNode, language);
  const dateRange = formatPeriodDateRange(window, language);

  const W = INFOGRAPHIC_WIDTH;
  const H = INFOGRAPHIC_HEIGHT;
  const PAD = 48;
  const INNER_W = W - PAD * 2; // 804
  const GAP = 18;

  // Build KPI tiles dynamically based on enabled metrics
  const tiles: KpiTile[] = [];
  if (m.totalTrades) {
    tiles.push({
      label: s.totalTrades,
      value: stats.settled.totalTrades.toLocaleString('en-US'),
      sub:
        stats.settled.totalTrades > 0
          ? `${stats.settled.buyTrades} ${s.buy} · ${stats.settled.sellTrades} ${s.sell}`
          : undefined,
      accent: '#92D64F'
    });
  }
  if (m.averageTradeAmount) {
    tiles.push({
      label: s.avgTradeSize,
      value:
        stats.settled.averageTradeSats !== null
          ? formatSatsCompact(stats.settled.averageTradeSats)
          : '—',
      sub:
        stats.settled.averageTradeSats !== null
          ? formatBtcEquivalent(stats.settled.averageTradeSats)
          : undefined,
      accent: '#F7931A'
    });
  }
  if (m.medianTradeAmount) {
    tiles.push({
      label: s.medianTradeSize,
      value:
        stats.settled.medianTradeSats !== null
          ? formatSatsCompact(stats.settled.medianTradeSats)
          : '—',
      sub:
        stats.settled.medianTradeSats !== null
          ? formatBtcEquivalent(stats.settled.medianTradeSats)
          : undefined,
      accent: '#F7931A'
    });
  }
  if (m.averageTradesPerDay) {
    tiles.push({
      label: s.avgTradesPerDay,
      value: stats.settled.averageTradesPerDay.toFixed(1),
      sub: `${stats.daysInPeriod}d`,
      accent: '#58C4DC'
    });
  }
  if (m.averagePremium) {
    const useMedian = periodicConfig.premiumStat !== 'average';
    const overall = useMedian ? stats.settled.medianPremium : stats.settled.averagePremium;
    const buyP = useMedian ? stats.settled.buyMedianPremium : stats.settled.buyAveragePremium;
    const sellP = useMedian ? stats.settled.sellMedianPremium : stats.settled.sellAveragePremium;
    const parts: string[] = [];
    if (buyP !== null) parts.push(`B ${formatPremiumSigned(buyP)}`);
    if (sellP !== null) parts.push(`S ${formatPremiumSigned(sellP)}`);
    tiles.push({
      label: useMedian ? s.medianPremium : s.avgPremium,
      value: overall !== null ? formatPremiumSigned(overall) : '—',
      sub: parts.length > 0 ? parts.join(' · ') : undefined,
      accent: '#F2D14B'
    });
  }
  if (m.completionRate) {
    tiles.push({
      label: s.completionRate,
      value: stats.completionRate !== null ? `${stats.completionRate.toFixed(1)}%` : '—',
      sub:
        stats.takenCount > 0
          ? `${stats.settled.totalTrades}/${stats.takenCount}`
          : undefined,
      accent: '#92D64F'
    });
  }
  if (m.fillRate) {
    tiles.push({
      label: s.fillRate,
      value: stats.fillRate !== null ? `${stats.fillRate.toFixed(1)}%` : '—',
      sub:
        stats.listedCount > 0
          ? `${stats.settled.totalTrades}/${stats.listedCount}`
          : undefined,
      accent: '#2DA69D'
    });
  }
  if (m.nodeHealth) {
    tiles.push({
      label: s.nodeUptime,
      value: stats.nodeHealthPercent !== null ? `${stats.nodeHealthPercent.toFixed(1)}%` : '—',
      accent: stats.nodeHealthPercent !== null && stats.nodeHealthPercent >= 95 ? '#92D64F' : '#F2D14B'
    });
  }

  const showHero = m.totalVolume;
  const showChart = m.volumeChart && stats.chartBuckets.length > 0;
  const showSplit = m.buySellSplit && stats.settled.totalTrades > 0;
  const showAllTime = m.allTimeVolume && stats.allTime.totalTrades > 0;

  // Determine KPI grid columns & row height so everything fits comfortably inside 900x1125
  const tileCols = tiles.length <= 4 ? 2 : tiles.length <= 6 ? 3 : 4;
  const tileRows = Math.ceil(tiles.length / tileCols);
  const tileRowH = tileRows >= 3 ? 96 : tiles.length <= 4 ? 112 : 104;

  const topCurrencies = Object.entries(stats.settled.byCurrency)
    .sort((a, b) => b[1].volumeSats - a[1].volumeSats || b[1].trades - a[1].trades)
    .slice(0, Math.min(3, periodicConfig.maxCurrencies));

  const heroH = showHero ? (topCurrencies.length > 0 ? 184 : 142) : 0;
  const kpiBlockH = tiles.length > 0 ? tileRows * tileRowH + (tileRows - 1) * GAP : 0;
  const splitH = showSplit ? 88 : 0;
  const allTimeH = showAllTime ? 88 : 0;
  const headerBottomY = 148;
  const footerTopY = H - 56;

  // Compute remaining vertical budget for the volume chart so the layout looks balanced.
  const fixedBlocks = [
    heroH > 0 ? heroH : 0,
    kpiBlockH > 0 ? kpiBlockH : 0,
    splitH > 0 ? splitH : 0,
    allTimeH > 0 ? allTimeH : 0
  ].filter((h) => h > 0);
  const blockCount = fixedBlocks.length + (showChart ? 1 : 0);
  const totalFixedH = fixedBlocks.reduce((a, b) => a + b, 0) + Math.max(0, blockCount - 1) * GAP;
  const availableForChart = footerTopY - headerBottomY - 24 - totalFixedH;
  const chartH = showChart ? Math.max(176, Math.min(270, availableForChart)) : 0;

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`,
    '<defs>',
    '<linearGradient id="topAccent" x1="0%" y1="0%" x2="100%" y2="0%">',
    '<stop offset="0%" stop-color="#92D64F"/>',
    '<stop offset="55%" stop-color="#B7E45B"/>',
    '<stop offset="100%" stop-color="#F7931A"/>',
    '</linearGradient>',
    '<linearGradient id="heroBg" x1="0%" y1="0%" x2="100%" y2="100%">',
    '<stop offset="0%" stop-color="#1D2538"/>',
    '<stop offset="100%" stop-color="#161C2A"/>',
    '</linearGradient>',
    '<clipPath id="nodeIconClip"><circle cx="84" cy="84" r="34"/></clipPath>',
    '</defs>',
    // Canvas background
    `<rect width="${W}" height="${H}" fill="#12161F"/>`,
    // Subtle outer border
    `<rect x="14" y="14" width="${W - 28}" height="${H - 28}" rx="24" fill="none" stroke="#222B3E" stroke-width="1.5"/>`,
    // Crisp top gradient bar
    `<rect x="48" y="14" width="${INNER_W}" height="5" rx="2.5" fill="url(#topAccent)"/>`
  );

  // 1. HEADER
  const hasIcon = Boolean(iconDataUrl);
  const titleX = hasIcon ? PAD + 88 : PAD;
  if (hasIcon && iconDataUrl) {
    parts.push(
      `<circle cx="84" cy="84" r="36" fill="#1A2030" stroke="#92D64F" stroke-width="2.5"/>`,
      `<image href="${iconDataUrl}" x="50" y="50" width="68" height="68" preserveAspectRatio="xMidYMid slice" clip-path="url(#nodeIconClip)"/>`
    );
  }

  const maxTitleChars = hasIcon ? 20 : 25;
  const maxSubChars = hasIcon ? 36 : 44;
  parts.push(
    `<text x="${titleX}" y="79" font-family="Outfit" font-weight="700" font-size="31" fill="#EEF1F6">${escapeXml(truncateText(branding.title, maxTitleChars))}</text>`,
    `<text x="${titleX}" y="108" font-family="Outfit" font-weight="400" font-size="16" fill="#8B97AD">${escapeXml(truncateText(branding.subtitle, maxSubChars))}</text>`
  );

  // Right-side period pill & date range
  const badgeText = s.periodBadge[window.period];
  const badgeW = Math.min(240, Math.max(150, badgeText.length * 10 + 30));
  const badgeX = W - PAD - badgeW;
  parts.push(
    `<rect x="${badgeX}" y="52" width="${badgeW}" height="30" rx="15" fill="#1E2D22" stroke="#92D64F" stroke-opacity="0.45" stroke-width="1"/>`,
    `<text x="${badgeX + badgeW / 2}" y="72" text-anchor="middle" font-family="Outfit" font-weight="700" font-size="12.5" letter-spacing="1" fill="#92D64F">${escapeXml(badgeText)}</text>`,
    `<text x="${W - PAD}" y="107" text-anchor="end" font-family="Outfit" font-weight="600" font-size="16" fill="#D6DCE8">${escapeXml(truncateText(dateRange, 28))}</text>`,
    `<line x1="${PAD}" y1="136" x2="${W - PAD}" y2="136" stroke="#242E42" stroke-width="1"/>`
  );

  let cursorY = 158;

  // 2. HERO VOLUME CARD
  if (showHero) {
    parts.push(
      `<rect x="${PAD}" y="${cursorY}" width="${INNER_W}" height="${heroH}" rx="18" fill="url(#heroBg)" stroke="#2C374F" stroke-width="1.2"/>`,
      `<rect x="${PAD}" y="${cursorY + 22}" width="4" height="58" rx="2" fill="#F7931A"/>`,
      `<text x="${PAD + 24}" y="${cursorY + 38}" font-family="Outfit" font-weight="600" font-size="14" letter-spacing="1" fill="#9AA6BC">${escapeXml(s.totalVolume.toUpperCase())}</text>`,
      `<text x="${PAD + 24}" y="${cursorY + 90}" font-family="Outfit" font-weight="700" font-size="46" fill="#EEF1F6">${escapeXml(formatSatsCompact(stats.settled.totalVolumeSats))}</text>`,
      `<text x="${PAD + 24}" y="${cursorY + 118}" font-family="Outfit" font-weight="600" font-size="17" fill="#F7931A">${escapeXml(formatBtcEquivalent(stats.settled.totalVolumeSats))}</text>`
    );

    if (
      m.periodComparison &&
      stats.comparison?.volumeChangePercent !== null &&
      stats.comparison?.volumeChangePercent !== undefined
    ) {
      const deltaVal = stats.comparison.volumeChangePercent;
      const isUp = deltaVal >= 0;
      const pillBg = isUp ? '#1D2F23' : '#321E24';
      const pillStroke = isUp ? '#92D64F' : '#FF8B8B';
      const pillText = isUp ? '#92D64F' : '#FF8B8B';
      const deltaStr = formatDeltaSigned(deltaVal);
      const pillW = 152;
      const pillX = W - PAD - 24 - pillW;
      parts.push(
        `<rect x="${pillX}" y="${cursorY + 34}" width="${pillW}" height="38" rx="19" fill="${pillBg}" stroke="${pillStroke}" stroke-opacity="0.45" stroke-width="1"/>`,
        `<text x="${pillX + pillW / 2}" y="${cursorY + 59}" text-anchor="middle" font-family="Outfit" font-weight="700" font-size="18" fill="${pillText}">${escapeXml(deltaStr)}</text>`,
        `<text x="${pillX + pillW / 2}" y="${cursorY + 92}" text-anchor="middle" font-family="Outfit" font-weight="400" font-size="13" fill="#8B97AD">${escapeXml(s.prevPeriodLabel[window.period])}</text>`
      );
    }

    if (topCurrencies.length > 0) {
      const stripY = cursorY + 136;
      parts.push(
        `<line x1="${PAD + 24}" y1="${stripY}" x2="${W - PAD - 24}" y2="${stripY}" stroke="#263046" stroke-width="1"/>`
      );
      const pillGap = 12;
      const availW = INNER_W - 48;
      const perW = Math.floor((availW - (topCurrencies.length - 1) * pillGap) / topCurrencies.length);
      topCurrencies.forEach(([code, c], idx) => {
        const px = PAD + 24 + idx * (perW + pillGap);
        const fiatStr = c.volumeFiat > 0 ? ` · ${formatFiatCompact(c.volumeFiat, code)}` : '';
        const text = `${code}  ${formatSatsCompact(c.volumeSats)}${fiatStr}`;
        parts.push(
          `<rect x="${px}" y="${stripY + 11}" width="${perW}" height="28" rx="8" fill="#131823"/>`,
          `<text x="${px + 12}" y="${stripY + 30}" font-family="Outfit" font-weight="600" font-size="13" fill="#D6DCE8">${escapeXml(truncateText(text, Math.floor(perW / 7.5)))}</text>`
        );
      });
    }

    cursorY += heroH + GAP;
  }

  // 3. KPI GRID
  if (tiles.length > 0) {
    const tileW = (INNER_W - (tileCols - 1) * GAP) / tileCols;
    tiles.forEach((tile, idx) => {
      const col = idx % tileCols;
      const row = Math.floor(idx / tileCols);
      const tx = PAD + col * (tileW + GAP);
      const ty = cursorY + row * (tileRowH + GAP);
      const valFontSize = tileCols >= 4 ? 24 : tileCols === 3 ? 28 : 32;
      const labelFontSize = tileCols >= 4 ? 11 : 12.5;
      const labelCharDiv = tileCols >= 4 ? 6.4 : 7.4;

      parts.push(
        `<rect x="${tx}" y="${ty}" width="${tileW}" height="${tileRowH}" rx="15" fill="#1A2030" stroke="#283247" stroke-width="1"/>`,
        `<circle cx="${tx + 18}" cy="${ty + 25}" r="4" fill="${tile.accent}"/>`,
        `<text x="${tx + 29}" y="${ty + 29}" font-family="Outfit" font-weight="600" font-size="${labelFontSize}" fill="#9AA6BC">${escapeXml(truncateText(tile.label.toUpperCase(), Math.floor((tileW - 38) / labelCharDiv)))}</text>`,
        `<text x="${tx + 18}" y="${ty + (tile.sub ? 68 : 74)}" font-family="Outfit" font-weight="700" font-size="${valFontSize}" fill="#EEF1F6">${escapeXml(truncateText(tile.value, 16))}</text>`
      );
      if (tile.sub) {
        parts.push(
          `<text x="${tx + 18}" y="${ty + tileRowH - 14}" font-family="Outfit" font-weight="400" font-size="12.5" fill="#8B97AD">${escapeXml(truncateText(tile.sub, Math.floor((tileW - 28) / 6.5)))}</text>`
        );
      }
    });

    cursorY += kpiBlockH + GAP;
  }

  // 4. VOLUME BAR CHART
  if (showChart && chartH > 0) {
    parts.push(
      `<rect x="${PAD}" y="${cursorY}" width="${INNER_W}" height="${chartH}" rx="16" fill="#1A2030" stroke="#283247" stroke-width="1"/>`,
      `<text x="${PAD + 22}" y="${cursorY + 30}" font-family="Outfit" font-weight="600" font-size="13.5" letter-spacing="0.8" fill="#9AA6BC">${escapeXml(s.volumeTrend.toUpperCase())}</text>`
    );

    const chartLeft = PAD + 26;
    const chartRight = W - PAD - 26;
    const chartW = chartRight - chartLeft;
    const plotTop = cursorY + 56;
    const plotBottom = cursorY + chartH - 36;
    const plotH = Math.max(48, plotBottom - plotTop);

    // Subtle horizontal guide lines
    for (let g = 0; g <= 2; g++) {
      const gy = plotTop + (plotH * g) / 2;
      parts.push(
        `<line x1="${chartLeft}" y1="${gy}" x2="${chartRight}" y2="${gy}" stroke="#252E42" stroke-width="1" stroke-dasharray="${g === 2 ? 'none' : '4 4'}"/>`
      );
    }

    const buckets = stats.chartBuckets;
    const maxVol = Math.max(...buckets.map((b) => b.volumeSats), 0);
    const slotW = chartW / buckets.length;
    const barW = Math.min(82, Math.max(18, slotW * 0.56));

    buckets.forEach((b, idx) => {
      const cx = chartLeft + slotW * idx + slotW / 2;
      const bx = cx - barW / 2;
      const ratio = maxVol > 0 ? b.volumeSats / maxVol : 0;
      const bh = b.volumeSats > 0 ? Math.max(8, Math.round(ratio * plotH)) : 3;
      const by = plotBottom - bh;
      const isPeak = maxVol > 0 && b.volumeSats === maxVol;
      const fill = b.volumeSats === 0 ? '#283247' : isPeak ? '#F7931A' : '#92D64F';

      parts.push(`<rect x="${bx}" y="${by}" width="${barW}" height="${bh}" rx="6" fill="${fill}"/>`);
      if (b.volumeSats > 0) {
        parts.push(
          `<text x="${cx}" y="${Math.max(plotTop - 6, by - 7)}" text-anchor="middle" font-family="Outfit" font-weight="600" font-size="11.5" fill="${isPeak ? '#F7931A' : '#C6F09A'}">${escapeXml(formatSatsCompact(b.volumeSats).replace(' sats', ''))}</text>`
        );
      }
      parts.push(
        `<text x="${cx}" y="${plotBottom + 21}" text-anchor="middle" font-family="Outfit" font-weight="600" font-size="13" fill="#9AA6BC">${escapeXml(b.label)}</text>`
      );
    });

    cursorY += chartH + GAP;
  }

  // 5. BUY / SELL SPLIT BAR
  if (showSplit) {
    const total = Math.max(1, stats.settled.totalTrades);
    const buyPct = Math.round((stats.settled.buyTrades / total) * 100);
    const sellPct = 100 - buyPct;
    const barX = PAD + 22;
    const barW = INNER_W - 44;
    const buyW = stats.settled.buyTrades === 0 ? 0 : stats.settled.sellTrades === 0 ? barW : Math.max(12, Math.round((barW * buyPct) / 100));
    const sellW = Math.max(0, barW - buyW);
    const barY = cursorY + 48;

    parts.push(
      `<rect x="${PAD}" y="${cursorY}" width="${INNER_W}" height="${splitH}" rx="15" fill="#1A2030" stroke="#283247" stroke-width="1"/>`,
      `<text x="${barX}" y="${cursorY + 30}" font-family="Outfit" font-weight="700" font-size="14" fill="#92D64F">${escapeXml(`${s.buy} ${buyPct}% (${stats.settled.buyTrades})`)}</text>`,
      `<text x="${W / 2}" y="${cursorY + 30}" text-anchor="middle" font-family="Outfit" font-weight="600" font-size="12.5" letter-spacing="0.8" fill="#8B97AD">${escapeXml(s.buySellSplit.toUpperCase())}</text>`,
      `<text x="${barX + barW}" y="${cursorY + 30}" text-anchor="end" font-family="Outfit" font-weight="700" font-size="14" fill="#FF8B8B">${escapeXml(`${s.sell} ${sellPct}% (${stats.settled.sellTrades})`)}</text>`,
      `<rect x="${barX}" y="${barY}" width="${barW}" height="18" rx="9" fill="#252D40"/>`
    );
    if (buyW > 0) {
      parts.push(`<rect x="${barX}" y="${barY}" width="${buyW}" height="18" rx="9" fill="#92D64F"/>`);
    }
    if (sellW > 0) {
      const gapOffset = buyW > 0 ? 3 : 0;
      parts.push(
        `<rect x="${barX + buyW + gapOffset}" y="${barY}" width="${Math.max(4, sellW - gapOffset)}" height="18" rx="9" fill="#FF8B8B"/>`
      );
    }
    cursorY += splitH + GAP;
  }

  // 6. ALL-TIME CUMULATIVE BANNER
  if (showAllTime) {
    const sinceLabel = stats.allTime.firstTradeMs
      ? s.allTimeSince(formatMonthYear(stats.allTime.firstTradeMs, language, periodicConfig.timezone))
      : '';
    const rightPrimary = formatSatsCompact(stats.allTime.totalVolumeSats);
    const rightSecondary = `${stats.allTime.totalTrades.toLocaleString('en-US')} ${s.tradesWord(stats.allTime.totalTrades)} · ${formatBtcEquivalent(stats.allTime.totalVolumeSats)}`;

    parts.push(
      `<rect x="${PAD}" y="${cursorY}" width="${INNER_W}" height="${allTimeH}" rx="16" fill="#1C2130" stroke="#F7931A" stroke-opacity="0.45" stroke-width="1.2"/>`,
      // Simple vector lightning bolt badge
      `<circle cx="${PAD + 38}" cy="${cursorY + allTimeH / 2}" r="20" fill="#2A241E" stroke="#F7931A" stroke-opacity="0.6" stroke-width="1"/>`,
      `<path d="M${PAD + 41} ${cursorY + allTimeH / 2 - 11} L${PAD + 31} ${cursorY + allTimeH / 2 + 1} H${PAD + 38} L${PAD + 35} ${cursorY + allTimeH / 2 + 11} L${PAD + 45} ${cursorY + allTimeH / 2 - 1} H${PAD + 38} Z" fill="#F7931A"/>`,
      `<text x="${PAD + 72}" y="${cursorY + 38}" font-family="Outfit" font-weight="700" font-size="16" fill="#EEF1F6">${escapeXml(s.allTimeTitle)}</text>`,
      `<text x="${PAD + 72}" y="${cursorY + 62}" font-family="Outfit" font-weight="400" font-size="14" fill="#9AA6BC">${escapeXml(sinceLabel)}</text>`,
      `<text x="${W - PAD - 22}" y="${cursorY + 41}" text-anchor="end" font-family="Outfit" font-weight="700" font-size="25" fill="#F7931A">${escapeXml(rightPrimary)}</text>`,
      `<text x="${W - PAD - 22}" y="${cursorY + 65}" text-anchor="end" font-family="Outfit" font-weight="400" font-size="13.5" fill="#D6DCE8">${escapeXml(rightSecondary)}</text>`
    );
    cursorY += allTimeH + GAP;
  }

  // 7. FOOTER
  const footerY = H - 32;
  parts.push(
    `<line x1="${PAD}" y1="${footerY - 22}" x2="${W - PAD}" y2="${footerY - 22}" stroke="#222B3E" stroke-width="1"/>`
  );
  if (branding.footer) {
    parts.push(
      `<text x="${PAD}" y="${footerY}" font-family="Outfit" font-weight="600" font-size="13.5" fill="#808A9E">${escapeXml(truncateText(branding.footer, 48))}</text>`
    );
  }
  parts.push(
    `<text x="${W - PAD}" y="${footerY}" text-anchor="end" font-family="Outfit" font-weight="600" font-size="13.5" fill="#808A9E">mostro.network</text>`,
    '</svg>'
  );

  return parts.join('');
}

/**
 * Renders the 4:5 (900x1125) periodic summary infographic as an optimized
 * 256-color indexed PNG-8 buffer (~30-70 KB) using Resvg + UPNG.
 */
export function renderPeriodicInfographicPng(params: RenderInfographicParams): RenderedInfographic {
  const svg = buildInfographicSvg(params);
  const fontFiles = resolveFontFiles();

  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: INFOGRAPHIC_WIDTH },
    font: {
      fontFiles,
      loadSystemFonts: fontFiles.length === 0,
      defaultFontFamily: 'Outfit'
    }
  });

  const rendered = resvg.render();
  const rgba = rendered.pixels;
  const rgbaBuffer = rgba.buffer.slice(rgba.byteOffset, rgba.byteOffset + rgba.byteLength) as ArrayBuffer;

  // Encode as 256-color indexed PNG-8 for dramatic size savings (~65-75% smaller than RGBA PNG)
  const optimizedPng = Buffer.from(UPNG.encode([rgbaBuffer], rendered.width, rendered.height, 256));

  return {
    buffer: optimizedPng,
    width: rendered.width,
    height: rendered.height,
    bytes: optimizedPng.length,
    svg
  };
}
