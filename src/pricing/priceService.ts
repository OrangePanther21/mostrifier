import { ExchangeRatesPayload } from '../nostr/types.js';
import { logger } from '../utils/logger.js';
import { TorProxyManager } from '../utils/tor.js';

const log = logger.child('pricing');

export interface CurrencyPriceData {
  currency: string;
  price: number | null;
  change24h: number | null;
  source: 'mostro-nostr' | 'yadio' | 'none';
}

interface NostrRate {
  price: number;
  publishedAt: number;
  /** Local clock value; never supplied by a relay. */
  receivedAt: number;
}

interface YadioCacheEntry {
  price: number | null;
  fetchedAt: number;
}

type PriceResult = { price: number | null; source: CurrencyPriceData['source'] };

const CURRENCY_CODE = /^[A-Z0-9]{2,16}$/;
const MAX_RATE = 1e15;
const MAX_RATES_PER_UPDATE = 128;
const MAX_RATES_PER_NODE = 128;
const MAX_NOSTR_NODES = 512;

/** Resolves BTC/fiat exchange rates from independent Mostro nodes and Yadio. */
export class PriceService {
  /** node pubkey -> currency -> observation; no relay-controlled global timestamp. */
  private nostrRates = new Map<string, Map<string, NostrRate>>();
  private trustedNostrNodes = new Set<string>();
  private yadioCache = new Map<string, YadioCacheEntry>();
  private yadioInFlight = new Map<string, Promise<PriceResult>>();
  private readonly nostrTtlMs = 20 * 60 * 1000;
  private readonly yadioTtlMs = 5 * 60 * 1000;
  private readonly yadioNegativeTtlMs = 30 * 1000;
  private torProxy?: TorProxyManager;

  constructor(torProxy?: TorProxyManager) {
    this.torProxy = torProxy;
  }

  setTorProxy(torProxy?: TorProxyManager): void {
    this.torProxy = torProxy;
  }

  private async fetchJson(url: string): Promise<{ ok: boolean; data: unknown }> {
    const headers = { Accept: 'application/json', 'User-Agent': 'Mostrifier/1.0' };
    if (this.torProxy?.isActiveFor('prices')) {
      const agent = this.torProxy.getAgentFor('prices')!;
      const res = await TorProxyManager.requestWithAgent(url, agent, {
        headers,
        timeoutMs: 15_000,
        maxBytes: 512 * 1024
      });
      if (!res.ok) return { ok: false, data: null };
      return { ok: true, data: JSON.parse(res.body) };
    }
    const resp = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(8000)
    });
    if (!resp.ok) return { ok: false, data: null };
    return { ok: true, data: await resp.json() };
  }

  setTrustedNostrNodes(nodes: Iterable<string>): void {
    this.trustedNostrNodes = new Set(Array.from(nodes, (node) => node.toLowerCase()));
    for (const node of this.nostrRates.keys()) {
      if (!this.trustedNostrNodes.has(node)) this.nostrRates.delete(node);
    }
  }

  updateFromNostr(payload: ExchangeRatesPayload): void {
    try {
      if (!payload || typeof payload !== 'object') return;
      const now = Date.now();
      const publishedAt = payload.publishedAt;
      const nodePubkey = typeof payload.nodePubkey === 'string'
        ? payload.nodePubkey.trim().toLowerCase()
        : '';
      if (
        !nodePubkey ||
        nodePubkey.length > 128 ||
        /[\u0000-\u001f\u007f]/.test(nodePubkey) ||
        !Number.isSafeInteger(publishedAt) ||
        publishedAt < 0 ||
        publishedAt > now ||
        publishedAt <= now - this.nostrTtlMs
      ) {
        // In particular, a future timestamp cannot displace or suppress valid
        // observations from this or any other node.
        return;
      }
      if (!this.trustedNostrNodes.has(nodePubkey)) return;
      if (!payload.rates || typeof payload.rates !== 'object' || Array.isArray(payload.rates)) return;
      const entries = Object.entries(payload.rates);
      if (entries.length === 0 || entries.length > MAX_RATES_PER_UPDATE) return;

      const validEntries: Array<[string, number]> = [];
      for (const [rawCode, rawPrice] of entries) {
        const code = rawCode.trim().toUpperCase();
        if (
          CURRENCY_CODE.test(code) &&
          typeof rawPrice === 'number' &&
          Number.isFinite(rawPrice) &&
          rawPrice > 0 &&
          rawPrice <= MAX_RATE
        ) {
          validEntries.push([code, rawPrice]);
        }
      }
      if (validEntries.length === 0) return;

      let nodeRates = this.nostrRates.get(nodePubkey);
      if (!nodeRates) {
        if (this.nostrRates.size >= MAX_NOSTR_NODES) {
          const oldest = this.nostrRates.keys().next().value as string | undefined;
          if (oldest !== undefined) this.nostrRates.delete(oldest);
        }
        nodeRates = new Map<string, NostrRate>();
        this.nostrRates.set(nodePubkey, nodeRates);
      }

      let accepted = 0;
      for (const [code, price] of validEntries) {
        const previous = nodeRates.get(code);
        if (previous && previous.publishedAt > now) {
          // Defensive cleanup for observations created by an older version.
          nodeRates.delete(code);
        } else if (previous && publishedAt <= previous.publishedAt) {
          // Older and replayed observations must not refresh receivedAt.
          continue;
        }
        if (!nodeRates.has(code) && nodeRates.size >= MAX_RATES_PER_NODE) {
          const oldest = nodeRates.keys().next().value as string | undefined;
          if (oldest !== undefined) nodeRates.delete(oldest);
        }
        nodeRates.set(code, { price, publishedAt, receivedAt: now });
        accepted += 1;
      }
      if (accepted > 0) {
        log.debug(`Updated Nostr exchange rates (${accepted} currencies from ${nodePubkey})`);
      } else if (nodeRates.size === 0) {
        this.nostrRates.delete(nodePubkey);
      }
    } catch {
      // Direct callers can supply malformed objects too; pricing must remain
      // best-effort and never throw from a relay event handler.
    }
  }

  private freshNostrPrice(code: string, now = Date.now()): number | null {
    const values: number[] = [];
    for (const [node, nodeRates] of this.nostrRates.entries()) {
      if (!this.trustedNostrNodes.has(node)) continue;
      const observation = nodeRates.get(code);
      if (!observation) continue;
      const receivedAge = now - observation.receivedAt;
      if (
        observation.publishedAt > now ||
        receivedAge < 0 ||
        receivedAge >= this.nostrTtlMs
      ) {
        if (receivedAge >= this.nostrTtlMs || observation.publishedAt > now) nodeRates.delete(code);
        continue;
      }
      values.push(observation.price);
    }
    if (values.length === 0) return null;

    // A median prevents one compromised node from moving the displayed rate.
    values.sort((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    const median = values.length % 2 === 1
      ? values[middle]
      : (values[middle - 1] + values[middle]) / 2;
    return Number.isFinite(median) && median > 0 ? median : null;
  }

  private readYadioCache(code: string, now = Date.now()): number | null | undefined {
    const cached = this.yadioCache.get(code);
    if (!cached) return undefined;
    const age = now - cached.fetchedAt;
    const ttl = cached.price === null ? this.yadioNegativeTtlMs : this.yadioTtlMs;
    if (age >= 0 && age < ttl) return cached.price;
    this.yadioCache.delete(code);
    return undefined;
  }

  getCachedBtcPrice(currency: string): number | null {
    if (typeof currency !== 'string') return null;
    const code = currency.trim().toUpperCase();
    const nostr = this.freshNostrPrice(code);
    if (nostr !== null) return nostr;
    return this.readYadioCache(code) ?? null;
  }

  async getBtcPrice(currency: string): Promise<PriceResult> {
    const code = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
    if (code === 'BTC' || code === 'LBTC' || code === 'RBTC') {
      return { price: 100_000_000, source: 'mostro-nostr' };
    }
    if (!CURRENCY_CODE.test(code)) return { price: null, source: 'none' };

    const nostr = this.freshNostrPrice(code);
    if (nostr !== null) return { price: nostr, source: 'mostro-nostr' };

    const cached = this.readYadioCache(code);
    if (cached !== undefined) {
      return { price: cached, source: cached === null ? 'none' : 'yadio' };
    }

    const inFlight = this.yadioInFlight.get(code);
    if (inFlight) return inFlight;

    let request: Promise<PriceResult>;
    request = this.fetchYadio(code).finally(() => {
      if (this.yadioInFlight.get(code) === request) this.yadioInFlight.delete(code);
    });
    this.yadioInFlight.set(code, request);
    return request;
  }

  private async fetchYadio(code: string): Promise<PriceResult> {
    // Stablecoins pegged to USD
    const queryCode = code === 'USDT' || code === 'USDC' ? 'USD' : code;
    try {
      const resp = await this.fetchJson(`https://api.yadio.io/exrates/${encodeURIComponent(queryCode)}`);
      if (resp.ok) {
        const data: unknown = resp.data;
        const btc = data && typeof data === 'object' && !Array.isArray(data)
          ? (data as { BTC?: unknown }).BTC
          : undefined;
        if (typeof btc === 'number' && Number.isFinite(btc) && btc > 0 && btc <= MAX_RATE) {
          this.yadioCache.set(code, { price: btc, fetchedAt: Date.now() });
          return { price: btc, source: 'yadio' };
        }
      }
    } catch (err) {
      log.debug(`Yadio rate fetch failed for ${code}`, {
        error: err instanceof Error ? err.message : String(err)
      });
    }

    // Failed HTTP responses, invalid JSON, and invalid rates share a short
    // negative cache so an unavailable service cannot cause a request storm.
    this.yadioCache.set(code, { price: null, fetchedAt: Date.now() });
    return { price: null, source: 'none' };
  }

  async getPriceWithMovement(currency: string, includeMovement = true): Promise<CurrencyPriceData> {
    const code = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
    const { price, source } = await this.getBtcPrice(code);

    let change24h: number | null = null;
    if (price !== null && includeMovement && !['BTC', 'LBTC', 'RBTC'].includes(code)) {
      const queryCode = code === 'USDT' || code === 'USDC' ? 'USD' : code;
      try {
        const resp = await this.fetchJson(`https://api.yadio.io/today/24/${encodeURIComponent(queryCode)}`);
        if (resp.ok) {
          const data: unknown = resp.data;
          if (Array.isArray(data) && data.length > 0) {
            const oldest = data[data.length - 1] as { avg24?: unknown };
            if (typeof oldest?.avg24 === 'number' && Number.isFinite(oldest.avg24) && oldest.avg24 > 0) {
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
    const unique = Array.from(new Set(currencies.map((currency) => currency.toUpperCase())));
    const results: CurrencyPriceData[] = [];
    for (const code of unique) {
      results.push(await this.getPriceWithMovement(code, includeMovement));
      if (unique.length > 4) {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
    return results;
  }

  estimateSats(fiatAmount: number, currency: string, premiumPct = 0): number | null {
    if (!Number.isFinite(fiatAmount) || !Number.isFinite(premiumPct)) return null;
    const btcPrice = this.getCachedBtcPrice(currency);
    if (!btcPrice || btcPrice <= 0) return null;
    const adjustedPrice = btcPrice * (1 + premiumPct / 100);
    if (!Number.isFinite(adjustedPrice) || adjustedPrice <= 0) return null;
    const sats = Math.round((fiatAmount / adjustedPrice) * 100_000_000);
    return Number.isSafeInteger(sats) ? sats : null;
  }
}
