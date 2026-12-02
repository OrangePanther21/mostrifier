import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import {
  computeMakerDays,
  MOSTRO_KINDS,
  parseExchangeRatesEvent,
  parseNodeInfoEvent,
  parseOrderEvent,
  parseRatingTag,
  parseRelayListEvent,
  sanitizeRelayUrl
} from '../src/nostr/parser.js';

function makeSignedEvent(kind: number, tags: string[][], content = '') {
  const sk = generateSecretKey();
  return finalizeEvent(
    {
      kind,
      created_at: Math.floor(Date.now() / 1000),
      tags,
      content
    },
    sk
  );
}

describe('NIP-69 Mostro Parser', () => {
  it('parses a valid signed Mostro sell range order with rating and Cashu mint', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const ev = makeSignedEvent(MOSTRO_KINDS.ORDER, [
      ['d', 'order-123'],
      ['k', 'sell'],
      ['f', 'EUR'],
      ['s', 'pending'],
      ['amt', '0'],
      ['fa', '50', '250'],
      ['pm', 'SEPA Instant', 'Revolut'],
      ['premium', '2.5'],
      [
        'rating',
        JSON.stringify(['rating', { total_reviews: 12, total_rating: 4.9, since: nowSec - 90 * 86400, days: 50 }])
      ],
      ['network', 'mainnet'],
      ['layer', 'lightning'],
      ['cashu_mint_url', 'https://mint.example.com'],
      ['published_at', String(nowSec - 60)],
      ['expires_at', String(nowSec + 3600)],
      ['y', 'mostro', 'EuroMostro'],
      ['z', 'order']
    ]);

    const parsed = parseOrderEvent(ev);
    expect(parsed).not.toBeNull();
    expect(parsed!.orderId).toBe('order-123');
    expect(parsed!.kind).toBe('sell');
    expect(parsed!.status).toBe('pending');
    expect(parsed!.fiatCode).toBe('EUR');
    expect(parsed!.isRange).toBe(true);
    expect(parsed!.minAmount).toBe(50);
    expect(parsed!.maxAmount).toBe(250);
    expect(parsed!.satsAmount).toBeNull();
    expect(parsed!.premium).toBe(2.5);
    expect(parsed!.paymentMethods).toEqual(['SEPA Instant', 'Revolut']);
    expect(parsed!.nodeName).toBe('EuroMostro');
    expect(parsed!.cashuMintUrl).toBe('https://mint.example.com');
    expect(parsed!.rating?.totalReviews).toBe(12);
    // Must prefer `since` (90 days) over deprecated `days` (50)
    expect(computeMakerDays(parsed!.rating, nowSec * 1000)).toBe(90);
  });

  it('rejects events with tampered signatures', () => {
    const ev = makeSignedEvent(MOSTRO_KINDS.ORDER, [
      ['d', 'order-tampered'],
      ['k', 'buy'],
      ['f', 'USD'],
      ['s', 'pending'],
      ['fa', '100'],
      ['y', 'mostro'],
      ['z', 'order']
    ]);
    const tampered = JSON.parse(JSON.stringify(ev));
    tampered.content = 'tampered';
    expect(parseOrderEvent(tampered)).toBeNull();
  });

  it('ignores non-Mostro NIP-69 events', () => {
    const ev = makeSignedEvent(MOSTRO_KINDS.ORDER, [
      ['d', 'other-1'],
      ['k', 'buy'],
      ['f', 'USD'],
      ['s', 'pending'],
      ['fa', '100'],
      ['y', 'lnp2pbot'],
      ['z', 'order']
    ]);
    expect(parseOrderEvent(ev)).toBeNull();
  });

  it('supports bare NIP-69 rating objects and empty objects', () => {
    expect(parseRatingTag('{}')).toBeNull();
    const bare = parseRatingTag(JSON.stringify({ total_reviews: 5, total_rating: 4.5, days: 40 }));
    expect(bare).toEqual({ totalReviews: 5, totalRating: 4.5, days: 40 });
    expect(computeMakerDays(bare)).toBe(40);
  });

  it('parses Mostro node info (kind 38385) and exchange rates (kind 30078)', () => {
    const infoEv = makeSignedEvent(MOSTRO_KINDS.INFO, [
      ['d', 'pubkey'],
      ['mostro_version', '0.19.0'],
      ['fee', '0.006'],
      ['fiat_currencies_accepted', 'USD,EUR,ARS'],
      ['protocol_version', '2'],
      ['escrow_mode', 'lightning'],
      ['maintenance_mode', 'false'],
      ['y', 'mostro', 'Mostro Alpha'],
      ['z', 'info']
    ]);
    const info = parseNodeInfoEvent(infoEv);
    expect(info).not.toBeNull();
    expect(info!.name).toBe('Mostro Alpha');
    expect(info!.fee).toBe(0.006);
    expect(info!.fiatCurrencies).toEqual(['USD', 'EUR', 'ARS']);
    expect(info!.protocolVersion).toBe('2');

    const ratesEv = makeSignedEvent(
      MOSTRO_KINDS.EXCHANGE_RATES,
      [
        ['d', 'mostro-rates'],
        ['source', 'yadio'],
        ['expiration', String(Math.floor(Date.now() / 1000) + 3600)]
      ],
      JSON.stringify({ BTC: { USD: 95000, EUR: 88000 } })
    );
    const rates = parseExchangeRatesEvent(ratesEv);
    expect(rates).not.toBeNull();
    expect(rates!.rates.USD).toBe(95000);
    expect(rates!.rates.EUR).toBe(88000);
  });

  it('sanitizes NIP-65 relay URLs to block private/local addresses by default', () => {
    expect(sanitizeRelayUrl('wss://relay.mostro.network/')).toBe('wss://relay.mostro.network');
    expect(sanitizeRelayUrl('ws://127.0.0.1:8080', false)).toBeNull();
    expect(sanitizeRelayUrl('wss://192.168.1.50', false)).toBeNull();
    expect(sanitizeRelayUrl('ws://127.0.0.1:8080', true)).toBe('ws://127.0.0.1:8080');

    const relayEv = makeSignedEvent(MOSTRO_KINDS.RELAY_LIST, [
      ['r', 'wss://relay.mostro.network/'],
      ['r', 'ws://localhost:7777'],
      ['r', 'wss://nos.lol']
    ]);
    expect(parseRelayListEvent(relayEv, false)).toEqual(['wss://relay.mostro.network', 'wss://nos.lol']);
  });
});
