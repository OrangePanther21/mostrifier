import { describe, expect, it } from 'vitest';
import { DailySummaryConfigSchema } from '../src/config/schema.js';
import { buildOrderUrl, formatOrderMessage, isValidMostroSource } from '../src/formatting/orderFormatter.js';
import { formatDailySummary } from '../src/formatting/summaryFormatter.js';
import { MostroNodeInfo, MostroOrder } from '../src/nostr/types.js';

describe('Formatters (Order & Daily Summary)', () => {
  const sampleOrder: MostroOrder = {
    orderKey: `${'a'.repeat(64)}:abc-123`,
    orderId: 'abc-123',
    nodePubkey: 'a'.repeat(64),
    nodeNpub: 'npub1sample1234567890',
    nodeName: 'Kmbalache',
    kind: 'buy',
    status: 'pending',
    fiatCode: 'USD',
    fiatAmount: null,
    minAmount: 100,
    maxAmount: 500,
    isRange: true,
    satsAmount: null,
    premium: -1.5,
    paymentMethods: ['Zelle', 'Wire'],
    rating: { totalReviews: 24, totalRating: 4.8, days: 200 },
    network: 'mainnet',
    layer: 'lightning',
    publishedAt: Date.now() - 60_000,
    expiresAt: Date.now() + 90 * 60_000,
    expiration: null,
    eventCreatedAt: Math.floor(Date.now() / 1000)
  };

  it('builds valid Mostro web app deep links using source tag or fallback relays', () => {
    const relays = ['wss://relay.mostro.network', 'wss://nos.lol'];
    const url = buildOrderUrl(
      'https://mostro.network/app/#/order_link?link={mostroLink}',
      sampleOrder,
      relays
    );
    expect(url).toBe(
      `https://mostro.network/app/#/order_link?link=${encodeURIComponent(
        `mostro:abc-123?relays=wss://relay.mostro.network,wss://nos.lol&mostro=${'a'.repeat(64)}`
      )}`
    );

    // Uses validated daemon `source` tag verbatim when present
    const validSource = `mostro:abc-123?relays=wss://daemon.relay&mostro=${'a'.repeat(64)}`;
    expect(isValidMostroSource(validSource, sampleOrder)).toBe(true);
    expect(isValidMostroSource(`mostro:other-id?mostro=${'a'.repeat(64)}`, sampleOrder)).toBe(false);
    expect(isValidMostroSource(`mostro:abc-123?mostro=${'b'.repeat(64)}`, sampleOrder)).toBe(false);

    const withSource = buildOrderUrl(
      'https://mostro.network/app/#/order_link?link={mostroLink}',
      { ...sampleOrder, source: validSource },
      relays
    );
    expect(withSource).toBe(
      `https://mostro.network/app/#/order_link?link=${encodeURIComponent(validSource)}`
    );

    // Bare base URL without placeholders auto-appends ?link=
    expect(buildOrderUrl('https://mostro.network/app/#/order_link', sampleOrder, relays)).toBe(url);
    expect(buildOrderUrl('', sampleOrder)).toBeNull();

    // Prevents query/fragment injection via orderId, relays, or source tag
    const injectedOrder = { ...sampleOrder, orderId: 'victim?mostro=evil#frag' };
    const builtInjected = buildOrderUrl(
      'https://mostro.network/app/#/order_link?link={mostroLink}',
      injectedOrder,
      ['wss://relay.example.com?mostro=evil&x=1', 'wss://good.relay']
    );
    expect(builtInjected).not.toBeNull();
    const decodedRef = decodeURIComponent(builtInjected!.split('?link=')[1]);
    expect(decodedRef).toBe(
      `mostro:${encodeURIComponent('victim?mostro=evil#frag')}?relays=wss://good.relay&mostro=${'a'.repeat(64)}`
    );
    expect(
      isValidMostroSource(
        `mostro:abc-123?relays=wss://r&mostro=${'a'.repeat(64)}#evil`,
        sampleOrder
      )
    ).toBe(false);
    expect(
      isValidMostroSource(
        `mostro:abc-123?evil=1&mostro=${'a'.repeat(64)}`,
        sampleOrder
      )
    ).toBe(false);
  });

  it('formats EN and ES order messages with sats range estimates, reputation, optional hashtags, and no UUID/uptime', () => {
    const en = formatOrderMessage({
      order: sampleOrder,
      language: 'EN',
      btcPrice: 100000,
      orderLinkTemplate: 'https://mostro.network/app/#/order_link/{orderId}'
    });

    expect(en.whatsappText).toContain('*🟢 BUY Order (Kmbalache)*');
    expect(en.whatsappText).not.toContain('✅');
    expect(en.whatsappText).toContain('100 - 500 USD');
    expect(en.whatsappText).toContain('(-1.5%)');
    expect(en.whatsappText).toContain('Zelle, Wire');
    expect(en.whatsappText).toContain('⭐ 4.8 (24 reviews) · 200 days');
    expect(en.whatsappText).not.toContain('#BUYUSD');
    expect(en.ctaLabel).toBe('Sell sats on Mostro');
    expect(en.telegramHtml).toContain('<b>🟢 BUY Order (Kmbalache)</b>');
    expect(en.telegramHtml).not.toContain(sampleOrder.orderId);
    expect(en.telegramHtml).not.toContain('#BUYUSD');

    const enWithHashtags = formatOrderMessage({
      order: sampleOrder,
      language: 'EN',
      btcPrice: 100000,
      includeHashtags: true
    });
    expect(enWithHashtags.whatsappText).toContain('#BUYUSD');
    expect(enWithHashtags.telegramHtml).toContain('#BUYUSD');
    expect(enWithHashtags.telegramHtml).not.toContain(sampleOrder.orderId);

    const es = formatOrderMessage({
      order: sampleOrder,
      language: 'ES',
      btcPrice: 100000
    });
    expect(es.whatsappText).toContain('*🟢 Orden de COMPRA (Kmbalache)*');
    expect(es.whatsappText).toContain('24 reseñas');
    expect(es.ctaLabel).toBe('Vender sats en Mostro');
  });

  it('formats Daily Summary in EN & ES with all sections and closing message', () => {
    const node: MostroNodeInfo = {
      pubkey: 'a'.repeat(64),
      npub: 'npub1sample',
      name: 'Kmbalache',
      lastSeenAt: Date.now()
    };

    const summary = formatDailySummary({
      stats: {
        offersByCurrency: {
          USD: {
            buyCount: 4,
            sellCount: 6,
            totalVolumeSats: 2_500_000,
            premiums: {
              buy: { min: -1, max: 2, median: 0.5 },
              sell: { min: 1, max: 4, median: 2.2 }
            }
          }
        },
        nodesSorted: [
          {
            pubkey: 'a'.repeat(64),
            checks: 10,
            healthyChecks: 10,
            healthPercent: 100,
            volumeByCurrency: { USD: 2_500_000 },
            totalVolumeSats: 2_500_000
          }
        ]
      },
      prices: [{ currency: 'USD', price: 95400, change24h: 2.3, source: 'mostro-nostr' }],
      currencies: ['USD'],
      nodesByPubkey: new Map([[node.pubkey, node]]),
      summaryConfig: DailySummaryConfigSchema.parse({
        enabled: true,
        closingMode: 'fixed',
        closingMessage: 'Stay sovereign!'
      }),
      language: 'EN'
    });

    expect(summary.whatsappText).toContain('Mostro Daily Summary');
    expect(summary.whatsappText).toContain('*USD:* 95,400 (+2.3% 24h)');
    expect(summary.whatsappText).toContain('10 (4 BUY | 6 SELL)');
    expect(summary.whatsappText).toContain('2.50M sats');
    expect(summary.whatsappText).toContain('*1. Kmbalache:* 100% ✅');
    expect(summary.whatsappText).toContain('Stay sovereign!');
    expect(summary.telegramHtml).toContain('<b>Mostro Daily Summary');
  });

  it('caps Daily Summary to top 3 currencies by 24h volume and reports omitted count', () => {
    const summary = formatDailySummary({
      stats: {
        offersByCurrency: {
          USD: { buyCount: 2, sellCount: 2, totalVolumeSats: 5_000_000, premiums: { buy: { min: 0, max: 1, median: 0.5 }, sell: { min: 1, max: 2, median: 1.5 } } },
          EUR: { buyCount: 1, sellCount: 2, totalVolumeSats: 3_000_000, premiums: { buy: { min: 0, max: 0, median: 0 }, sell: { min: 1, max: 1, median: 1 } } },
          CZK: { buyCount: 1, sellCount: 1, totalVolumeSats: 2_000_000, premiums: { buy: { min: 0, max: 0, median: 0 }, sell: { min: 1, max: 1, median: 1 } } },
          ARS: { buyCount: 1, sellCount: 0, totalVolumeSats: 500_000, premiums: { buy: { min: 2, max: 2, median: 2 }, sell: { min: null, max: null, median: null } } },
          VES: { buyCount: 0, sellCount: 2, totalVolumeSats: 200_000, premiums: { buy: { min: null, max: null, median: null }, sell: { min: 3, max: 3, median: 3 } } }
        },
        nodesSorted: []
      },
      prices: [
        { currency: 'USD', price: 95000, change24h: 1, source: 'mostro-nostr' },
        { currency: 'EUR', price: 88000, change24h: 1, source: 'mostro-nostr' },
        { currency: 'CZK', price: 2200000, change24h: 1, source: 'mostro-nostr' },
        { currency: 'ARS', price: 110000000, change24h: 1, source: 'mostro-nostr' },
        { currency: 'VES', price: 4800000, change24h: 1, source: 'mostro-nostr' }
      ],
      currencies: ['USD', 'EUR', 'CZK', 'ARS', 'VES'],
      nodesByPubkey: new Map(),
      summaryConfig: DailySummaryConfigSchema.parse({ enabled: true }),
      language: 'EN'
    });

    expect(summary.whatsappText).toContain('Orders USD (24h)');
    expect(summary.whatsappText).toContain('Orders EUR (24h)');
    expect(summary.whatsappText).toContain('Orders CZK (24h)');
    expect(summary.whatsappText).not.toContain('Orders ARS (24h)');
    expect(summary.whatsappText).not.toContain('Orders VES (24h)');
    expect(summary.whatsappText).not.toContain('*ARS:*');
    expect(summary.whatsappText).toContain('+2 more currencies (3 orders)');
  });

  it('respects premiumSource setting (completed_fallback, completed_only, all_listed) in EN and ES', () => {
    const baseStats = {
      offersByCurrency: {
        USD: {
          buyCount: 3,
          sellCount: 3,
          completedBuyCount: 1,
          completedSellCount: 1,
          totalVolumeSats: 1_000_000,
          premiums: {
            buy: { min: 0, max: 20, median: 5.0 },
            sell: { min: 1, max: 30, median: 6.0 }
          },
          completedPremiums: {
            buy: { min: 1, max: 1, median: 1.0 },
            sell: { min: 2, max: 2, median: 2.0 }
          }
        },
        CZK: {
          buyCount: 2,
          sellCount: 1,
          completedBuyCount: 0,
          completedSellCount: 0,
          totalVolumeSats: 500_000,
          premiums: {
            buy: { min: -1, max: 1, median: 0.0 },
            sell: { min: 3, max: 3, median: 3.0 }
          },
          completedPremiums: {
            buy: { min: null, max: null, median: null },
            sell: { min: null, max: null, median: null }
          }
        }
      },
      nodesSorted: []
    };
    const prices = [
      { currency: 'USD', price: 95000, change24h: 0, source: 'mostro-nostr' as const },
      { currency: 'CZK', price: 2200000, change24h: 0, source: 'mostro-nostr' as const }
    ];

    // completed_fallback: uses settled for USD, falls back to listed for CZK
    const fallbackEn = formatDailySummary({
      stats: baseStats,
      prices,
      currencies: ['USD', 'CZK'],
      nodesByPubkey: new Map(),
      summaryConfig: DailySummaryConfigSchema.parse({
        enabled: true,
        premiumSource: 'completed_fallback'
      }),
      language: 'EN'
    });
    expect(fallbackEn.whatsappText).toContain('*Median Premium (settled):* +1.0% (BUY) / +2.0% (SELL)');
    expect(fallbackEn.whatsappText).toContain('*Median Premium (listed):* +0.0% (BUY) / +3.0% (SELL)');

    // completed_only: shows settled for USD and omits premium line for CZK
    const completedOnlyEs = formatDailySummary({
      stats: baseStats,
      prices,
      currencies: ['USD', 'CZK'],
      nodesByPubkey: new Map(),
      summaryConfig: DailySummaryConfigSchema.parse({
        enabled: true,
        premiumSource: 'completed_only'
      }),
      language: 'ES'
    });
    expect(completedOnlyEs.whatsappText).toContain('*Prima Mediana (completadas):* +1.0% (COMPRA) / +2.0% (VENTA)');
    expect(completedOnlyEs.whatsappText).not.toContain('publicadas');
    expect(completedOnlyEs.whatsappText).not.toContain('+3.0%');

    // all_listed: always uses all listed offers even when settled trades exist
    const allListedEn = formatDailySummary({
      stats: baseStats,
      prices,
      currencies: ['USD'],
      nodesByPubkey: new Map(),
      summaryConfig: DailySummaryConfigSchema.parse({
        enabled: true,
        premiumSource: 'all_listed'
      }),
      language: 'EN'
    });
    expect(allListedEn.whatsappText).toContain('*Median Premium (listed):* +5.0% (BUY) / +6.0% (SELL)');
    expect(allListedEn.whatsappText).not.toContain('(settled)');
  });
});
