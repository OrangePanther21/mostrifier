import http from 'node:http';
import https from 'node:https';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { TorConfig } from '../config/schema.js';
import { logger, redactSecrets } from './logger.js';

const log = logger.child('tor');

/**
 * Validates and normalizes a Tor SOCKS proxy URL.
 * Automatically upgrades `socks5://` to `socks5h://` so DNS resolution always
 * happens remotely through Tor (preventing clearnet DNS leaks).
 */
export function normalizeTorProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'socks5h:' && parsed.protocol !== 'socks5:') {
    throw new Error('Tor proxy URL must use socks5h:// (or socks5://)');
  }
  if (!parsed.hostname) {
    throw new Error('Tor proxy URL must include a hostname');
  }
  try {
    // socks-proxy-agent percent-decodes credentials and throws on bad escapes.
    decodeURIComponent(parsed.username);
    decodeURIComponent(parsed.password);
  } catch {
    throw new Error('Tor proxy URL credentials contain an invalid percent-escape (encode "%" as "%25")');
  }
  if (!parsed.port) {
    parsed.port = '9050';
  }
  parsed.protocol = 'socks5h:';
  parsed.pathname = '';
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/+$/, '');
}

export function isOnionHostname(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/\.$/, '');
  return clean.endsWith('.onion') && clean.length > '.onion'.length;
}

/**
 * Masks credentials embedded in a Tor proxy URL for API responses so secrets
 * are never returned in plain text while preserving host/port visibility.
 */
export function maskTorProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (!parsed.username && !parsed.password) return trimmed;
    parsed.username = '';
    parsed.password = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return trimmed.replace(/\/\/[^/@\s]*@/, '//');
  }
}

export function hasTorProxyCredentials(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return Boolean(parsed.username || parsed.password);
  } catch {
    return /\/\/[^/@\s]*@/.test(trimmed);
  }
}

export interface TorTestResult {
  ok: boolean;
  isTor: boolean;
  ip?: string;
  latencyMs: number;
  error?: string;
}

/**
 * Centralized outbound Tor SOCKS5H proxy helper.
 *
 * Fail-closed design: when `enabled` is true, outbound connections for enabled
 * targets ALWAYS receive a `SocksProxyAgent` pointing at the configured
 * `socks5h://` endpoint — never silently falling back to clearnet.
 */
export class TorProxyManager {
  private enabled = false;
  private proxyUrl = 'socks5h://127.0.0.1:9050';
  private routeNostr = true;
  private routePrices = true;
  private routeTelegram = true;
  private routeWhatsApp = false;
  private agent: SocksProxyAgent | null = null;
  private configError: string | null = null;

  configure(cfg: TorConfig): {
    changed: boolean;
    nostrChanged: boolean;
    pricesChanged: boolean;
    telegramChanged: boolean;
    whatsappChanged: boolean;
  } {
    let normalized = '';
    let configError: string | null = null;
    if (cfg.proxyUrl.trim()) {
      try {
        normalized = normalizeTorProxyUrl(cfg.proxyUrl);
      } catch (err) {
        configError = err instanceof Error ? err.message : 'Invalid Tor proxy URL';
        normalized = cfg.proxyUrl.trim();
      }
    } else if (cfg.enabled) {
      configError = 'Tor proxy URL is required when Tor is enabled';
    }

    const prevNostr = this.enabled && this.routeNostr ? this.proxyUrl : '';
    const prevPrices = this.enabled && this.routePrices ? this.proxyUrl : '';
    const prevTelegram = this.enabled && this.routeTelegram ? this.proxyUrl : '';
    const prevWhatsApp = this.enabled && this.routeWhatsApp ? this.proxyUrl : '';

    const changed =
      this.enabled !== cfg.enabled ||
      this.proxyUrl !== normalized ||
      this.routeNostr !== cfg.routeNostr ||
      this.routePrices !== cfg.routePrices ||
      this.routeTelegram !== cfg.routeTelegram ||
      this.routeWhatsApp !== cfg.routeWhatsApp ||
      this.configError !== configError;
    // Toggling only a per-target route flag must not tear down the shared agent
    // (that would abort unrelated in-flight Telegram/price requests).
    const agentInputsChanged =
      this.enabled !== cfg.enabled ||
      this.proxyUrl !== normalized ||
      this.configError !== configError;

    this.enabled = cfg.enabled;
    this.proxyUrl = normalized;
    this.routeNostr = cfg.routeNostr;
    this.routePrices = cfg.routePrices;
    this.routeTelegram = cfg.routeTelegram;
    this.routeWhatsApp = cfg.routeWhatsApp;
    this.configError = configError;

    if (agentInputsChanged) {
      if (this.agent) {
        try {
          this.agent.destroy();
        } catch {
          // ignore cleanup errors
        }
        this.agent = null;
      }
      if (this.enabled && !this.configError && this.proxyUrl) {
        try {
          this.agent = new SocksProxyAgent(this.proxyUrl, { keepAlive: true });
        } catch (err) {
          // Never throw out of configure(): fail closed instead (getAgentFor throws).
          this.agent = null;
          this.configError = err instanceof Error ? err.message : 'Invalid Tor proxy URL';
          log.warn('Tor proxy agent could not be created (failing closed)', { error: this.configError });
        }
        if (this.agent) {
          log.info('Outbound Tor SOCKS5H proxy enabled', {
            nostr: this.routeNostr,
            prices: this.routePrices,
            telegram: this.routeTelegram,
            whatsapp: this.routeWhatsApp
          });
        }
      } else if (this.enabled && this.configError) {
        log.warn('Tor enabled with invalid proxy URL (failing closed)', { error: this.configError });
      }
    }

    const nextNostr = this.enabled && this.routeNostr ? this.proxyUrl : '';
    const nextPrices = this.enabled && this.routePrices ? this.proxyUrl : '';
    const nextTelegram = this.enabled && this.routeTelegram ? this.proxyUrl : '';
    const nextWhatsApp = this.enabled && this.routeWhatsApp ? this.proxyUrl : '';

    return {
      changed,
      nostrChanged: prevNostr !== nextNostr,
      pricesChanged: prevPrices !== nextPrices,
      telegramChanged: prevTelegram !== nextTelegram,
      whatsappChanged: prevWhatsApp !== nextWhatsApp
    };
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getProxyUrl(): string {
    return this.proxyUrl;
  }

  getConfigError(): string | null {
    return this.configError;
  }

  isActiveFor(target: 'nostr' | 'prices' | 'telegram' | 'whatsapp'): boolean {
    if (!this.enabled) return false;
    switch (target) {
      case 'nostr':
        return this.routeNostr;
      case 'prices':
        return this.routePrices;
      case 'telegram':
        return this.routeTelegram;
      case 'whatsapp':
        return this.routeWhatsApp;
    }
  }

  /**
   * Returns the shared `SocksProxyAgent` when Tor is enabled for the given target.
   * Throws if Tor is enabled for the target but the proxy URL is invalid (fail-closed).
   */
  getAgentFor(target: 'nostr' | 'prices' | 'telegram' | 'whatsapp'): SocksProxyAgent | undefined {
    if (!this.isActiveFor(target)) return undefined;
    if (this.configError || !this.agent) {
      throw new Error(this.configError || 'Tor SOCKS5H proxy is enabled but not configured');
    }
    return this.agent;
  }

  /**
   * Performs an HTTP(S) request through an explicit Node `http.Agent`
   * (such as `SocksProxyAgent`). Used for Yadio price fetches, external link
   * shorteners, and Tor connectivity checks so requests honor SOCKS5H without
   * ever leaking DNS or falling back to direct clearnet `fetch()`.
   */
  static requestWithAgent(
    urlStr: string,
    agent: http.Agent,
    options: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      timeoutMs?: number;
      maxBytes?: number;
    } = {}
  ): Promise<{ ok: boolean; status: number; body: string }> {
    const timeoutMs = options.timeoutMs ?? 15_000;
    const maxBytes = options.maxBytes ?? 512 * 1024;
    const method = (options.method || 'GET').toUpperCase();
    const parsed = new URL(urlStr);
    const transport = parsed.protocol === 'http:' ? http : https;
    const bodyBuf = options.body !== undefined ? Buffer.from(options.body, 'utf8') : null;
    const headers: Record<string, string> = { ...(options.headers || {}) };
    if (bodyBuf !== null && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(bodyBuf.length);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err: Error | null, res?: { ok: boolean; status: number; body: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(res!);
      };

      const req = transport.request(
        parsed,
        {
          method,
          agent,
          headers
        },
        (res) => {
          const declaredLen = Number(res.headers['content-length']);
          if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
            req.destroy(new Error('Response exceeded maximum size limit'));
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxBytes) {
              req.destroy(new Error('Response exceeded maximum size limit'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            done(null, {
              ok: status >= 200 && status < 300,
              status,
              body: Buffer.concat(chunks).toString('utf8')
            });
          });
          res.on('error', (err) => done(err));
        }
      );

      const timer = setTimeout(() => {
        req.destroy(new Error(`Tor proxy request timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);

      req.on('error', (err) => done(err));
      if (bodyBuf !== null) {
        req.write(bodyBuf);
      }
      req.end();
    });
  }

  /**
   * Tests a SOCKS5H proxy URL against `https://check.torproject.org/api/ip`.
   * Accepts an optional override URL so users can test before saving.
   */
  async testConnection(overrideProxyUrl?: string): Promise<TorTestResult> {
    const started = Date.now();
    let testUrl = this.proxyUrl;
    if (overrideProxyUrl !== undefined && overrideProxyUrl.trim()) {
      try {
        testUrl = normalizeTorProxyUrl(overrideProxyUrl);
      } catch (err) {
        return {
          ok: false,
          isTor: false,
          latencyMs: Date.now() - started,
          error: redactSecrets(err instanceof Error ? err.message : 'Invalid Tor proxy URL')
        };
      }
    } else if (this.configError) {
      return {
        ok: false,
        isTor: false,
        latencyMs: Date.now() - started,
        error: redactSecrets(this.configError)
      };
    }
    if (!testUrl) {
      return {
        ok: false,
        isTor: false,
        latencyMs: Date.now() - started,
        error: 'Tor proxy URL is empty'
      };
    }

    let tempAgent: SocksProxyAgent | null = null;
    try {
      tempAgent = new SocksProxyAgent(testUrl);
      const res = await TorProxyManager.requestWithAgent('https://check.torproject.org/api/ip', tempAgent, {
        headers: { Accept: 'application/json', 'User-Agent': 'Mostrifier/1.0' },
        timeoutMs: 20_000,
        maxBytes: 32 * 1024
      });
      if (!res.ok) {
        return {
          ok: false,
          isTor: false,
          latencyMs: Date.now() - started,
          error: `Tor check endpoint returned HTTP ${res.status}`
        };
      }
      const parsed = JSON.parse(res.body) as { IsTor?: unknown; IP?: unknown };
      const isTor = parsed.IsTor === true;
      const ip = typeof parsed.IP === 'string' ? parsed.IP : undefined;
      return {
        ok: isTor,
        isTor,
        ip,
        latencyMs: Date.now() - started,
        ...(isTor ? {} : { error: 'Connected through proxy, but exit IP is not recognized as a Tor exit node' })
      };
    } catch (err) {
      return {
        ok: false,
        isTor: false,
        latencyMs: Date.now() - started,
        error: redactSecrets(err instanceof Error ? err.message : String(err))
      };
    } finally {
      try {
        tempAgent?.destroy();
      } catch {
        // ignore
      }
    }
  }

  destroy(): void {
    if (this.agent) {
      try {
        this.agent.destroy();
      } catch {
        // ignore
      }
      this.agent = null;
    }
  }
}
