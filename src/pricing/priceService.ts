import { ExchangeRatesPayload } from '../nostr/types.js';
import { logger } from '../utils/logger.js';

const log = logger.child('pricing');

export interface CurrencyPriceData {
  currency: string;
  price: number | null;
  change24h: number | null;
  source: 'mostro-nostr' | 'yadio' | 'none';
}

interface CachedRates {
  rates: Record<string, number>;
  updatedAt: number;
}

/**
 * Resolves BTC/fiat exchange rates.
 * Prefers live Mostro kind 30078 rate events from Nostr relays,
 * and falls back to Yadio public API (also used for 24h price change).
 */
export class PriceService {
  private nostrRates: CachedRates | null = null;
  private yadioCache = new Map<string, { price: number; fetchedAt: number }>();
  private readonly nostrTtlMs = 20 * 60 * 1000;
  private readonly yadioTtlMs = 5 * 60 * 1000;

  updateFromNostr(payload: ExchangeRatesPayload): void {
    if (!this.nostrRates || payload.publishedAt >= this.nostrRates.updatedAt) {
      this.nostrRates = {
        rates: { ...(this.nostrRates?.rates || {}), ...payload.rates },
        updatedAt: payload.publishedAt
      };
      log.debug(`Updated Nostr exchange rates (${Object.keys(payload.rates).length} currencies)`);
    }
  }

  getCachedBtcPrice(currency: string): number | null {
    const code = currency.toUpperCase();
    if (this.nostrRates && Date.now() - this.nostrRates.updatedAt < this.nostrTtlMs) {
      const val = this.nostrRates.rates[code];
      if (val && val > 0) return val;
    }
    const yadio = this.yadioCache.get(code);
    if (yadio && Date.now() - yadio.fetchedAt < this.yadioTtlMs) {
      return yadio.price;
    }
    return null;
  }

  async getBtcPrice(currency: string): Promise<{ price: number | null; source: CurrencyPriceData['source'] }> {
    const code = currency.toUpperCase();

    if (code === 'BTC' || code === 'LBTC' || code === 'RBTC') {
      return { price: 100_000_000, source: 'mostro-nostr' };
    }

    if (this.nostrRates && Date.now() - this.nostrRates.updatedAt < this.nostrTtlMs) {
      const val = this.nostrRates.rates[code];
      if (val && val > 0) {
        return { price: val, source: 'mostro-nostr' };
      }
    }

    const cached = this.yadioCache.get(code);
    if (cached && Date.now() - cached.fetchedAt < this.yadioTtlMs) {
      return { price: cached.price, source: 'yadio' };
    }

    // Stablecoins pegged to USD
    const queryCode = code === 'USDT' || code === 'USDC' ? 'USD' : code;

    try {
      const resp = await fetch(`https://api.yadio.io/exrates/${encodeURIComponent(queryCode)}`, {
        headers: { Accept: 'application/json', 'User-Agent': 'Mostrifier/1.0' },
        signal: AbortSignal.timeout(8000)
      });
      if (!resp.ok) {
        return { price: null, source: 'none' };
      }
      const data = (await resp.json()) as { BTC?: number };
      if (typeof data.BTC === 'number' && Number.isFinite(data.BTC) && data.BTC > 0) {
        this.yadioCache.set(code, { price: data.BTC, fetchedAt: Date.now() });
        return { price: data.BTC, source: 'yadio' };
      }
      return { price: null, source: 'none' };
    } catch (err) {
      log.debug(`Yadio rate fetch failed for ${code}`, {
        error: err instanceof Error ? err.message : String(err)
      });
      return { price: null, source: 'none' };
    }
  }

  async getPriceWithMovement(currency: string, includeMovement = true): Promise<CurrencyPriceData> {
    const code = currency.toUpperCase();
    const { price, source } = await this.getBtcPrice(code);

    let change24h: number | null = null;
    if (price && includeMovement && !['BTC', 'LBTC', 'RBTC'].includes(code)) {
      const queryCode = code === 'USDT' || code === 'USDC' ? 'USD' : code;
      try {
        const resp = await fetch(`https://api.yadio.io/today/24/${encodeURIComponent(queryCode)}`, {
          headers: { Accept: 'application/json', 'User-Agent': 'Mostrifier/1.0' },
          signal: AbortSignal.timeout(8000)
        });
        if (resp.ok) {
          const data = (await resp.json()) as Array<{ avg24?: number }>;
          if (Array.isArray(data) && data.length > 0) {
            const oldest = data[data.length - 1];
            if (oldest?.avg24 && oldest.avg24 > 0) {
              change24h = ((price - oldest.avg24) / oldest.avg24) * 100;
            }
          }
        }
      } catch (err) {
        log.debug(`Yadio 24h delta fetch failed for ${code}`, {
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }

    return { currency: code, price, change24h, source };
  }

  async getMultiplePrices(currencies: string[], includeMovement = true): Promise<CurrencyPriceData[]> {
    const unique = Array.from(new Set(currencies.map((c) => c.toUpperCase())));
    const results: CurrencyPriceData[] = [];
    for (const code of unique) {
      results.push(await this.getPriceWithMovement(code, includeMovement));
      if (unique.length > 4) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    return results;
  }

  estimateSats(fiatAmount: number, currency: string, premiumPct = 0): number | null {
    const btcPrice = this.getCachedBtcPrice(currency);
    if (!btcPrice || btcPrice <= 0) return null;
    const adjustedPrice = btcPrice * (1 + premiumPct / 100);
    if (adjustedPrice <= 0) return null;
    return Math.round((fiatAmount / adjustedPrice) * 100_000_000);
  }
}
