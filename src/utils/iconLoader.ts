import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SocksProxyAgent } from 'socks-proxy-agent';
import { PeriodicSummaryIconMode } from '../config/schema.js';
import { resolveDataDir } from '../storage/db.js';
import { logger } from './logger.js';
import { isOnionHostname, TorProxyManager } from './tor.js';

const log = logger.child('icon-loader');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_UPLOAD_BYTES = 256 * 1024;
const MAX_REMOTE_ICON_BYTES = 512 * 1024;
const REMOTE_FETCH_TIMEOUT_MS = 10_000;
const REMOTE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const REMOTE_NEGATIVE_TTL_MS = 15 * 60 * 1000;
const REMOTE_CACHE_MAX = 64;

export type SupportedIconMime = 'image/png' | 'image/jpeg';

export type ResolvedBrandingIconSource = 'custom' | 'remote' | 'default';

export interface ResolvedBrandingIcon {
  dataUrl: string;
  source: ResolvedBrandingIconSource;
}

export function detectSupportedImageMime(buffer: Buffer): SupportedIconMime | null {
  if (buffer.length >= 8) {
    // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return 'image/png';
    }
  }
  if (buffer.length >= 3) {
    // JPEG magic bytes: FF D8 FF
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return 'image/jpeg';
    }
  }
  return null;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  const family = isIP(normalized);
  if (family === 4) {
    const parts = normalized.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true; // Link-local / metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
    if (a === 192 && b === 168) return true; // RFC1918
    if (a === 192 && b === 0) return true; // IETF protocol / TEST-NET-1
    if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }

  if (family === 6) {
    // Handle IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1)
    if (normalized.startsWith('::ffff:')) {
      const mapped = normalized.slice('::ffff:'.length);
      if (isIP(mapped) === 4) return isPrivateOrReservedIp(mapped);
    }
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // Unique local
    if (/^fe[89ab]/.test(normalized)) return true; // Link-local fe80::/10
    if (normalized.startsWith('ff')) return true; // Multicast
    if (normalized.startsWith('2001:db8:')) return true; // Documentation
    return false;
  }

  return true;
}

export function isAllowedRemoteIconUrl(rawUrl: string, allowOnion = false): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (!host) return false;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
      return false;
    }
    if (isOnionHostname(host)) {
      return allowOnion;
    }
    if (isIP(host)) {
      return !isPrivateOrReservedIp(host);
    }
    return host.includes('.');
  } catch {
    return false;
  }
}

function requestBinaryViaAgent(
  urlStr: string,
  agent: SocksProxyAgent,
  timeoutMs: number,
  maxBytes: number
): Promise<{ ok: boolean; status: number; location?: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      reject(err);
      return;
    }
    const transport = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    const done = (err: Error | null, res?: { ok: boolean; status: number; location?: string; body: Buffer }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(res!);
    };

    const req = transport.request(
      parsed,
      {
        method: 'GET',
        agent,
        headers: {
          Accept: 'image/png, image/jpeg;q=0.9',
          'User-Agent': 'Mostrifier/1.0'
        }
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = typeof res.headers.location === 'string' ? res.headers.location : undefined;
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > maxBytes) {
            req.destroy();
            done(new Error('Remote icon exceeds maximum byte size'));
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          done(null, {
            ok: status >= 200 && status < 300,
            status,
            location,
            body: Buffer.concat(chunks)
          });
        });
        res.on('error', (err) => done(err));
      }
    );

    const timer = setTimeout(() => {
      req.destroy(new Error('Remote icon fetch timed out'));
    }, timeoutMs);

    req.on('error', (err) => done(err));
    req.end();
  });
}

async function readBoundedResponse(res: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
    throw new Error('Remote icon exceeds maximum byte size');
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error('Remote icon exceeds maximum byte size');
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Remote icon exceeds maximum byte size');
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks);
}

interface RemoteCacheEntry {
  dataUrl: string | null;
  expiresAt: number;
}

export class IconLoader {
  private readonly dataDir: string;
  private readonly torProxy?: TorProxyManager;
  private readonly remoteCache = new Map<string, RemoteCacheEntry>();
  private defaultIconCache: string | null | undefined;

  constructor(options?: { dataDir?: string; torProxy?: TorProxyManager }) {
    this.dataDir = options?.dataDir || resolveDataDir();
    this.torProxy = options?.torProxy;
  }

  private getCustomIconPaths(): { png: string; jpg: string } {
    return {
      png: path.join(this.dataDir, 'periodic-branding-icon.png'),
      jpg: path.join(this.dataDir, 'periodic-branding-icon.jpg')
    };
  }

  hasCustomIcon(): boolean {
    const paths = this.getCustomIconPaths();
    return fs.existsSync(paths.png) || fs.existsSync(paths.jpg);
  }

  getCustomIconDataUrl(): string | null {
    const paths = this.getCustomIconPaths();
    for (const [filePath, expectedMime] of [
      [paths.png, 'image/png'] as const,
      [paths.jpg, 'image/jpeg'] as const
    ]) {
      try {
        if (!fs.existsSync(filePath)) continue;
        const buf = fs.readFileSync(filePath);
        if (buf.length === 0 || buf.length > MAX_UPLOAD_BYTES) continue;
        const mime = detectSupportedImageMime(buf);
        if (!mime || mime !== expectedMime) continue;
        return `data:${mime};base64,${buf.toString('base64')}`;
      } catch {
        // try next
      }
    }
    return null;
  }

  saveCustomIconFromDataUrl(dataUrl: string): { mimeType: SupportedIconMime; bytes: number } {
    const match = /^data:(image\/(?:png|jpeg|jpg));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
    if (!match) {
      throw new Error('Icon must be a base64-encoded PNG or JPEG image');
    }
    const buf = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
    if (buf.length === 0) {
      throw new Error('Uploaded icon is empty');
    }
    if (buf.length > MAX_UPLOAD_BYTES) {
      throw new Error(`Icon exceeds the ${Math.round(MAX_UPLOAD_BYTES / 1024)} KB size limit`);
    }
    const detected = detectSupportedImageMime(buf);
    if (!detected) {
      throw new Error('Unsupported image format — please upload a PNG or JPEG image');
    }

    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.dataDir, 0o700);
    const paths = this.getCustomIconPaths();
    const targetPath = detected === 'image/png' ? paths.png : paths.jpg;
    const otherPath = detected === 'image/png' ? paths.jpg : paths.png;
    const tmpPath = `${targetPath}.tmp`;

    fs.writeFileSync(tmpPath, buf, { mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, targetPath);
    fs.chmodSync(targetPath, 0o600);
    try {
      if (fs.existsSync(otherPath)) fs.unlinkSync(otherPath);
    } catch {
      // ignore
    }

    return { mimeType: detected, bytes: buf.length };
  }

  deleteCustomIcon(): void {
    const paths = this.getCustomIconPaths();
    for (const filePath of [paths.png, paths.jpg]) {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch {
        // ignore
      }
    }
  }

  getDefaultIconDataUrl(): string | null {
    if (this.defaultIconCache !== undefined) return this.defaultIconCache;
    const candidates = [
      path.resolve(__dirname, '..', 'web', 'public', 'icon.png'),
      path.resolve(process.cwd(), 'src', 'web', 'public', 'icon.png'),
      path.resolve(process.cwd(), 'dist', 'web', 'public', 'icon.png')
    ];
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) {
          const buf = fs.readFileSync(candidate);
          const mime = detectSupportedImageMime(buf);
          if (mime) {
            this.defaultIconCache = `data:${mime};base64,${buf.toString('base64')}`;
            return this.defaultIconCache;
          }
        }
      } catch {
        // try next
      }
    }
    this.defaultIconCache = null;
    return null;
  }

  async fetchRemoteIconDataUrl(rawUrl: string): Promise<string | null> {
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;

    const now = Date.now();
    const cached = this.remoteCache.get(trimmed);
    if (cached && cached.expiresAt > now) {
      return cached.dataUrl;
    }

    const useTor = Boolean(this.torProxy?.isActiveFor('prices'));
    let currentUrl = trimmed;
    let result: string | null = null;

    try {
      for (let hops = 0; hops < 3; hops++) {
        if (!isAllowedRemoteIconUrl(currentUrl, useTor)) {
          log.debug('Blocked disallowed remote node icon URL');
          break;
        }

        if (useTor) {
          const agent = this.torProxy?.getAgentFor('prices');
          if (!agent) break;
          const res = await requestBinaryViaAgent(
            currentUrl,
            agent,
            REMOTE_FETCH_TIMEOUT_MS,
            MAX_REMOTE_ICON_BYTES
          );
          if (res.status >= 300 && res.status < 400 && res.location) {
            currentUrl = new URL(res.location, currentUrl).toString();
            continue;
          }
          if (!res.ok) break;
          const mime = detectSupportedImageMime(res.body);
          if (mime) {
            result = `data:${mime};base64,${res.body.toString('base64')}`;
          }
          break;
        }

        const parsed = new URL(currentUrl);
        if (!isIP(parsed.hostname)) {
          const resolved = await dns.lookup(parsed.hostname, { all: true });
          if (resolved.length === 0 || resolved.some((entry) => isPrivateOrReservedIp(entry.address))) {
            log.debug('Blocked remote node icon resolving to private IP');
            break;
          }
        }

        const resp = await fetch(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          headers: {
            Accept: 'image/png, image/jpeg;q=0.9',
            'User-Agent': 'Mostrifier/1.0'
          },
          signal: AbortSignal.timeout(REMOTE_FETCH_TIMEOUT_MS)
        });
        if (resp.status >= 300 && resp.status < 400) {
          const loc = resp.headers.get('location');
          if (!loc) break;
          currentUrl = new URL(loc, currentUrl).toString();
          continue;
        }
        if (!resp.ok) break;
        const body = await readBoundedResponse(resp, MAX_REMOTE_ICON_BYTES);
        const mime = detectSupportedImageMime(body);
        if (mime) {
          result = `data:${mime};base64,${body.toString('base64')}`;
        }
        break;
      }
    } catch (err) {
      log.debug('Failed to fetch remote Mostro node icon; using fallback', {
        error: err instanceof Error ? err.message : String(err)
      });
    }

    if (this.remoteCache.size >= REMOTE_CACHE_MAX) {
      const oldestKey = this.remoteCache.keys().next().value;
      if (oldestKey) this.remoteCache.delete(oldestKey);
    }
    this.remoteCache.set(trimmed, {
      dataUrl: result,
      expiresAt: now + (result ? REMOTE_CACHE_TTL_MS : REMOTE_NEGATIVE_TTL_MS)
    });
    return result;
  }

  async resolveBrandingIcon(options: {
    mode: PeriodicSummaryIconMode;
    nodePictureUrl?: string;
    skipRemoteFetch?: boolean;
  }): Promise<ResolvedBrandingIcon | null> {
    if (options.mode === 'none') return null;

    if (options.mode === 'default') {
      const dataUrl = this.getDefaultIconDataUrl();
      return dataUrl ? { dataUrl, source: 'default' } : null;
    }

    if (options.mode === 'custom') {
      const custom = this.getCustomIconDataUrl();
      if (custom) return { dataUrl: custom, source: 'custom' };
      const fallback = this.getDefaultIconDataUrl();
      return fallback ? { dataUrl: fallback, source: 'default' } : null;
    }

    // 'auto': custom upload -> node kind:0 picture -> bundled default icon
    const custom = this.getCustomIconDataUrl();
    if (custom) return { dataUrl: custom, source: 'custom' };

    if (options.nodePictureUrl && !options.skipRemoteFetch) {
      const remote = await this.fetchRemoteIconDataUrl(options.nodePictureUrl);
      if (remote) return { dataUrl: remote, source: 'remote' };
    }

    const fallback = this.getDefaultIconDataUrl();
    return fallback ? { dataUrl: fallback, source: 'default' } : null;
  }
}
