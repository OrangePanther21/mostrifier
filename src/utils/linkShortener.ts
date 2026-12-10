import { LinkShortenerConfig } from '../config/schema.js';
import { ShortLinkRepository } from '../storage/shortLinkRepo.js';
import { logger, redactSecrets } from './logger.js';
import { TorProxyManager } from './tor.js';

const log = logger.child('shortener');

const EXTERNAL_CACHE_MAX = 2000;
const EXTERNAL_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 64 * 1024;

interface ExternalCacheEntry {
  shortUrl: string;
  expiresAt: number;
}

export interface ShortenerTestResult {
  ok: boolean;
  shortUrl?: string;
  mode: LinkShortenerConfig['mode'];
  latencyMs: number;
  error?: string;
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('URL must use http:// or https://');
  }
  if (!parsed.hostname) {
    throw new Error('URL must include a hostname');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URL must not contain embedded credentials');
  }
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/+$/, '');
}

export function normalizeBuiltinBaseUrl(raw: string): string {
  const normalized = normalizeBaseUrl(raw);
  if (!normalized) return '';
  const parsed = new URL(normalized);
  if (parsed.pathname && parsed.pathname !== '/') {
    throw new Error('Built-in shortener base URL must be a bare domain origin (e.g. https://go.yourdomain.com) with no path');
  }
  return parsed.origin;
}

export function validateShortenerConfig(cfg: LinkShortenerConfig): string | null {
  if (cfg.mode === 'none') return null;
  if (cfg.mode === 'builtin') {
    if (!cfg.builtinBaseUrl.trim()) {
      return 'Built-in shortener requires a public base URL (e.g. https://go.yourdomain.com)';
    }
    try {
      normalizeBuiltinBaseUrl(cfg.builtinBaseUrl);
    } catch (err) {
      return err instanceof Error ? err.message : 'Invalid built-in shortener base URL';
    }
    return null;
  }

  // External shortener
  if (!cfg.privacyWarningAccepted) {
    return 'Please acknowledge the third-party privacy notice before enabling an external link shortener';
  }
  if (cfg.externalProvider !== 'isgd') {
    if (!cfg.externalApiUrl.trim()) {
      return `External shortener (${cfg.externalProvider}) requires an API URL`;
    }
    try {
      normalizeBaseUrl(cfg.externalApiUrl);
    } catch (err) {
      return err instanceof Error ? err.message : 'Invalid external shortener API URL';
    }
  }
  if (cfg.externalProvider === 'shlink' && !cfg.externalApiKey.trim()) {
    return 'Shlink requires an API key';
  }
  return null;
}

export function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      Boolean(parsed.hostname) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

const MAX_SHORT_URL_LENGTH = 2048;

/**
 * Validates a short URL returned by an external shortener before it is placed into
 * chat messages. The WHATWG URL parser silently strips tabs/newlines, so a plain
 * `new URL()` check is not enough: reject whitespace/control characters outright so
 * a misbehaving shortener cannot inject extra lines or text into a notification.
 */
export function sanitizeShortUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SHORT_URL_LENGTH) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return isValidHttpUrl(trimmed) ? trimmed : null;
}

function truncateText(text: string, max = 160): string {
  const flat = text.replace(/[\r\n\t]+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function parseJsonBody(body: string, label: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`${label} returned an invalid JSON response`);
  }
}

function safeNormalizeUrl(raw: string): string {
  try {
    return normalizeBaseUrl(raw);
  } catch {
    return raw.trim();
  }
}

/**
 * Decides which external API key to use for a candidate config. A saved key is only
 * carried over while the provider and API URL are unchanged; otherwise it would be
 * sent to a different endpoint than the one the operator originally trusted it with.
 */
export function resolveExternalApiKey(
  current: LinkShortenerConfig,
  incoming: Partial<LinkShortenerConfig>
): string {
  if (typeof incoming.externalApiKey === 'string' && incoming.externalApiKey.trim()) {
    return incoming.externalApiKey.trim();
  }
  const provider = incoming.externalProvider ?? current.externalProvider;
  const apiUrl = typeof incoming.externalApiUrl === 'string' ? incoming.externalApiUrl : current.externalApiUrl;
  const sameEndpoint =
    provider === current.externalProvider &&
    safeNormalizeUrl(apiUrl) === safeNormalizeUrl(current.externalApiUrl);
  return sameEndpoint ? current.externalApiKey : '';
}

async function readBodyCapped(resp: Response, maxBytes: number): Promise<string> {
  const declared = Number(resp.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await resp.body?.cancel().catch(() => undefined);
    throw new Error('Shortener response exceeded maximum size limit');
  }
  if (!resp.body) return '';
  const reader = resp.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error('Shortener response exceeded maximum size limit');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class LinkShortenerService {
  private readonly externalCache = new Map<string, ExternalCacheEntry>();
  private readonly externalInFlight = new Map<string, Promise<string | null>>();

  constructor(
    private readonly shortLinkRepo: ShortLinkRepository,
    private readonly torProxy?: TorProxyManager
  ) {}

  /**
   * Shortens `longUrl` according to `cfg`. Always falls back safely to `longUrl`
   * on any misconfiguration or network error so order notifications are never blocked.
   */
  async shorten(longUrl: string, orderKey: string, cfg: LinkShortenerConfig): Promise<string> {
    if (!longUrl || !isValidHttpUrl(longUrl) || cfg.mode === 'none') {
      return longUrl;
    }

    const validationError = validateShortenerConfig(cfg);
    if (validationError) {
      log.warn('Skipping link shortening due to invalid configuration', { reason: validationError });
      return longUrl;
    }

    if (cfg.mode === 'builtin') {
      try {
        return this.shortenBuiltin(longUrl, orderKey, cfg);
      } catch (err) {
        log.warn('Built-in link shortener failed; using original order URL', {
          error: redactSecrets(err instanceof Error ? err.message : String(err))
        });
        return longUrl;
      }
    }

    try {
      const shortened = await this.shortenExternal(longUrl, cfg);
      return shortened ?? longUrl;
    } catch (err) {
      log.warn('External link shortener failed; using original order URL', {
        provider: cfg.externalProvider,
        error: redactSecrets(err instanceof Error ? err.message : String(err))
      });
      return longUrl;
    }
  }

  /**
   * Tests a candidate shortener config (without saving it). Returns a preview short URL or error.
   */
  async testConfig(cfg: LinkShortenerConfig, sampleLongUrl: string): Promise<ShortenerTestResult> {
    const started = Date.now();
    if (cfg.mode === 'none') {
      return {
        ok: false,
        mode: cfg.mode,
        latencyMs: Date.now() - started,
        error: 'Link shortening is currently disabled'
      };
    }

    const validationError = validateShortenerConfig(cfg);
    if (validationError) {
      return {
        ok: false,
        mode: cfg.mode,
        latencyMs: Date.now() - started,
        error: validationError
      };
    }

    try {
      if (cfg.mode === 'builtin') {
        const base = normalizeBuiltinBaseUrl(cfg.builtinBaseUrl);
        // Create a real short-lived test entry so the operator can verify their reverse proxy
        const row = this.shortLinkRepo.getOrCreate('__test__:shortener', sampleLongUrl, 15 * 60 * 1000);
        return {
          ok: true,
          mode: 'builtin',
          shortUrl: `${base}/o/${row.code}`,
          latencyMs: Date.now() - started
        };
      }

      const shortUrl = await this.callExternalProvider(sampleLongUrl, cfg);
      if (!shortUrl) {
        return {
          ok: false,
          mode: 'external',
          latencyMs: Date.now() - started,
          error: 'Shortener did not return a valid http(s) short URL'
        };
      }
      return {
        ok: true,
        mode: 'external',
        shortUrl,
        latencyMs: Date.now() - started
      };
    } catch (err) {
      return {
        ok: false,
        mode: cfg.mode,
        latencyMs: Date.now() - started,
        error: redactSecrets(err instanceof Error ? err.message : String(err))
      };
    }
  }

  private shortenBuiltin(longUrl: string, orderKey: string, cfg: LinkShortenerConfig): string {
    const base = normalizeBuiltinBaseUrl(cfg.builtinBaseUrl);
    const ttlMs = Math.max(1, cfg.builtinTtlDays || 7) * 24 * 60 * 60 * 1000;
    const row = this.shortLinkRepo.getOrCreate(orderKey, longUrl, ttlMs);
    return `${base}/o/${row.code}`;
  }

  private async shortenExternal(longUrl: string, cfg: LinkShortenerConfig): Promise<string | null> {
    const cacheKey = `${cfg.externalProvider}|${cfg.externalApiUrl}|${cfg.externalDomain}|${longUrl}`;
    const now = Date.now();
    const cached = this.externalCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.shortUrl;
    }
    if (cached) {
      this.externalCache.delete(cacheKey);
    }

    const pending = this.externalInFlight.get(cacheKey);
    if (pending) return pending;

    const promise = this.callExternalProvider(longUrl, cfg)
      .then((shortUrl) => {
        if (shortUrl) {
          this.setExternalCache(cacheKey, shortUrl, Date.now() + EXTERNAL_CACHE_TTL_MS);
        }
        return shortUrl;
      })
      .finally(() => {
        this.externalInFlight.delete(cacheKey);
      });

    this.externalInFlight.set(cacheKey, promise);
    return promise;
  }

  private setExternalCache(key: string, shortUrl: string, expiresAt: number): void {
    if (this.externalCache.size >= EXTERNAL_CACHE_MAX) {
      const now = Date.now();
      for (const [k, v] of this.externalCache) {
        if (v.expiresAt <= now) this.externalCache.delete(k);
      }
      while (this.externalCache.size >= EXTERNAL_CACHE_MAX) {
        const oldestKey = this.externalCache.keys().next().value;
        if (oldestKey === undefined) break;
        this.externalCache.delete(oldestKey);
      }
    }
    this.externalCache.set(key, { shortUrl, expiresAt });
  }

  private async httpRequest(
    url: string,
    options: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string } = {}
  ): Promise<{ ok: boolean; status: number; body: string }> {
    const headers: Record<string, string> = {
      'User-Agent': 'Mostrifier/1.0',
      ...(options.headers || {})
    };
    const method = options.method || 'GET';

    // Route external shortener traffic over Tor when Tor outbound HTTP (prices) is active.
    if (this.torProxy?.isActiveFor('prices')) {
      const agent = this.torProxy.getAgentFor('prices')!;
      return TorProxyManager.requestWithAgent(url, agent, {
        method,
        headers,
        body: options.body,
        timeoutMs: REQUEST_TIMEOUT_MS,
        maxBytes: MAX_RESPONSE_BYTES
      });
    }

    const resp = await fetch(url, {
      method,
      headers,
      body: options.body,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    const text = await readBodyCapped(resp, MAX_RESPONSE_BYTES);
    return { ok: resp.ok, status: resp.status, body: text };
  }

  private async callExternalProvider(longUrl: string, cfg: LinkShortenerConfig): Promise<string | null> {
    switch (cfg.externalProvider) {
      case 'isgd': {
        const endpoint = `https://is.gd/create.php?format=simple&url=${encodeURIComponent(longUrl)}`;
        const res = await this.httpRequest(endpoint, { method: 'GET', headers: { Accept: 'text/plain' } });
        if (!res.ok) {
          throw new Error(truncateText(res.body) || `is.gd returned HTTP ${res.status}`);
        }
        return sanitizeShortUrl(res.body);
      }

      case 'shlink': {
        const base = normalizeBaseUrl(cfg.externalApiUrl);
        const endpoint = `${base}/rest/v3/short-urls`;
        const payload: Record<string, unknown> = {
          longUrl,
          findIfExists: true
        };
        if (cfg.externalDomain.trim()) {
          payload.domain = cfg.externalDomain.trim();
        }
        const res = await this.httpRequest(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-Api-Key': cfg.externalApiKey.trim()
          },
          body: JSON.stringify(payload)
        });
        if (!res.ok) {
          throw new Error(`Shlink returned HTTP ${res.status}`);
        }
        const data = parseJsonBody(res.body, 'Shlink') as { shortUrl?: unknown } | null;
        return sanitizeShortUrl(data?.shortUrl);
      }

      case 'yourls': {
        const endpoint = normalizeBaseUrl(cfg.externalApiUrl);
        const params = new URLSearchParams({
          action: 'shorturl',
          format: 'json',
          url: longUrl
        });
        if (cfg.externalApiKey.trim()) {
          params.set('signature', cfg.externalApiKey.trim());
        }
        const res = await this.httpRequest(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json'
          },
          body: params.toString()
        });
        if (!res.ok) {
          throw new Error(`YOURLS returned HTTP ${res.status}`);
        }
        const data = parseJsonBody(res.body, 'YOURLS') as { shorturl?: unknown; message?: unknown } | null;
        const shortUrl = sanitizeShortUrl(data?.shorturl);
        if (shortUrl) return shortUrl;
        throw new Error(
          typeof data?.message === 'string' && data.message
            ? `YOURLS: ${truncateText(data.message)}`
            : 'YOURLS did not return a shorturl'
        );
      }

      case 'custom': {
        const endpoint = normalizeBaseUrl(cfg.externalApiUrl);
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/plain'
        };
        if (cfg.externalApiKey.trim()) {
          headers.Authorization = `Bearer ${cfg.externalApiKey.trim()}`;
        }
        const res = await this.httpRequest(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({ url: longUrl })
        });
        if (!res.ok) {
          throw new Error(`Custom shortener returned HTTP ${res.status}`);
        }
        const trimmed = res.body.trim();
        if (/^https?:\/\//i.test(trimmed)) return sanitizeShortUrl(trimmed);
        const data = parseJsonBody(trimmed, 'Custom shortener') as {
          shortUrl?: unknown;
          short_url?: unknown;
          shorturl?: unknown;
          link?: unknown;
          url?: unknown;
        } | null;
        return sanitizeShortUrl(
          data?.shortUrl ?? data?.short_url ?? data?.shorturl ?? data?.link ?? data?.url
        );
      }
    }
  }
}
