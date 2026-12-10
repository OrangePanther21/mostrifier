import crypto from 'crypto';
import { NextFunction, Request, RequestHandler, Response } from 'express';
import { AuthStore, MIN_ENV_TOKEN_LENGTH } from './authStore.js';

const LOOPBACK_HOSTNAMES = ['127.0.0.1', 'localhost', '[::1]'];
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
export const SESSION_COOKIE_NAME = 'mostrifier_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_TTL_SECONDS = Math.floor(SESSION_TTL_MS / 1000);

export interface VerifiedSession {
  id: string;
  exp: number;
}

export interface WebSecurityOptions {
  port: number;
  authStore: AuthStore;
  allowedHosts?: string[];
  getShortLinkHost?: () => string | null;
}

interface RateLimitOptions {
  windowMs: number;
  max: number;
  prefix: string;
}

interface RateLimitBucket {
  count: number;
  resetAt: number;
}

interface FailureLimiter {
  isBlocked: (req: Request) => { blocked: boolean; retryAfterSec?: number };
  recordFailure: (req: Request, res: Response) => boolean;
  /** Atomically takes one attempt from the budget before slow verification starts. */
  reserve: (req: Request, res: Response) => boolean;
  /** Gives back a previously reserved attempt after a successful verification. */
  release: (req: Request) => void;
}

export function resolveAuthToken(explicitToken?: string): string {
  const token = (explicitToken ?? process.env.WEB_AUTH_TOKEN ?? '').trim();
  if (token.length < MIN_ENV_TOKEN_LENGTH) {
    throw new Error(
      `WEB_AUTH_TOKEN must be set to a random value of at least ${MIN_ENV_TOKEN_LENGTH} characters`
    );
  }
  return token;
}

export function resolveAllowedHosts(port: number, explicitHosts?: string[]): Set<string> {
  const rawEnv = process.env.WEB_ALLOWED_HOSTS?.trim();
  const configured = explicitHosts ?? (rawEnv ? rawEnv.split(',').map((h) => h.trim()) : undefined);
  const hosts = configured?.length
    ? configured
    : LOOPBACK_HOSTNAMES.map((hostname) => `${hostname}:${port}`);

  const resolved = new Set(
    hosts.map((host) => {
      const normalized = host.trim().toLowerCase();
      if (!normalized || normalized.includes('/') || normalized.includes('*') || normalized.includes('@')) {
        throw new Error(`Invalid WEB_ALLOWED_HOSTS entry: ${host}`);
      }
      return normalized;
    })
  );

  return resolved;
}

function requestIp(req: Request): string {
  return req.socket.remoteAddress || 'unknown';
}

function safeTokenEqual(actual: string, expected: string): boolean {
  const actualHash = crypto.createHash('sha256').update(actual).digest();
  const expectedHash = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(actualHash, expectedHash);
}

function parseBasicCredentials(header: string | undefined): { username: string; password: string } | null {
  if (!header?.startsWith('Basic ')) return null;
  try {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    if (separator < 0) return null;
    return {
      username: decoded.slice(0, separator),
      password: decoded.slice(separator + 1)
    };
  } catch {
    return null;
  }
}

function parseCookies(header: string | undefined): Record<string, string> {
  if (!header) return {};
  const cookies: Record<string, string> = {};
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) cookies[key] = val;
  }
  return cookies;
}

function isSecureRequest(req: Request): boolean {
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0]?.trim().toLowerCase() === 'https') {
    return true;
  }
  return Boolean((req.socket as { encrypted?: boolean }).encrypted);
}

export function createRateLimiter(options: RateLimitOptions): RequestHandler {
  const buckets = new Map<string, RateLimitBucket>();

  return (req, res, next) => {
    const now = Date.now();
    const key = `${options.prefix}:${requestIp(req)}`;
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      if (buckets.size >= 10_000) {
        for (const [storedKey, storedBucket] of buckets) {
          if (storedBucket.resetAt <= now) buckets.delete(storedKey);
        }
        if (buckets.size >= 10_000) {
          res.status(429).json({ error: 'Rate-limit capacity reached; try again later' });
          return;
        }
      }
      bucket = { count: 0, resetAt: now + options.windowMs };
      buckets.set(key, bucket);
    }

    if (bucket.count >= options.max) {
      res.setHeader('Retry-After', Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)));
      res.status(429).json({ error: 'Too many requests; try again later' });
      return;
    }

    bucket.count++;
    next();
  };
}

export function createFailureLimiter(options: RateLimitOptions): FailureLimiter {
  const buckets = new Map<string, RateLimitBucket>();

  const getActiveBucket = (req: Request, now: number): { key: string; bucket?: RateLimitBucket } => {
    const key = `${options.prefix}:${requestIp(req)}`;
    const bucket = buckets.get(key);
    if (bucket && bucket.resetAt <= now) {
      buckets.delete(key);
      return { key };
    }
    return { key, bucket };
  };

  return {
    reserve: (req, res) => {
      const now = Date.now();
      const { key, bucket: existing } = getActiveBucket(req, now);
      let bucket = existing;
      if (!bucket) {
        if (buckets.size >= 10_000) {
          for (const [storedKey, storedBucket] of buckets) {
            if (storedBucket.resetAt <= now) buckets.delete(storedKey);
          }
          if (buckets.size >= 10_000) {
            res.status(429).json({ error: 'Rate-limit capacity reached; try again later' });
            return false;
          }
        }
        bucket = { count: 0, resetAt: now + options.windowMs };
        buckets.set(key, bucket);
      }
      if (bucket.count >= options.max) {
        res.setHeader('Retry-After', Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)));
        res.status(429).json({ error: 'Too many failed authentication attempts; try again later' });
        return false;
      }
      bucket.count++;
      return true;
    },
    release: (req) => {
      const { bucket } = getActiveBucket(req, Date.now());
      if (bucket && bucket.count > 0) bucket.count--;
    },
    isBlocked: (req) => {
      const now = Date.now();
      const { bucket } = getActiveBucket(req, now);
      if (bucket && bucket.count >= options.max) {
        return {
          blocked: true,
          retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))
        };
      }
      return { blocked: false };
    },
    recordFailure: (req, res) => {
      const now = Date.now();
      const { key, bucket: existing } = getActiveBucket(req, now);
      let bucket = existing;
      if (!bucket) {
        if (buckets.size >= 10_000) {
          for (const [storedKey, storedBucket] of buckets) {
            if (storedBucket.resetAt <= now) buckets.delete(storedKey);
          }
          if (buckets.size >= 10_000) {
            res.status(429).json({ error: 'Rate-limit capacity reached; try again later' });
            return true;
          }
        }
        bucket = { count: 0, resetAt: now + options.windowMs };
        buckets.set(key, bucket);
      }

      if (bucket.count >= options.max) {
        res.setHeader('Retry-After', Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)));
        res.status(429).json({ error: 'Too many requests; try again later' });
        return true;
      }

      bucket.count++;
      if (bucket.count >= options.max) {
        res.setHeader('Retry-After', Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)));
        res.status(429).json({ error: 'Too many requests; try again later' });
        return true;
      }
      return false;
    }
  };
}

export function createWebSecurity(options: WebSecurityOptions): {
  authStore: AuthStore;
  allowedHosts: Set<string>;
  headers: RequestHandler;
  hostGuard: RequestHandler;
  authenticate: RequestHandler;
  mutationGuard: RequestHandler;
  mutationRateLimit: RequestHandler;
  authMutationRateLimit: RequestHandler;
  expensiveRateLimit: RequestHandler;
  checkAuthNotRateLimited: (req: Request, res: Response) => boolean;
  recordAuthFailure: (req: Request, res: Response) => boolean;
  reserveAuthAttempt: (req: Request, res: Response) => boolean;
  releaseAuthAttempt: (req: Request) => void;
  verifyPassword: (candidate: string) => Promise<boolean>;
  getSessionFromRequest: (req: Request) => VerifiedSession | null;
  hasValidSessionCookie: (req: Request) => boolean;
  isAuthenticated: (req: Request) => Promise<boolean>;
  issueSessionCookie: (req: Request, res: Response) => VerifiedSession;
  clearSessionCookie: (req: Request, res: Response) => string | null;
  clearRevokedSessions: () => void;
} {
  const { authStore } = options;
  const allowedHosts = resolveAllowedHosts(options.port, options.allowedHosts);
  const authFailureLimiter = createFailureLimiter({ prefix: 'auth', windowMs: 5 * 60 * 1000, max: 20 });

  const checkAuthNotRateLimited = (req: Request, res: Response): boolean => {
    const status = authFailureLimiter.isBlocked(req);
    if (status.blocked) {
      if (status.retryAfterSec) {
        res.setHeader('Retry-After', status.retryAfterSec);
      }
      res.status(429).json({ error: 'Too many failed authentication attempts; try again later' });
      return false;
    }
    return true;
  };

  const recordAuthFailure = (req: Request, res: Response): boolean =>
    authFailureLimiter.recordFailure(req, res);
  const reserveAuthAttempt = (req: Request, res: Response): boolean =>
    authFailureLimiter.reserve(req, res);
  const releaseAuthAttempt = (req: Request): void => authFailureLimiter.release(req);

  const signSessionPayload = (payload: string): string | null => {
    const secret = authStore.getSessionSecret();
    if (!secret) return null;
    return crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  };

  const verifySessionCookie = (cookieValue: string | undefined): VerifiedSession | null => {
    if (!cookieValue) return null;
    const parts = cookieValue.split('.');
    if (parts.length !== 3) return null;
    const [sessionId, expRaw, sig] = parts;
    if (!sessionId || !expRaw || !sig || !/^\d+$/.test(expRaw)) return null;
    const exp = Number(expRaw);
    if (!Number.isSafeInteger(exp) || exp <= Date.now()) return null;
    const expectedSig = signSessionPayload(`${sessionId}.${expRaw}`);
    if (!expectedSig || !safeTokenEqual(sig, expectedSig)) return null;
    if (authStore.isSessionRevoked(sessionId)) return null;
    return { id: sessionId, exp };
  };

  const getSessionFromRequest = (req: Request): VerifiedSession | null => {
    if (authStore.isSetupRequired()) {
      return null;
    }
    const cookies = parseCookies(req.headers.cookie);
    return verifySessionCookie(cookies[SESSION_COOKIE_NAME]);
  };

  const hasValidSessionCookie = (req: Request): boolean => Boolean(getSessionFromRequest(req));

  const verifyPassword = (candidate: string): Promise<boolean> => authStore.verifyPassword(candidate);

  const isAuthenticated = async (req: Request): Promise<boolean> => {
    if (authStore.isSetupRequired()) {
      return false;
    }

    if (getSessionFromRequest(req)) {
      return true;
    }

    const credentials = parseBasicCredentials(req.headers.authorization);
    if (
      credentials &&
      safeTokenEqual(credentials.username, 'mostrifier') &&
      (await verifyPassword(credentials.password))
    ) {
      return true;
    }

    return false;
  };

  const issueSessionCookie = (req: Request, res: Response): VerifiedSession => {
    const sessionId = crypto.randomBytes(16).toString('base64url');
    const exp = Date.now() + SESSION_TTL_MS;
    const payload = `${sessionId}.${exp}`;
    const sig = signSessionPayload(payload);
    if (!sig) {
      throw new Error('Cannot issue a session cookie before a password is configured');
    }
    const value = `${payload}.${sig}`;
    const attrs = [
      `${SESSION_COOKIE_NAME}=${value}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${SESSION_TTL_SECONDS}`
    ];
    if (isSecureRequest(req)) attrs.push('Secure');
    res.setHeader('Set-Cookie', attrs.join('; '));
    return { id: sessionId, exp };
  };

  const clearSessionCookie = (req: Request, res: Response): string | null => {
    const cookies = parseCookies(req.headers.cookie);
    const parsed = verifySessionCookie(cookies[SESSION_COOKIE_NAME]);
    if (parsed) {
      authStore.revokeSession(parsed.id, parsed.exp);
    }
    const attrs = [`${SESSION_COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
    if (isSecureRequest(req)) attrs.push('Secure');
    res.setHeader('Set-Cookie', attrs.join('; '));
    return parsed?.id ?? null;
  };

  const clearRevokedSessions = (): void => {
    authStore.clearRevokedSessions();
  };

  const headers: RequestHandler = (_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
        "font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; " +
        "frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    );
    next();
  };

  const loopbackHealthHost = `127.0.0.1:${options.port}`;
  const isLoopbackRemote = (remoteAddress: string | undefined): boolean =>
    remoteAddress === '127.0.0.1' || remoteAddress === '::1' || remoteAddress === '::ffff:127.0.0.1';

  const isPublicShortRedirect = (req: Request): boolean =>
    (req.method === 'GET' || req.method === 'HEAD') && /^\/o\/[a-zA-Z0-9]{4,32}$/.test(req.path);

  const hostGuard: RequestHandler = (req, res, next) => {
    const host = (req.headers.host || '').toLowerCase();
    if (
      req.path === '/api/health' &&
      req.method === 'GET' &&
      host === loopbackHealthHost &&
      isLoopbackRemote(req.socket.remoteAddress)
    ) {
      next();
      return;
    }
    if (isPublicShortRedirect(req)) {
      const shortLinkHost = options.getShortLinkHost?.()?.toLowerCase() ?? null;
      if (allowedHosts.has(host) || (shortLinkHost !== null && host === shortLinkHost)) {
        next();
        return;
      }
    }
    if (!allowedHosts.has(host)) {
      res.status(421).json({ error: 'Unrecognized Host header' });
      return;
    }
    next();
  };

  const PUBLIC_AUTH_PATHS = new Set([
    '/api/auth/setup',
    '/api/auth/login',
    '/api/auth/logout',
    '/api/auth/session'
  ]);
  const PUBLIC_STATIC_PATHS = new Set([
    '/',
    '/index.html',
    '/style.css',
    '/app.js',
    '/icon.png',
    '/favicon.png'
  ]);

  const authenticate: RequestHandler = asyncHandler(async (req, res, next) => {
    if (req.path === '/api/health' && req.method === 'GET') {
      next();
      return;
    }

    if (isPublicShortRedirect(req)) {
      next();
      return;
    }

    if (PUBLIC_AUTH_PATHS.has(req.path)) {
      next();
      return;
    }

    if (req.method === 'GET' && PUBLIC_STATIC_PATHS.has(req.path)) {
      next();
      return;
    }

    // Fast path: valid HMAC session cookie does not invoke scrypt and is never
    // blocked by failed Basic/login attempts from another client behind a proxy.
    if (getSessionFromRequest(req)) {
      next();
      return;
    }

    if (!checkAuthNotRateLimited(req, res)) {
      return;
    }

    // A request that presents no credentials at all (e.g. an expired browser tab
    // polling the API) is simply unauthenticated. Counting it as a failed guess
    // would let anyone lock the owner out of login (all clients behind a Docker
    // NAT / reverse proxy / hidden service share one source address).
    const presentedBasic = parseBasicCredentials(req.headers.authorization);
    if (!presentedBasic) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    // Take the attempt BEFORE the slow scrypt verification so a burst of parallel
    // guesses cannot all pass the limiter while the counter is still zero.
    if (!reserveAuthAttempt(req, res)) {
      return;
    }
    if (await isAuthenticated(req)) {
      releaseAuthAttempt(req);
      next();
      return;
    }
    res.status(401).json({ error: 'Authentication required' });
  });

  const mutationGuard: RequestHandler = (req, res, next) => {
    if (!MUTATING_METHODS.has(req.method)) {
      next();
      return;
    }

    const fetchSite = req.headers['sec-fetch-site'];
    if (typeof fetchSite === 'string' && !['same-origin', 'none'].includes(fetchSite)) {
      res.status(403).json({ error: 'Cross-site request rejected' });
      return;
    }

    const origin = req.headers.origin;
    if (origin !== undefined) {
      try {
        const originHost = new URL(origin).host.toLowerCase();
        const requestHost = (req.headers.host || '').toLowerCase();
        if (originHost !== requestHost || !allowedHosts.has(originHost)) {
          res.status(403).json({ error: 'Origin does not match the UI host' });
          return;
        }
      } catch {
        res.status(403).json({ error: 'Invalid Origin header' });
        return;
      }
    }

    const contentType = req.headers['content-type'] || '';
    if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) {
      res.status(415).json({ error: 'Mutating API requests require Content-Type: application/json' });
      return;
    }
    next();
  };

  return {
    authStore,
    allowedHosts,
    headers,
    hostGuard,
    authenticate,
    mutationGuard,
    mutationRateLimit: createRateLimiter({ prefix: 'mutation', windowMs: 60_000, max: 120 }),
    authMutationRateLimit: createRateLimiter({ prefix: 'auth-mutation', windowMs: 60_000, max: 30 }),
    expensiveRateLimit: createRateLimiter({ prefix: 'expensive', windowMs: 60_000, max: 20 }),
    checkAuthNotRateLimited,
    recordAuthFailure,
    reserveAuthAttempt,
    releaseAuthAttempt,
    verifyPassword,
    getSessionFromRequest,
    hasValidSessionCookie,
    isAuthenticated,
    issueSessionCookie,
    clearSessionCookie,
    clearRevokedSessions
  };
}

export function asyncHandler(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}
