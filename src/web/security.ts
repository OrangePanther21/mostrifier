import crypto from 'crypto';
import { NextFunction, Request, RequestHandler, Response } from 'express';

const LOOPBACK_HOSTNAMES = ['127.0.0.1', 'localhost', '[::1]'];
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MIN_AUTH_TOKEN_LENGTH = 24;

export interface WebSecurityOptions {
  port: number;
  authToken?: string;
  allowedHosts?: string[];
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

export function resolveAuthToken(explicitToken?: string): string {
  const token = (explicitToken ?? process.env.WEB_AUTH_TOKEN ?? '').trim();
  if (token.length < MIN_AUTH_TOKEN_LENGTH) {
    throw new Error(
      `WEB_AUTH_TOKEN must be set to a random value of at least ${MIN_AUTH_TOKEN_LENGTH} characters`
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

export function createWebSecurity(options: WebSecurityOptions): {
  authToken: string;
  allowedHosts: Set<string>;
  headers: RequestHandler;
  hostGuard: RequestHandler;
  authenticate: RequestHandler;
  mutationGuard: RequestHandler;
  mutationRateLimit: RequestHandler;
  expensiveRateLimit: RequestHandler;
} {
  const authToken = resolveAuthToken(options.authToken);
  const allowedHosts = resolveAllowedHosts(options.port, options.allowedHosts);
  const authFailureLimit = createRateLimiter({ prefix: 'auth', windowMs: 5 * 60 * 1000, max: 20 });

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
    if (!allowedHosts.has(host)) {
      res.status(421).json({ error: 'Unrecognized Host header' });
      return;
    }
    next();
  };

  const authenticate: RequestHandler = (req, res, next) => {
    if (req.path === '/api/health' && req.method === 'GET') {
      next();
      return;
    }

    const credentials = parseBasicCredentials(req.headers.authorization);
    if (
      credentials &&
      safeTokenEqual(credentials.username, 'mostrifier') &&
      safeTokenEqual(credentials.password, authToken)
    ) {
      next();
      return;
    }

    authFailureLimit(req, res, () => {
      res.setHeader('WWW-Authenticate', 'Basic realm="Mostrifier", charset="UTF-8"');
      res.status(401).json({ error: 'Authentication required' });
    });
  };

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
    authToken,
    allowedHosts,
    headers,
    hostGuard,
    authenticate,
    mutationGuard,
    mutationRateLimit: createRateLimiter({ prefix: 'mutation', windowMs: 60_000, max: 120 }),
    expensiveRateLimit: createRateLimiter({ prefix: 'expensive', windowMs: 60_000, max: 20 })
  };
}

export function asyncHandler(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}
