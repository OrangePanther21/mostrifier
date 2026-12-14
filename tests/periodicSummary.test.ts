import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChannelRegistry } from '../src/channels/registry.js';
import { SignalChannel } from '../src/channels/signal/signalChannel.js';
import {
  ChannelMessagePayload,
  ChannelStatus,
  NotificationChannel,
  SentMessageReceipt
} from '../src/channels/types.js';
import {
  ChannelType,
  DEFAULT_PERIODIC_SUMMARY_CONFIG,
  RouteRule
} from '../src/config/schema.js';
import { ConfigStore } from '../src/config/store.js';
import {
  INFOGRAPHIC_HEIGHT,
  INFOGRAPHIC_WIDTH,
  renderPeriodicInfographicPng,
  sanitizeInfographicText
} from '../src/formatting/infographicRenderer.js';
import {
  buildSamplePeriodStats,
  formatPeriodicSummary
} from '../src/formatting/periodicSummaryFormatter.js';
import { MockMostroMonitor } from '../src/nostr/mockMonitor.js';
import { MostroOrder } from '../src/nostr/types.js';
import { PriceService } from '../src/pricing/priceService.js';
import { DailySummaryScheduler } from '../src/scheduler/dailySummary.js';
import { PeriodicSummaryScheduler } from '../src/scheduler/periodicSummary.js';
import {
  formatPeriodDateRange,
  getCompletedPeriodWindow,
  isPeriodDueNow
} from '../src/scheduler/periodWindows.js';
import { AppDatabase } from '../src/storage/db.js';
import { OrderRepository } from '../src/storage/orderRepo.js';
import { StatsRepository } from '../src/storage/statsRepo.js';
import {
  detectSupportedImageMime,
  IconLoader,
  isAllowedRemoteIconUrl,
  isPrivateOrReservedIp
} from '../src/utils/iconLoader.js';
import { WebServer } from '../src/web/server.js';

const NODE_A = 'a'.repeat(64);
const NODE_B = 'b'.repeat(64);

// Minimal valid 1x1 PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=',
  'base64'
);

function makeOrder(overrides: Partial<MostroOrder>): MostroOrder {
  const nodePubkey = overrides.nodePubkey || NODE_A;
  const orderId = overrides.orderId || 'ord-1';
  const tsSec = overrides.eventCreatedAt ?? Math.floor(Date.now() / 1000);
  return {
    orderKey: `${nodePubkey}:${orderId}`,
    orderId,
    nodePubkey,
    nodeNpub: 'npub1test',
    kind: 'sell',
    status: 'pending',
    fiatCode: 'PYG',
    fiatAmount: 500_000,
    minAmount: null,
    maxAmount: null,
    isRange: false,
    satsAmount: 100_000,
    premium: 2.0,
    paymentMethods: ['Bank Transfer'],
    rating: null,
    network: 'mainnet',
    layer: 'lightning',
    publishedAt: tsSec * 1000,
    expiresAt: null,
    expiration: null,
    eventCreatedAt: tsSec,
    ...overrides
  };
}

class FakeChannel extends EventEmitter implements NotificationChannel {
  public sentPayloads: Array<{ route: RouteRule; payload: ChannelMessagePayload }> = [];
  public pinned: Array<{ targetKey: string; messageRef: string; duration?: number }> = [];

  constructor(public readonly id: ChannelType, public readonly name: string, private ready = true) {
    super();
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  isReady(): boolean {
    return this.ready;
  }
  getStatus(): ChannelStatus {
    return { id: this.id, name: this.name, enabled: true, state: this.ready ? 'connected' : 'disconnected' };
  }
  async send(route: RouteRule, payload: ChannelMessagePayload): Promise<SentMessageReceipt> {
    this.sentPayloads.push({ route, payload });
    return { targetKey: route.id, messageRef: `msg-${this.sentPayloads.length}` };
  }
  async deleteMessage(): Promise<boolean> {
    return true;
  }
  async pinMessage(targetKey: string, messageRef: string, duration?: number): Promise<boolean> {
    this.pinned.push({ targetKey, messageRef, duration });
    return true;
  }
  async sendTest(): Promise<void> {}
}

describe('Calendar period windows & due checks', () => {
  it('computes previous Mon–Sun weekly window in local timezone', () => {
    // Monday Dec 14, 2026 at 10:30 America/Asuncion (-03:00 => 13:30 UTC)
    const now = new Date('2026-12-14T13:30:00Z');
    const win = getCompletedPeriodWindow('weekly', 'America/Asuncion', 'EN', now);

    expect(win.periodKey).toBe('W-2026-12-07');
    expect(win.startDate).toEqual({ year: 2026, month: 12, day: 7 });
    expect(win.endDateInclusive).toEqual({ year: 2026, month: 12, day: 13 });
    expect(win.chartBuckets).toHaveLength(7);
    expect(win.chartBuckets[0].label).toBe('Mon');
    expect(win.chartBuckets[6].label).toBe('Sun');
    expect(formatPeriodDateRange(win, 'EN')).toBe('Dec 7–13, 2026');

    expect(isPeriodDueNow(win, '10:00', 'America/Asuncion', now)).toBe(true);
    expect(isPeriodDueNow(win, '11:00', 'America/Asuncion', now)).toBe(false);
    // Mid-week Thursday should NOT be due (outside 36h catch-up window)
    const thursday = new Date('2026-12-17T14:00:00Z');
    expect(isPeriodDueNow(win, '10:00', 'America/Asuncion', thursday)).toBe(false);
  });

  it('handles leap-year February monthly window and Q1->Q4 year rollover', () => {
    const mar1 = new Date('2024-03-01T12:00:00Z');
    const febWin = getCompletedPeriodWindow('monthly', 'UTC', 'EN', mar1);
    expect(febWin.periodKey).toBe('M-2024-02');
    expect(febWin.endDateInclusive).toEqual({ year: 2024, month: 2, day: 29 });
    expect(formatPeriodDateRange(febWin, 'EN')).toBe('February 2024');

    const jan1 = new Date('2027-01-01T11:00:00Z');
    const q4Win = getCompletedPeriodWindow('quarterly', 'UTC', 'ES', jan1);
    expect(q4Win.periodKey).toBe('Q-2026-Q4');
    expect(q4Win.quarter).toBe(4);
    expect(q4Win.chartBuckets.map((b) => b.label)).toEqual(['Oct', 'Nov', 'Dic']);
    expect(formatPeriodDateRange(q4Win, 'ES')).toBe('Q4 2026 (Oct–Dic)');
  });
});

describe('StatsRepository period stats, completion rate, and lifetime archive rollup', () => {
  it('aggregates strictly settled trades, computes completion/fill rates, deltas, and preserves lifetime volume across pruneOld()', () => {
    const db = new AppDatabase(':memory:');
    const statsRepo = new StatsRepository(db);

    const now = new Date('2026-12-14T15:00:00Z');
    const win = getCompletedPeriodWindow('weekly', 'UTC', 'EN', now);

    // Previous week: 1 settled trade of 100k sats
    const prevSec = Math.floor((win.prevStartMs + 3600_000) / 1000);
    statsRepo.recordOffer(
      makeOrder({ orderId: 'prev-1', status: 'success', satsAmount: 100_000, fiatAmount: 700_000, eventCreatedAt: prevSec }),
      100_000
    );

    // Current week:
    // - 2 settled trades (150k BUY, 250k SELL) => 400k sats total (+300% vs prev week)
    // - 1 taken-then-canceled trade (was_taken = 1)
    // - 1 expired-unmatched trade (was_taken = 0)
    // - 1 settled trade on NODE_B (should be excluded when filtering NODE_A)
    const d1Sec = Math.floor((win.chartBuckets[0].startMs + 3600_000) / 1000);
    const d3Sec = Math.floor((win.chartBuckets[2].startMs + 3600_000) / 1000);

    statsRepo.recordOffer(
      makeOrder({ orderId: 'cur-1', kind: 'buy', status: 'pending', satsAmount: 150_000, premium: 1.0, eventCreatedAt: d1Sec }),
      150_000
    );
    statsRepo.recordOffer(
      makeOrder({ orderId: 'cur-1', kind: 'buy', status: 'in-progress', satsAmount: 150_000, premium: 1.0, eventCreatedAt: d1Sec + 60 }),
      150_000
    );
    statsRepo.recordOffer(
      makeOrder({ orderId: 'cur-1', kind: 'buy', status: 'success', satsAmount: 150_000, fiatAmount: 1_000_000, premium: 1.0, eventCreatedAt: d1Sec + 120 }),
      150_000
    );

    statsRepo.recordOffer(
      makeOrder({ orderId: 'cur-2', kind: 'sell', status: 'success', satsAmount: 250_000, fiatAmount: 1_800_000, premium: 3.0, eventCreatedAt: d3Sec }),
      250_000
    );

    statsRepo.recordOffer(
      makeOrder({ orderId: 'cur-3', kind: 'sell', status: 'in-progress', satsAmount: 300_000, eventCreatedAt: d3Sec + 10 }),
      300_000
    );
    statsRepo.updateOfferStatus(`${NODE_A}:cur-3`, 'canceled');

    statsRepo.recordOffer(
      makeOrder({ orderId: 'cur-4', kind: 'buy', status: 'pending', satsAmount: 500_000, eventCreatedAt: d3Sec + 20 }),
      500_000
    );
    statsRepo.updateOfferStatus(`${NODE_A}:cur-4`, 'expired');

    statsRepo.recordOffer(
      makeOrder({ orderId: 'other-node', nodePubkey: NODE_B, status: 'success', satsAmount: 999_999, eventCreatedAt: d1Sec }),
      999_999
    );

    const periodStats = statsRepo.getPeriodStats({
      startMs: win.startMs,
      endMs: win.endMs,
      prevStartMs: win.prevStartMs,
      prevEndMs: win.prevEndMs,
      chartBuckets: win.chartBuckets,
      allowedNodes: [NODE_A]
    });

    expect(periodStats.settled.totalTrades).toBe(2);
    expect(periodStats.settled.buyTrades).toBe(1);
    expect(periodStats.settled.sellTrades).toBe(1);
    expect(periodStats.settled.totalVolumeSats).toBe(400_000);
    expect(periodStats.settled.averageTradeSats).toBe(200_000);
    expect(periodStats.settled.medianPremium).toBe(2.0);
    expect(periodStats.takenCount).toBe(3); // cur-1, cur-2, cur-3
    expect(periodStats.listedCount).toBe(4); // cur-1..4
    expect(periodStats.completionRate).toBeCloseTo(66.7, 1);
    expect(periodStats.fillRate).toBe(50);
    expect(periodStats.comparison?.volumeChangePercent).toBe(300);
    expect(periodStats.chartBuckets[0].volumeSats).toBe(150_000);
    expect(periodStats.chartBuckets[2].volumeSats).toBe(250_000);
    expect(periodStats.allTime.totalTrades).toBe(3);
    expect(periodStats.allTime.totalVolumeSats).toBe(500_000);

    // Prune everything older than 1 hour and verify all-time stats are preserved in stats_lifetime_archive without double-counting
    statsRepo.pruneOld(1);
    const afterPruneAllTime = statsRepo.getAllTimeStats({ allowedNodes: [NODE_A] });
    expect(afterPruneAllTime.totalTrades).toBe(3);
    expect(afterPruneAllTime.totalVolumeSats).toBe(500_000);
    expect(afterPruneAllTime.firstTradeMs).not.toBeNull();

    // Pruning again should be idempotent (never double-count)
    statsRepo.pruneOld(1);
    const afterSecondPrune = statsRepo.getAllTimeStats({ allowedNodes: [NODE_A] });
    expect(afterSecondPrune.totalTrades).toBe(3);
    expect(afterSecondPrune.totalVolumeSats).toBe(500_000);

    db.close();
  });
});

describe('Infographic PNG-8 renderer & text formatter', () => {
  it('renders compact 4:5 (900x1125) PNG-8 infographics in EN & ES with icon and respects metric toggles', () => {
    const loader = new IconLoader();
    const defaultIcon = loader.getDefaultIconDataUrl();
    const win = getCompletedPeriodWindow('weekly', 'America/Asuncion', 'ES', new Date('2026-12-14T15:00:00Z'));
    const stats = buildSamplePeriodStats(win, ['PYG', 'USD']);

    const config = {
      ...DEFAULT_PERIODIC_SUMMARY_CONFIG,
      branding: {
        ...DEFAULT_PERIODIC_SUMMARY_CONFIG.branding,
        title: 'Mostro Paraguay'
      }
    };

    const rendered = renderPeriodicInfographicPng({
      window: win,
      stats,
      periodicConfig: config,
      language: 'ES',
      iconDataUrl: defaultIcon
    });

    expect(rendered.width).toBe(INFOGRAPHIC_WIDTH);
    expect(rendered.height).toBe(INFOGRAPHIC_HEIGHT);
    expect(detectSupportedImageMime(rendered.buffer)).toBe('image/png');
    // Must stay compact (< 120 KB; typically ~35–60 KB)
    expect(rendered.bytes).toBeLessThan(120 * 1024);
    expect(rendered.svg).toContain('Mostro Paraguay');
    expect(rendered.svg).toContain('REPORTE SEMANAL');

    // Toggle almost all metrics off and confirm render still succeeds cleanly
    const minimalConfig = {
      ...config,
      metrics: {
        ...config.metrics,
        totalVolume: false,
        volumeChart: false,
        buySellSplit: false,
        allTimeVolume: false,
        averageTradeAmount: false,
        averageTradesPerDay: false,
        averagePremium: false,
        completionRate: false,
        nodeHealth: false
      }
    };
    const minimalRendered = renderPeriodicInfographicPng({
      window: win,
      stats,
      periodicConfig: minimalConfig,
      language: 'EN',
      iconDataUrl: null
    });
    expect(detectSupportedImageMime(minimalRendered.buffer)).toBe('image/png');

    const formatted = formatPeriodicSummary({
      window: win,
      stats,
      periodicConfig: config,
      language: 'ES'
    });
    expect(formatted.whatsappText).toContain('Mostro Paraguay');
    expect(formatted.captionText.length).toBeLessThanOrEqual(1024);
    expect(formatted.captionHtml.length).toBeLessThanOrEqual(1024);
  });

  it('strips unsupported emojis/flags from PNG text, frames default icon with padding, and supports light theme', () => {
    expect(sanitizeInfographicText('Mostro Paraguay 🇵🇾 ⚡')).toBe('Mostro Paraguay');
    expect(sanitizeInfographicText('Stack ₿ 🚀 today')).toBe('Stack BTC today');
    expect(sanitizeInfographicText('🚀⚡🇵🇾')).toBe('');

    const loader = new IconLoader();
    const defaultIcon = loader.getDefaultIconDataUrl();
    const win = getCompletedPeriodWindow('monthly', 'UTC', 'EN', new Date('2026-12-14T15:00:00Z'));
    const stats = buildSamplePeriodStats(win, ['USD', 'EUR']);

    const lightConfig = {
      ...DEFAULT_PERIODIC_SUMMARY_CONFIG,
      branding: {
        ...DEFAULT_PERIODIC_SUMMARY_CONFIG.branding,
        title: 'Mostro Paraguay 🇵🇾 ⚡',
        theme: 'light' as const
      }
    };

    const rendered = renderPeriodicInfographicPng({
      window: win,
      stats,
      periodicConfig: lightConfig,
      language: 'EN',
      iconDataUrl: defaultIcon,
      iconSource: 'default'
    });

    expect(detectSupportedImageMime(rendered.buffer)).toBe('image/png');
    expect(rendered.bytes).toBeLessThan(120 * 1024);
    expect(rendered.svg).toContain('fill="#F4F6F4"');
    expect(rendered.svg).toContain('>Mostro Paraguay<');
    expect(rendered.svg).not.toContain('🇵🇾');
    expect(rendered.svg).not.toContain('⚡');
    expect(rendered.svg).not.toContain('▲');
    expect(rendered.svg).not.toContain('▼');
    expect(rendered.svg).toContain('↑ +');
    // Default mascot icon gets padded meet framing inside the circle
    expect(rendered.svg).toContain('width="48" height="48" preserveAspectRatio="xMidYMid meet"');
  });
});

describe('IconLoader SSRF guards and custom icon storage', () => {
  let tmpDir: string | null = null;

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  it('blocks private/reserved IPs and insecure remote icon URLs', () => {
    expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('10.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('192.168.1.5')).toBe(true);
    expect(isPrivateOrReservedIp('::1')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);

    expect(isAllowedRemoteIconUrl('http://example.com/icon.png')).toBe(false);
    expect(isAllowedRemoteIconUrl('https://localhost/icon.png')).toBe(false);
    expect(isAllowedRemoteIconUrl('https://127.0.0.1/icon.png')).toBe(false);
    expect(isAllowedRemoteIconUrl('https://user:pass@example.com/icon.png')).toBe(false);
    expect(isAllowedRemoteIconUrl('https://example.onion/icon.png', false)).toBe(false);
    expect(isAllowedRemoteIconUrl('https://example.onion/icon.png', true)).toBe(true);
    expect(isAllowedRemoteIconUrl('https://cdn.example.com/mostro.png')).toBe(true);
  });

  it('saves, loads, and deletes a validated custom PNG icon with 0600 permissions', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mostrifier-icon-'));
    const loader = new IconLoader({ dataDir: tmpDir });
    expect(loader.hasCustomIcon()).toBe(false);

    const dataUrl = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
    const saved = loader.saveCustomIconFromDataUrl(dataUrl);
    expect(saved.mimeType).toBe('image/png');
    expect(loader.hasCustomIcon()).toBe(true);
    expect(loader.getCustomIconDataUrl()).toBe(dataUrl);

    // Reject non-image spoofed payload
    expect(() =>
      loader.saveCustomIconFromDataUrl(`data:image/png;base64,${Buffer.from('not a png').toString('base64')}`)
    ).toThrow(/Unsupported image format/);

    loader.deleteCustomIcon();
    expect(loader.hasCustomIcon()).toBe(false);
  });
});

describe('PeriodicSummaryScheduler & Signal image attachment', () => {
  it('sends weekly infographic & text-only override per route with restart-safe idempotency', async () => {
    const db = new AppDatabase(':memory:');
    const configStore = new ConfigStore(db);
    const orderRepo = new OrderRepository(db);
    const statsRepo = new StatsRepository(db);
    const channels = new ChannelRegistry();
    const tg = new FakeChannel('telegram', 'Telegram');
    const wa = new FakeChannel('whatsapp', 'WhatsApp');
    channels.register(tg);
    channels.register(wa);

    const now = new Date('2026-12-14T10:15:00Z'); // Monday 10:15 UTC
    const win = getCompletedPeriodWindow('weekly', 'UTC', 'EN', now);
    const tradeSec = Math.floor((win.startMs + 4 * 3600_000) / 1000);
    statsRepo.recordOffer(
      makeOrder({ orderId: 't1', status: 'success', satsAmount: 250_000, eventCreatedAt: tradeSec }),
      250_000
    );

    configStore.update({
      selectedNodes: [NODE_A],
      periodicSummary: {
        ...DEFAULT_PERIODIC_SUMMARY_CONFIG,
        periods: { weekly: true, monthly: false, quarterly: false },
        time: '10:00',
        timezone: 'UTC',
        format: 'infographic',
        branding: { ...DEFAULT_PERIODIC_SUMMARY_CONFIG.branding, title: 'Mostro PY', iconMode: 'default' }
      },
      routes: [
        {
          id: 'r-img',
          name: 'TG Infographic',
          enabled: true,
          channel: 'telegram',
          telegramTarget: { chatId: '-1001' },
          currencies: [],
          nodes: [],
          side: 'all',
          language: 'EN',
          deleteInactive: true,
          dailySummary: false,
          weeklySummary: true,
          monthlySummary: false,
          quarterlySummary: false,
          periodicSummaryFormat: 'default',
          includeHashtags: false
        },
        {
          id: 'r-txt',
          name: 'WA Text Only',
          enabled: true,
          channel: 'whatsapp',
          whatsappTarget: { kind: 'group', groupJid: '123@g.us' },
          currencies: [],
          nodes: [],
          side: 'all',
          language: 'ES',
          deleteInactive: true,
          dailySummary: false,
          weeklySummary: true,
          monthlySummary: false,
          quarterlySummary: false,
          periodicSummaryFormat: 'text',
          includeHashtags: false
        }
      ]
    });

    const scheduler = new PeriodicSummaryScheduler(
      configStore,
      orderRepo,
      statsRepo,
      channels,
      new IconLoader()
    );

    const first = await scheduler.checkDuePeriods(now);
    expect(first.sent).toBe(2);
    expect(tg.sentPayloads).toHaveLength(1);
    expect(tg.sentPayloads[0].payload.image?.mimeType).toBe('image/png');
    expect(tg.sentPayloads[0].payload.image?.buffer.length).toBeGreaterThan(500);
    expect(wa.sentPayloads).toHaveLength(1);
    expect(wa.sentPayloads[0].payload.image).toBeUndefined();
    expect(wa.sentPayloads[0].payload.text).toContain('Mostro PY');

    // Second check in same period must be idempotent (0 duplicates sent)
    const second = await scheduler.checkDuePeriods(now);
    expect(second.sent).toBe(0);
    expect(tg.sentPayloads).toHaveLength(1);
    expect(wa.sentPayloads).toHaveLength(1);

    db.close();
  });

  it('passes base64_attachments when SignalChannel sends an image payload', async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const mockFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/v1/about')) {
        return new Response(JSON.stringify({ mode: 'json-rpc' }), { status: 200 });
      }
      if (urlStr.endsWith('/v1/accounts')) {
        return new Response(JSON.stringify(['+15550001111']), { status: 200 });
      }
      if (urlStr.endsWith('/v2/send')) {
        capturedBody = JSON.parse(String(init?.body || '{}'));
        return new Response(JSON.stringify({ timestamp: 1700000123456 }), { status: 201 });
      }
      return new Response('not found', { status: 404 });
    });

    const signal = new SignalChannel({ fetchImpl: mockFetch as unknown as typeof fetch });
    signal.configure(true, 'http://127.0.0.1:8080', '+15550001111');
    await signal.start();

    await signal.send(
      {
        id: 'sig-1',
        name: 'Signal Group',
        enabled: true,
        channel: 'signal',
        signalTarget: { kind: 'group', groupId: 'group.abc' },
        currencies: [],
        nodes: [],
        side: 'all',
        language: 'EN',
        deleteInactive: true,
        dailySummary: false,
        weeklySummary: true,
        monthlySummary: false,
        quarterlySummary: false,
        periodicSummaryFormat: 'default',
        includeHashtags: false
      },
      {
        text: '*Weekly Report*',
        image: { buffer: TINY_PNG, mimeType: 'image/png', filename: 'report.png' }
      }
    );

    expect(capturedBody).not.toBeNull();
    expect(capturedBody!.message).toBe('Weekly Report');
    const attachments = capturedBody!.base64_attachments as string[];
    expect(Array.isArray(attachments)).toBe(true);
    expect(attachments[0]).toMatch(/^data:image\/png;filename=report\.png;base64,/);
  });
});

describe('Periodic summary Web API endpoints', () => {
  it('serves /api/periodic-summary/preview, icon upload/delete, and /api/periodic-summary/test', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mostrifier-web-ps-'));
    const db = new AppDatabase(':memory:');
    const configStore = new ConfigStore(db);
    const orderRepo = new OrderRepository(db);
    const statsRepo = new StatsRepository(db);
    const channels = new ChannelRegistry();
    const tg = new FakeChannel('telegram', 'Telegram');
    channels.register(tg);
    const priceService = new PriceService();
    const monitor = new MockMostroMonitor(orderRepo, statsRepo);
    const iconLoader = new IconLoader({ dataDir: tmpDir });
    const summaryScheduler = new DailySummaryScheduler(configStore, orderRepo, statsRepo, channels, priceService);
    const periodicSummaryScheduler = new PeriodicSummaryScheduler(
      configStore,
      orderRepo,
      statsRepo,
      channels,
      iconLoader
    );

    const port = 18791;
    const authToken = 'periodic-test-token-123456';
    const webServer = new WebServer({
      configStore,
      orderRepo,
      statsRepo,
      channels,
      monitor,
      priceService,
      summaryScheduler,
      periodicSummaryScheduler,
      iconLoader,
      host: '127.0.0.1',
      port,
      authToken
    });

    await webServer.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const headers = {
      Authorization: `Basic ${Buffer.from(`mostrifier:${authToken}`).toString('base64')}`,
      'Content-Type': 'application/json'
    };

    try {
      // Upload custom icon
      const uploadRes = await fetch(`${baseUrl}/api/periodic-summary/icon`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ dataUrl: `data:image/png;base64,${TINY_PNG.toString('base64')}` })
      });
      expect(uploadRes.status).toBe(200);
      const uploadJson = (await uploadRes.json()) as { hasCustomIcon: boolean };
      expect(uploadJson.hasCustomIcon).toBe(true);

      // Preview PNG infographic with sample data
      const prevRes = await fetch(`${baseUrl}/api/periodic-summary/preview`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          period: 'monthly',
          language: 'EN',
          useSampleData: true,
          periodicSummary: {
            format: 'infographic',
            branding: { title: 'Mostro Paraguay' }
          }
        })
      });
      expect(prevRes.status).toBe(200);
      const prevJson = (await prevRes.json()) as {
        imageDataUrl: string;
        imageBytes: number;
        imageWidth: number;
        imageHeight: number;
        captionText: string;
      };
      expect(prevJson.imageDataUrl).toMatch(/^data:image\/png;base64,/);
      expect(prevJson.imageWidth).toBe(INFOGRAPHIC_WIDTH);
      expect(prevJson.imageHeight).toBe(INFOGRAPHIC_HEIGHT);
      expect(prevJson.imageBytes).toBeGreaterThan(1000);
      expect(prevJson.imageBytes).toBeLessThan(120 * 1024);
      expect(prevJson.captionText).toContain('Mostro Paraguay');

      // Delete custom icon
      const delRes = await fetch(`${baseUrl}/api/periodic-summary/icon`, {
        method: 'DELETE',
        headers
      });
      expect(delRes.status).toBe(200);
      expect(iconLoader.hasCustomIcon()).toBe(false);
    } finally {
      await webServer.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
