import express, { ErrorRequestHandler, Express, Request, Response } from 'express';
import http from 'http';
import type { Socket } from 'node:net';
import { z } from 'zod';
import path from 'path';
import { fileURLToPath } from 'url';
import { ChannelRegistry } from '../channels/registry.js';
import { SignalChannel } from '../channels/signal/signalChannel.js';
import { BaileysWhatsAppChannel } from '../channels/whatsapp/baileysChannel.js';
import {
  AppConfig,
  BotToggleSchema,
  COUNTRY_CODES,
  DEFAULT_CURRENCIES,
  LinkShortenerConfigSchema,
  NodeInputSchema,
  PeriodicSummaryIconUploadSchema,
  PeriodicSummaryPreviewSchema,
  PeriodicSummaryTestSchema,
  RouteRuleSchema,
  SummaryPreviewSchema,
  SummaryTestSchema
} from '../config/schema.js';
import { ConfigStore, normalizePubkey, pubkeyToNpub } from '../config/store.js';
import { DEFAULT_RANDOM_CLOSING_MESSAGES } from '../formatting/closingMessages.js';
import { renderPeriodicInfographicPng } from '../formatting/infographicRenderer.js';
import { renderStatsCardPng } from '../formatting/statsCardRenderer.js';
import {
  buildSamplePeriodStats,
  formatPeriodicSummary,
  resolvePeriodicAllowedNodes,
  resolveScopedSingleNode
} from '../formatting/periodicSummaryFormatter.js';
import { formatDailySummary } from '../formatting/summaryFormatter.js';
import { OrderMonitor } from '../nostr/types.js';
import { sanitizeRelayUrl } from '../nostr/parser.js';
import { PriceService } from '../pricing/priceService.js';
import { DailySummaryScheduler, resolveAllowedNodes } from '../scheduler/dailySummary.js';
import { PeriodicSummaryScheduler } from '../scheduler/periodicSummary.js';
import {
  buildDashboardWindow,
  getCompletedPeriodWindow,
  InvalidDashboardRangeError
} from '../scheduler/periodWindows.js';
import { OrderRepository } from '../storage/orderRepo.js';
import { ShortLinkRepository } from '../storage/shortLinkRepo.js';
import { DashboardSideFilter, StatsRepository } from '../storage/statsRepo.js';
import { IconLoader } from '../utils/iconLoader.js';
import {
  LinkShortenerService,
  isValidHttpUrl,
  normalizeBaseUrl,
  normalizeBuiltinBaseUrl,
  resolveExternalApiKey,
  validateShortenerConfig
} from '../utils/linkShortener.js';
import { LogEntry, logger, redactSecrets } from '../utils/logger.js';
import {
  hasTorProxyCredentials,
  maskTorProxyUrl,
  normalizeTorProxyUrl,
  TorProxyManager
} from '../utils/tor.js';
import { APP_VERSION } from '../utils/version.js';
import { AuthStore } from './authStore.js';
import { asyncHandler, createWebSecurity } from './security.js';

const log = logger.child('web');

function parseStringArrayJson(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function csvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  const raw = String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_SSE_CLIENTS = 20;
const MAX_SSE_CLIENTS_PER_IP = 3;

const TIMEZONES = [
  { value: 'UTC', label: 'UTC (Coordinated Universal Time)' },
  { value: 'America/New_York', label: 'Eastern Time (US & Canada)' },
  { value: 'America/Chicago', label: 'Central Time (US & Canada)' },
  { value: 'America/Denver', label: 'Mountain Time (US & Canada)' },
  { value: 'America/Los_Angeles', label: 'Pacific Time (US & Canada)' },
  { value: 'America/Mexico_City', label: 'Mexico City' },
  { value: 'America/Bogota', label: 'Bogotá / Lima' },
  { value: 'America/Caracas', label: 'Caracas' },
  { value: 'America/Santiago', label: 'Santiago' },
  { value: 'America/Buenos_Aires', label: 'Buenos Aires' },
  { value: 'America/Sao_Paulo', label: 'São Paulo' },
  { value: 'America/Asuncion', label: 'Asunción' },
  { value: 'America/Montevideo', label: 'Montevideo' },
  { value: 'Europe/London', label: 'London (GMT/BST)' },
  { value: 'Europe/Madrid', label: 'Madrid / CET' },
  { value: 'Europe/Paris', label: 'Paris / CET' },
  { value: 'Europe/Berlin', label: 'Berlin / CET' },
  { value: 'Europe/Rome', label: 'Rome / CET' },
  { value: 'Europe/Prague', label: 'Prague / CET' },
  { value: 'Europe/Warsaw', label: 'Warsaw / CET' },
  { value: 'Europe/Zurich', label: 'Zurich / CET' },
  { value: 'Europe/Athens', label: 'Athens / EET' },
  { value: 'Asia/Dubai', label: 'Dubai (GST)' },
  { value: 'Asia/Kolkata', label: 'India (IST)' },
  { value: 'Asia/Singapore', label: 'Singapore (SGT)' },
  { value: 'Asia/Tokyo', label: 'Tokyo (JST)' },
  { value: 'Australia/Sydney', label: 'Sydney (AEST)' },
  { value: 'Africa/Johannesburg', label: 'Johannesburg (SAST)' }
];

export interface WebServerDeps {
  configStore: ConfigStore;
  orderRepo: OrderRepository;
  statsRepo: StatsRepository;
  shortLinkRepo?: ShortLinkRepository;
  linkShortener?: LinkShortenerService;
  channels: ChannelRegistry;
  monitor: OrderMonitor;
  priceService: PriceService;
  summaryScheduler: DailySummaryScheduler;
  periodicSummaryScheduler?: PeriodicSummaryScheduler;
  iconLoader?: IconLoader;
  torProxy?: TorProxyManager;
  host?: string;
  port?: number;
  authToken?: string;
  allowedHosts?: string[];
}

interface SSEClient {
  response: Response;
  ip: string;
  sessionId: string | null;
  expiresAt: number | null;
  keepAlive: NodeJS.Timeout;
}

export class WebServer {
  public readonly app: Express;
  private server: http.Server | null = null;
  private sseClients = new Map<Response, SSEClient>();
  private sockets = new Set<Socket>();
  private statsBroadcastTimer: NodeJS.Timeout | null = null;
  private statsChangedListener: ((detail: Record<string, unknown>) => void) | null = null;
  private readonly host: string;
  private readonly port: number;
  private readonly authStore: AuthStore;
  private readonly security: ReturnType<typeof createWebSecurity>;
  private readonly shortLinkRepo: ShortLinkRepository;
  private readonly linkShortener: LinkShortenerService;
  private readonly iconLoader: IconLoader;
  private readonly periodicSummaryScheduler: PeriodicSummaryScheduler;

  constructor(private readonly deps: WebServerDeps) {
    this.app = express();
    this.app.disable('x-powered-by');
    this.app.set('case sensitive routing', true);
    this.host = deps.host || process.env.WEB_HOST || '127.0.0.1';
    this.port = deps.port || parseInt(process.env.WEB_PORT || '12598', 10);
    this.shortLinkRepo = deps.shortLinkRepo ?? new ShortLinkRepository(deps.configStore.getDatabase());
    this.linkShortener =
      deps.linkShortener ?? new LinkShortenerService(this.shortLinkRepo, deps.torProxy);
    this.iconLoader = deps.iconLoader ?? new IconLoader({ torProxy: deps.torProxy });
    this.periodicSummaryScheduler =
      deps.periodicSummaryScheduler ??
      new PeriodicSummaryScheduler(
        deps.configStore,
        deps.orderRepo,
        deps.statsRepo,
        deps.channels,
        this.iconLoader
      );
    this.authStore = new AuthStore(deps.configStore.getDatabase(), deps.authToken);
    this.security = createWebSecurity({
      port: this.port,
      authStore: this.authStore,
      allowedHosts: deps.allowedHosts,
      getShortLinkHost: () => {
        const ls = deps.configStore.get().linkShortener;
        if (ls.mode !== 'builtin' || !ls.builtinBaseUrl) return null;
        try {
          return new URL(ls.builtinBaseUrl).host.toLowerCase();
        } catch {
          return null;
        }
      }
    });

    this.setupMiddleware();
    this.setupRoutes();
    this.setupLiveEvents();
    this.setupErrorHandler();
  }

  private setupMiddleware(): void {
    this.app.use(this.security.headers);
    this.app.use(this.security.hostGuard);
    this.app.use(this.security.authenticate);
    this.app.use('/api', (_req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    });
    this.app.use(this.security.mutationGuard);
    this.app.use('/api', (req, res, next) => {
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
        // Keep public auth endpoints on their own rate-limit bucket so unauthenticated
        // login floods behind a shared reverse proxy cannot exhaust authenticated API mutations.
        if (
          req.path === '/auth/login' ||
          req.path === '/auth/setup' ||
          req.path === '/auth/logout'
        ) {
          this.security.authMutationRateLimit(req, res, next);
          return;
        }
        this.security.mutationRateLimit(req, res, next);
        return;
      }
      next();
    });
    this.app.use('/api/periodic-summary/icon', express.json({ limit: '512kb' }));
    this.app.use(express.json({ limit: '128kb' }));
    const publicDir = path.join(__dirname, 'public');
    this.app.use(express.static(publicDir));
  }

  private closeSSEClient(res: Response): void {
    const client = this.sseClients.get(res);
    if (!client) return;
    clearInterval(client.keepAlive);
    this.sseClients.delete(res);
    try {
      res.end();
    } catch {
      // Client is already closed.
    }
  }

  private closeSSEClientsForSession(sessionId: string): void {
    for (const [res, client] of Array.from(this.sseClients.entries())) {
      if (client.sessionId === sessionId) {
        this.closeSSEClient(res);
      }
    }
  }

  private writeSSE(res: Response, payload: string): boolean {
    const client = this.sseClients.get(res);
    if (!client) return false;
    if (client.expiresAt !== null && client.expiresAt <= Date.now()) {
      this.closeSSEClient(res);
      return false;
    }
    if (client.sessionId && this.authStore.isSessionRevoked(client.sessionId)) {
      this.closeSSEClient(res);
      return false;
    }
    try {
      if (res.write(payload)) return true;
    } catch {
      // Close below.
    }
    this.closeSSEClient(res);
    return false;
  }

  private broadcastSSE(type: string, data: unknown): void {
    const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of Array.from(this.sseClients.keys())) {
      this.writeSSE(res, payload);
    }
  }

  private setupLiveEvents(): void {
    this.deps.channels.on('statusChanged', (status) => {
      this.broadcastSSE('channel', status);
    });
    this.deps.channels.on('qr', (qrEvent) => {
      this.broadcastSSE('qr', qrEvent);
    });
    this.deps.monitor.on('relayStatusChanged', (statuses) => {
      this.broadcastSSE('relays', statuses);
    });
    this.deps.monitor.on('nodeDiscovered', (node) => {
      this.broadcastSSE('node', node);
    });
    logger.on('log', (entry: LogEntry) => {
      this.broadcastSSE('log', entry);
    });
    this.statsChangedListener = (detail: Record<string, unknown>) => {
      if (this.statsBroadcastTimer) return;
      this.statsBroadcastTimer = setTimeout(() => {
        this.statsBroadcastTimer = null;
        this.broadcastSSE('stats', { updatedAt: Date.now(), ...detail });
      }, 1500);
    };
    this.deps.statsRepo.on('changed', this.statsChangedListener);
  }

  private sanitizeConfigForApi(cfg: AppConfig): Record<string, unknown> {
    return {
      ...cfg,
      isFirstRun: this.deps.configStore.getIsFirstRun(),
      tor: {
        ...cfg.tor,
        proxyUrl: maskTorProxyUrl(cfg.tor.proxyUrl),
        hasCredentials: hasTorProxyCredentials(cfg.tor.proxyUrl)
      },
      linkShortener: {
        mode: cfg.linkShortener.mode,
        builtinBaseUrl: cfg.linkShortener.builtinBaseUrl,
        builtinTtlDays: cfg.linkShortener.builtinTtlDays,
        externalProvider: cfg.linkShortener.externalProvider,
        externalApiUrl: cfg.linkShortener.externalApiUrl,
        externalDomain: cfg.linkShortener.externalDomain,
        hasExternalApiKey: Boolean(cfg.linkShortener.externalApiKey),
        privacyWarningAccepted: cfg.linkShortener.privacyWarningAccepted
      },
      channels: {
        whatsapp: cfg.channels.whatsapp,
        telegram: {
          enabled: cfg.channels.telegram.enabled,
          hasBotToken: Boolean(cfg.channels.telegram.botToken)
        },
        signal: {
          enabled: cfg.channels.signal.enabled,
          apiUrl: cfg.channels.signal.apiUrl,
          phoneNumber: cfg.channels.signal.phoneNumber
        }
      },
      periodicSummary: {
        ...cfg.periodicSummary,
        hasCustomIcon: this.iconLoader.hasCustomIcon()
      }
    };
  }

  private parseStatsScope(req: Request) {
    const cfg = this.deps.configStore.get();
    const q = req.query;
    const range = typeof q.range === 'string' ? q.range.trim().toLowerCase() : '7d';
    const from = typeof q.from === 'string' ? q.from.trim() : undefined;
    const to = typeof q.to === 'string' ? q.to.trim() : undefined;
    const tzParam = typeof q.tz === 'string' ? q.tz.trim() : '';
    const timezone = tzParam || cfg.periodicSummary.timezone || cfg.dailySummary.timezone || 'UTC';
    const nodeParam = typeof q.node === 'string' ? q.node.trim() : 'monitored';
    const sideParam = typeof q.side === 'string' ? q.side.trim().toLowerCase() : 'all';
    const side: DashboardSideFilter = sideParam === 'buy' || sideParam === 'sell' ? sideParam : 'all';

    const currenciesRaw = typeof q.currencies === 'string' ? q.currencies : '';
    const currencies = Array.from(
      new Set(
        currenciesRaw
          .split(',')
          .map((c) => c.trim().toUpperCase())
          .filter((c) => /^[A-Z0-9]{2,16}$/.test(c))
      )
    );

    const priceCurrencyParam = typeof q.priceCurrency === 'string' ? q.priceCurrency.trim().toUpperCase() : '';
    const priceCurrency =
      /^[A-Z0-9]{2,16}$/.test(priceCurrencyParam)
        ? priceCurrencyParam
        : currencies.length === 1
          ? currencies[0]
          : 'USD';

    let allowedNodes: string[] | undefined;
    let scopeLabel = 'All Nodes';
    const nodesByPubkey = new Map(this.deps.orderRepo.listNodes().map((n) => [n.pubkey, n]));

    const describeMonitoredNodes = (nodes: string[] | undefined): string => {
      if (nodes === undefined) return 'All Nodes';
      if (nodes.length === 0) return 'No monitored nodes selected';
      if (nodes.length === 1) {
        const single = nodesByPubkey.get(nodes[0]);
        return single?.name || `${pubkeyToNpub(nodes[0]).slice(0, 14)}…`;
      }
      return `${nodes.length} Monitored Nodes`;
    };

    if (nodeParam === 'all') {
      allowedNodes = undefined;
      scopeLabel = 'All Discovered Nodes';
    } else if (nodeParam === 'monitored' || !nodeParam) {
      allowedNodes = resolveAllowedNodes(cfg);
      scopeLabel = describeMonitoredNodes(allowedNodes);
    } else {
      const hex = normalizePubkey(nodeParam);
      if (hex) {
        allowedNodes = [hex];
        const single = nodesByPubkey.get(hex);
        scopeLabel = single?.name || `${pubkeyToNpub(hex).slice(0, 14)}…`;
      } else {
        allowedNodes = resolveAllowedNodes(cfg);
        scopeLabel = describeMonitoredNodes(allowedNodes);
      }
    }

    if (currencies.length > 0) {
      scopeLabel += ` · ${currencies.slice(0, 4).join(', ')}${currencies.length > 4 ? '…' : ''}`;
    }
    if (side !== 'all') {
      scopeLabel += ` · ${side.toUpperCase()} only`;
    }

    const currencyFilter = currencies.length > 0 ? currencies : undefined;
    const now = new Date();
    const firstOfferMs =
      range === 'all'
        ? this.deps.statsRepo.getEarliestRetainedOfferMs({
            allowedNodes,
            currencies: currencyFilter,
            side
          })
        : null;

    const window = buildDashboardWindow({
      range,
      from,
      to,
      timezone,
      firstOfferMs,
      now
    });

    return {
      window,
      allowedNodes,
      currencies,
      currencyFilter,
      side,
      priceCurrency,
      scopeLabel,
      nodesByPubkey,
      nowMs: now.getTime()
    };
  }

  private resolveStatsQuery(req: Request) {
    const scope = this.parseStatsScope(req);
    const { window, allowedNodes, currencyFilter, side, priceCurrency, nodesByPubkey, nowMs } = scope;

    const stats = this.deps.statsRepo.getDashboardStats({
      startMs: window.startMs,
      endMs: window.endMs,
      prevStartMs: window.prevStartMs,
      prevEndMs: window.prevEndMs,
      buckets: window.buckets,
      timezone: window.timezone,
      allowedNodes,
      currencies: currencyFilter,
      side,
      priceCurrency
    });

    const liveBtcPrice = this.deps.priceService.getCachedBtcPrice(priceCurrency);
    // Only backfill the final bucket with the live cached BTC price when the selected window itself covers `now`.
    const windowIncludesNow = window.startMs <= nowMs && window.endMs >= nowMs - 60_000;
    if (windowIncludesNow && liveBtcPrice !== null && liveBtcPrice > 0 && stats.timeline.length > 0) {
      const last = stats.timeline[stats.timeline.length - 1];
      if (last.btcPrice === null && nowMs >= last.startMs && nowMs <= last.endMs) {
        last.btcPrice = Math.round(liveBtcPrice * 100) / 100;
        if (stats.priceSource === 'none') stats.priceSource = 'live';
        else if (stats.priceSource !== 'live') stats.priceSource = 'mixed';
      }
    }

    const byNodeNamed = stats.byNode.map((n) => {
      const info = nodesByPubkey.get(n.pubkey);
      return {
        ...n,
        name: info?.name || `${pubkeyToNpub(n.pubkey).slice(0, 14)}…`,
        npub: info?.npub || pubkeyToNpub(n.pubkey)
      };
    });

    return {
      ...scope,
      stats,
      byNodeNamed,
      liveBtcPrice
    };
  }

  private setupRoutes(): void {
    // Public short-link redirect endpoint (no IP or access logging).
    // Only resolves codes stored by Mostrifier while built-in mode is enabled.
    this.app.get('/o/:code', (req: Request, res: Response) => {
      const cfg = this.deps.configStore.get();
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      if (cfg.linkShortener.mode !== 'builtin') {
        res.status(404).type('text/plain').send('Not found');
        return;
      }
      const code = String(req.params.code || '');
      const row = this.shortLinkRepo.resolve(code);
      if (!row || !isValidHttpUrl(row.target_url)) {
        res.status(404).type('text/plain').send('Order link expired or not found');
        return;
      }
      res.redirect(302, row.target_url);
    });

    // Health endpoint (used by Docker / Start9 / Umbrel)
    this.app.get('/api/health', (_req: Request, res: Response) => {
      res.json({ status: 'ok', version: APP_VERSION });
    });

    // Session authentication endpoints (used by the Web UI setup & login screen)
    this.app.get('/api/auth/session', (req: Request, res: Response) => {
      const info = this.authStore.getInfo();
      // Only check the HMAC session cookie here — never evaluate Basic auth passwords
      // on this unauthenticated endpoint, which would create an unthrottled password oracle.
      res.json({
        authenticated: this.security.hasValidSessionCookie(req),
        setupRequired: info.setupRequired,
        canChangePassword: info.canChangePassword,
        authSource: info.source,
        version: APP_VERSION
      });
    });

    this.app.post(
      '/api/auth/setup',
      asyncHandler(async (req: Request, res: Response) => {
        if (!this.authStore.isSetupRequired()) {
          res.status(409).json({ error: 'Admin password has already been configured' });
          return;
        }

        const password = typeof req.body?.password === 'string' ? req.body.password : '';
        const confirmPassword =
          typeof req.body?.confirmPassword === 'string' ? req.body.confirmPassword : undefined;

        if (confirmPassword !== undefined && password !== confirmPassword) {
          res.status(400).json({ error: 'Passwords do not match' });
          return;
        }

        try {
          await this.authStore.setupInitialPassword(password);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Invalid password';
          res.status(message === 'Admin password has already been configured' ? 409 : 400).json({ error: message });
          return;
        }

        this.security.clearRevokedSessions();
        this.security.issueSessionCookie(req, res);
        res.json({
          authenticated: true,
          setupRequired: false,
          canChangePassword: this.authStore.canChangePassword()
        });
      })
    );

    this.app.post(
      '/api/auth/login',
      asyncHandler(async (req: Request, res: Response) => {
        if (this.authStore.isSetupRequired()) {
          res.status(409).json({ error: 'Initial password setup is required first' });
          return;
        }

        // Enforce lockout BEFORE verifying the password (prevents scrypt CPU DoS and
        // ensures a valid credential cannot bypass an active brute-force lockout).
        if (!this.security.checkAuthNotRateLimited(req, res)) {
          return;
        }

        const candidate =
          typeof req.body?.password === 'string'
            ? req.body.password
            : typeof req.body?.token === 'string'
              ? req.body.token
              : '';

        // Reserve the attempt before the async scrypt check (parallel-guess safe);
        // it is refunded below if the password turns out to be correct.
        if (!this.security.reserveAuthAttempt(req, res)) {
          return;
        }
        if (!candidate || !(await this.security.verifyPassword(candidate))) {
          res.status(401).json({ error: 'Incorrect password' });
          return;
        }
        this.security.releaseAuthAttempt(req);

        this.security.issueSessionCookie(req, res);
        res.json({
          authenticated: true,
          canChangePassword: this.authStore.canChangePassword()
        });
      })
    );

    this.app.post('/api/auth/logout', (req: Request, res: Response) => {
      const revokedSessionId = this.security.clearSessionCookie(req, res);
      if (revokedSessionId) {
        this.closeSSEClientsForSession(revokedSessionId);
      }
      res.json({ authenticated: false });
    });

    // Change password (requires authenticated session; only available when password is stored in SQLite)
    this.app.post(
      '/api/auth/password',
      asyncHandler(async (req: Request, res: Response) => {
        if (!this.authStore.canChangePassword()) {
          res.status(403).json({
            error: 'Password is managed by the WEB_AUTH_TOKEN environment variable and cannot be changed in the UI'
          });
          return;
        }

        if (!this.security.checkAuthNotRateLimited(req, res)) {
          return;
        }

        const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
        const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
        const confirmPassword =
          typeof req.body?.confirmPassword === 'string' ? req.body.confirmPassword : undefined;

        if (!currentPassword || !newPassword) {
          res.status(400).json({ error: 'Current password and new password are required' });
          return;
        }

        if (confirmPassword !== undefined && newPassword !== confirmPassword) {
          res.status(400).json({ error: 'New passwords do not match' });
          return;
        }

        // Reserve the attempt BEFORE the async scrypt check (parallel-guess safe);
        // refund it if the current password was valid.
        if (!this.security.reserveAuthAttempt(req, res)) {
          return;
        }

        try {
          await this.authStore.changePassword(currentPassword, newPassword);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Unable to update password';
          if (message === 'Current password is incorrect') {
            res.status(401).json({ error: message });
            return;
          }
          this.security.releaseAuthAttempt(req);
          res.status(400).json({ error: message });
          return;
        }
        this.security.releaseAuthAttempt(req);

        // Close existing SSE streams and rotate the caller's session cookie so other devices are signed out
        for (const clientRes of Array.from(this.sseClients.keys())) {
          this.closeSSEClient(clientRes);
        }
        this.security.clearRevokedSessions();
        this.security.issueSessionCookie(req, res);
        res.json({ success: true, message: 'Password updated. Other sessions have been signed out.' });
      })
    );

    // Overview status
    this.app.get('/api/status', (_req: Request, res: Response) => {
      const cfg = this.deps.configStore.get();
      const relays = this.deps.monitor.getRelayStatuses();
      const pendingOrders = this.deps.orderRepo.getPendingOrders();
      const nodes = this.deps.orderRepo.listNodes();
      const stats = this.deps.statsRepo.get24hStats();

      let offers24h = 0;
      for (const c of Object.values(stats.offersByCurrency)) {
        offers24h += c.buyCount + c.sellCount;
      }

      res.json({
        version: APP_VERSION,
        botEnabled: cfg.botEnabled,
        isFirstRun: this.deps.configStore.getIsFirstRun(),
        isReconciling: this.deps.monitor.isReconciling(),
        nextReconcileTime: this.deps.monitor.getNextReconcileTime(),
        nextDailySummaryTime: this.deps.summaryScheduler.getNextRunTime(),
        tor: {
          enabled: cfg.tor.enabled,
          proxyUrl: maskTorProxyUrl(cfg.tor.proxyUrl),
          hasCredentials: hasTorProxyCredentials(cfg.tor.proxyUrl),
          routeNostr: cfg.tor.routeNostr,
          routePrices: cfg.tor.routePrices,
          routeTelegram: cfg.tor.routeTelegram,
          routeWhatsApp: cfg.tor.routeWhatsApp,
          configError: this.deps.torProxy?.getConfigError() ?? null
        },
        channels: this.deps.channels.getAllStatuses(),
        relays,
        counts: {
          pendingOrders: pendingOrders.length,
          discoveredNodes: nodes.length,
          activeRoutes: cfg.routes.filter((r) => r.enabled).length,
          offers24h,
          failedDeletions: this.deps.orderRepo.getExhaustedDeletionCount()
        }
      });
    });

    // Get config
    this.app.get('/api/config', (_req: Request, res: Response) => {
      res.json(this.sanitizeConfigForApi(this.deps.configStore.get()));
    });

    // Update config (partial patch)
    this.app.patch('/api/config', (req: Request, res: Response) => {
      try {
        if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
          res.status(400).json({ error: 'A JSON configuration object is required' });
          return;
        }
        const body = req.body as Partial<AppConfig> & {
          channels?: {
            whatsapp?: { enabled?: boolean };
            telegram?: { enabled?: boolean; botToken?: string };
            signal?: { enabled?: boolean; apiUrl?: string; phoneNumber?: string };
          };
        };

        // Preserve existing Telegram token if caller didn't send a new non-empty one
        const current = this.deps.configStore.get();
        if (body.channels?.telegram && body.channels.telegram.botToken === undefined) {
          body.channels.telegram.botToken = current.channels.telegram.botToken;
        }

        // Link shortener: schema-validate the candidate, and only carry the saved API key
        // over while the provider + API URL are unchanged (never forward a saved secret to a
        // different endpoint). `clearExternalApiKey: true` explicitly removes it.
        if (body.linkShortener !== undefined) {
          if (
            !body.linkShortener ||
            typeof body.linkShortener !== 'object' ||
            Array.isArray(body.linkShortener)
          ) {
            res.status(400).json({ error: 'linkShortener must be an object' });
            return;
          }
          const lsPatch = body.linkShortener as Partial<AppConfig['linkShortener']> & {
            clearExternalApiKey?: boolean;
          };
          const clearKey = lsPatch.clearExternalApiKey === true;
          delete lsPatch.clearExternalApiKey;
          if (typeof lsPatch.builtinBaseUrl === 'string' && lsPatch.builtinBaseUrl.trim()) {
            lsPatch.builtinBaseUrl = normalizeBuiltinBaseUrl(lsPatch.builtinBaseUrl);
          }
          if (typeof lsPatch.externalApiUrl === 'string' && lsPatch.externalApiUrl.trim()) {
            lsPatch.externalApiUrl = normalizeBaseUrl(lsPatch.externalApiUrl);
          }
          lsPatch.externalApiKey = clearKey
            ? ''
            : resolveExternalApiKey(current.linkShortener, lsPatch);
          const parsedLs = LinkShortenerConfigSchema.safeParse({ ...current.linkShortener, ...lsPatch });
          if (!parsedLs.success) {
            res.status(400).json({
              error: parsedLs.error.issues[0]?.message || 'Invalid link shortener configuration'
            });
            return;
          }
          const lsErr = validateShortenerConfig(parsedLs.data);
          if (lsErr) {
            res.status(400).json({ error: lsErr });
            return;
          }
          body.linkShortener = parsedLs.data;
        }

        // Normalize Tor proxy URL if supplied. If the caller echoed back the masked
        // host:port while saved credentials exist, preserve those credentials.
        if (body.tor?.proxyUrl !== undefined) {
          const rawProxy = body.tor.proxyUrl.trim();
          const normalizedProxy = rawProxy ? normalizeTorProxyUrl(rawProxy) : '';
          if (
            normalizedProxy &&
            !hasTorProxyCredentials(normalizedProxy) &&
            hasTorProxyCredentials(current.tor.proxyUrl) &&
            normalizedProxy === maskTorProxyUrl(current.tor.proxyUrl)
          ) {
            body.tor.proxyUrl = current.tor.proxyUrl;
          } else {
            body.tor.proxyUrl = normalizedProxy;
          }
        }

        const nextTor = body.tor ? { ...current.tor, ...body.tor } : current.tor;
        const allowOnion = Boolean(nextTor.enabled && nextTor.routeNostr);

        // Validate relays if provided or if allowLocalRelays / Tor Nostr routing changed
        if (body.relays !== undefined) {
          if (!Array.isArray(body.relays) || body.relays.some((r) => typeof r !== 'string')) {
            res.status(400).json({ error: 'Relays must be an array of wss:// Nostr relay URLs' });
            return;
          }
          const allowLocal = body.allowLocalRelays ?? current.allowLocalRelays;
          const sanitized = body.relays
            .map((r) => sanitizeRelayUrl(r, allowLocal, allowOnion))
            .filter((r): r is string => Boolean(r));
          if (sanitized.length === 0) {
            res.status(400).json({ error: 'At least one valid wss:// Nostr relay URL is required' });
            return;
          }
          body.relays = Array.from(new Set(sanitized));
        } else if (
          (body.allowLocalRelays === false && current.allowLocalRelays) ||
          (!allowOnion && Boolean(current.tor.enabled && current.tor.routeNostr))
        ) {
          const allowLocal = body.allowLocalRelays ?? current.allowLocalRelays;
          const sanitized = current.relays
            .map((r) => sanitizeRelayUrl(r, allowLocal, allowOnion))
            .filter((r): r is string => Boolean(r));
          if (sanitized.length === 0) {
            res.status(400).json({
              error:
                'Cannot apply relay/Tor settings without at least one valid reachable wss:// relay configured'
            });
            return;
          }
          body.relays = Array.from(new Set(sanitized));
        }

        const updated = this.deps.configStore.update(body);
        res.json({ success: true, config: this.sanitizeConfigForApi(updated) });
      } catch (err) {
        const msg = err instanceof Error ? redactSecrets(err.message) : redactSecrets(String(err));
        res.status(400).json({ error: msg });
      }
    });

    // Test Tor SOCKS5H proxy connectivity against check.torproject.org
    this.app.post(
      '/api/tor/test',
      this.security.expensiveRateLimit,
      asyncHandler(async (req: Request, res: Response) => {
        const rawProxyUrl = typeof req.body?.proxyUrl === 'string' ? req.body.proxyUrl.trim() : undefined;
        const currentTor = this.deps.configStore.get().tor;
        // If the UI submitted the masked saved proxy URL unchanged, test the
        // saved URL (with its credentials) rather than dropping credentials.
        let proxyUrl = rawProxyUrl;
        if (
          rawProxyUrl &&
          !hasTorProxyCredentials(rawProxyUrl) &&
          hasTorProxyCredentials(currentTor.proxyUrl)
        ) {
          try {
            if (normalizeTorProxyUrl(rawProxyUrl) === maskTorProxyUrl(currentTor.proxyUrl)) {
              proxyUrl = undefined;
            }
          } catch {
            // Let testConnection report the validation error below.
          }
        }
        const tempManager = this.deps.torProxy ? null : new TorProxyManager();
        const manager = this.deps.torProxy ?? tempManager!;
        try {
          if (tempManager) {
            tempManager.configure(currentTor);
          }
          const result = await manager.testConnection(proxyUrl);
          res.status(result.ok ? 200 : 502).json(result);
        } finally {
          tempManager?.destroy();
        }
      })
    );

    // Test link shortener configuration against a sample Mostro deep link
    this.app.post(
      '/api/shortener/test',
      this.security.expensiveRateLimit,
      asyncHandler(async (req: Request, res: Response) => {
        const current = this.deps.configStore.get();
        const incoming =
          req.body && typeof req.body === 'object' && !Array.isArray(req.body)
            ? (req.body as Partial<AppConfig['linkShortener']> & { clearExternalApiKey?: boolean })
            : {};
        const clearKey = incoming.clearExternalApiKey === true;
        const candidateRaw: Record<string, unknown> = {
          ...current.linkShortener,
          ...incoming,
          externalApiKey: clearKey ? '' : resolveExternalApiKey(current.linkShortener, incoming)
        };
        delete candidateRaw.clearExternalApiKey;
        try {
          if (typeof candidateRaw.builtinBaseUrl === 'string' && candidateRaw.builtinBaseUrl.trim()) {
            candidateRaw.builtinBaseUrl = normalizeBuiltinBaseUrl(candidateRaw.builtinBaseUrl);
          }
          if (typeof candidateRaw.externalApiUrl === 'string' && candidateRaw.externalApiUrl.trim()) {
            candidateRaw.externalApiUrl = normalizeBaseUrl(candidateRaw.externalApiUrl);
          }
        } catch (err) {
          res.status(400).json({
            ok: false,
            error: err instanceof Error ? err.message : 'Invalid URL'
          });
          return;
        }
        const parsedCandidate = LinkShortenerConfigSchema.safeParse(candidateRaw);
        if (!parsedCandidate.success) {
          res.status(400).json({
            ok: false,
            error: parsedCandidate.error.issues[0]?.message || 'Invalid link shortener configuration'
          });
          return;
        }
        const candidate = parsedCandidate.data;
        const sampleRef =
          'mostro:00000000-0000-4000-8000-000000000000?relays=wss://relay.mostro.network&mostro=' +
          '0'.repeat(64);
        const sampleLongUrl = `https://app.mostro.network/#/order_link?link=${encodeURIComponent(sampleRef)}`;
        const result = await this.linkShortener.testConfig(candidate, sampleLongUrl);
        res.status(result.ok ? 200 : 400).json(result);
      })
    );

    // Toggle bot enabled quickly
    this.app.post('/api/bot/toggle', (req: Request, res: Response) => {
      try {
        const body = BotToggleSchema.parse(req.body);
        const updated = this.deps.configStore.update({ botEnabled: body.enabled });
        res.json({ success: true, botEnabled: updated.botEnabled });
      } catch {
        res.status(400).json({ error: 'Expected a JSON body with a boolean enabled field' });
      }
    });

    // Trigger manual reconciliation
    this.app.post(
      '/api/reconcile',
      this.security.expensiveRateLimit,
      asyncHandler(async (_req, res) => {
        await this.deps.monitor.reconcileNow();
        res.json({ success: true, message: 'Order book reconciled with Nostr relays' });
      })
    );

    // Discovered Mostro nodes
    this.app.get('/api/nodes', (_req: Request, res: Response) => {
      const cfg = this.deps.configStore.get();
      const nodes = this.deps.orderRepo.listNodes().map((node) => ({
        ...node,
        healthPercent: this.deps.statsRepo.getNodeHealthPercent(node.pubkey),
        selected: cfg.selectedNodes.includes(node.pubkey)
      }));
      res.json(nodes);
    });

    // Add/pin custom Mostro node by npub or hex pubkey
    this.app.post('/api/nodes', (req: Request, res: Response) => {
      try {
        const body = NodeInputSchema.parse(req.body);
        const hex = normalizePubkey(body.pubkeyOrNpub);
        if (!hex) {
          res.status(400).json({ error: 'Invalid npub or 64-character hex pubkey' });
          return;
        }

        const existing = this.deps.orderRepo.getNode(hex);
        const cfg = this.deps.configStore.get();
        const inserted = this.deps.orderRepo.upsertNode(
          {
            pubkey: hex,
            npub: pubkeyToNpub(hex),
            name: body.name || existing?.name,
            lastSeenAt: existing?.lastSeenAt || Date.now()
          },
          { protected: true, protectedPubkeys: [...cfg.selectedNodes, hex] }
        );
        if (!inserted) {
          res.status(409).json({ error: 'Node storage is at its retention limit' });
          return;
        }
        const nextSelected = Array.from(new Set([...cfg.selectedNodes, hex]));
        this.deps.configStore.update({ selectedNodes: nextSelected });

        res.json({ success: true, node: this.deps.orderRepo.getNode(hex) });
      } catch {
        res.status(400).json({ error: 'Invalid node input' });
      }
    });

    // Pending orders list
    this.app.get('/api/orders', (_req: Request, res: Response) => {
      const nodesByPubkey = new Map(this.deps.orderRepo.listNodes().map((n) => [n.pubkey, n]));
      const orders = this.deps.orderRepo.getPendingOrders().map((row) => ({
        orderKey: row.order_key,
        orderId: row.order_id,
        nodePubkey: row.node_pubkey,
        nodeName: nodesByPubkey.get(row.node_pubkey)?.name || pubkeyToNpub(row.node_pubkey).slice(0, 14) + '…',
        kind: row.kind,
        status: row.status,
        fiatCode: row.fiat_code,
        fiatAmount: row.fiat_amount,
        minAmount: row.min_amount,
        maxAmount: row.max_amount,
        satsAmount: row.sats_amount,
        premium: row.premium,
        paymentMethods: parseStringArrayJson(row.payment_methods),
        expiresAt: row.expires_at,
        firstSeenAt: row.first_seen_at
      }));
      res.json(orders);
    });

    // WhatsApp-specific endpoints
    this.app.get(
      '/api/channels/whatsapp/groups',
      this.security.expensiveRateLimit,
      asyncHandler(async (req, res) => {
        const wa = this.deps.channels.get<BaileysWhatsAppChannel>('whatsapp');
        if (!wa || !wa.isReady()) {
          res.json([]);
          return;
        }
        const force = req.query.refresh === 'true';
        const groups = await wa.listGroups(force);
        res.json(groups);
      })
    );

    this.app.post(
      '/api/channels/whatsapp/logout',
      this.security.expensiveRateLimit,
      asyncHandler(async (_req, res) => {
        const wa = this.deps.channels.get<BaileysWhatsAppChannel>('whatsapp');
        if (!wa) {
          res.status(404).json({ error: 'WhatsApp channel not registered' });
          return;
        }
        await wa.logout();
        res.json({ success: true, message: 'WhatsApp session cleared. Scan the new QR code.' });
      })
    );

    // Signal-specific endpoints
    this.app.get(
      '/api/channels/signal/groups',
      this.security.expensiveRateLimit,
      asyncHandler(async (req, res) => {
        const sig = this.deps.channels.get<SignalChannel>('signal');
        if (!sig || !sig.isReady()) {
          res.json([]);
          return;
        }
        const force = req.query.refresh === 'true';
        const groups = await sig.listGroups(force);
        res.json(groups);
      })
    );

    this.app.post(
      '/api/channels/signal/link',
      this.security.expensiveRateLimit,
      asyncHandler(async (req, res) => {
        const sig = this.deps.channels.get<SignalChannel>('signal');
        if (!sig) {
          res.status(404).json({ error: 'Signal channel not registered' });
          return;
        }
        const deviceName =
          typeof req.body?.deviceName === 'string' && req.body.deviceName.trim()
            ? req.body.deviceName.trim()
            : 'Mostrifier';
        try {
          const qrDataUrl = await sig.requestLinkQr(deviceName);
          res.json({ success: true, qrDataUrl });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          res.status(400).json({ error: message });
        }
      })
    );

    // Test a route (saved or unsaved draft)
    this.app.post(
      '/api/routes/test',
      this.security.expensiveRateLimit,
      asyncHandler(async (req, res) => {
        try {
          const input = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
          const parsed = RouteRuleSchema.parse({
            id: 'test-route',
            name: 'Test Route',
            ...input
          });
          const channel = this.deps.channels.get(parsed.channel);
          if (!channel || !channel.isReady()) {
            res.status(503).json({ error: `${parsed.channel} channel is not connected yet` });
            return;
          }
          await channel.sendTest(parsed);
          res.json({ success: true, message: `Test message sent via ${channel.name}!` });
        } catch (err) {
          const message = err instanceof z.ZodError ? 'Invalid route configuration' : redactSecrets(String(err));
          res.status(400).json({ error: message });
        }
      })
    );

    // Daily summary preview & test send
    this.app.post(
      '/api/summary/preview',
      this.security.expensiveRateLimit,
      asyncHandler(async (req, res) => {
        try {
          const body = SummaryPreviewSchema.parse(req.body || {});
          const cfg = this.deps.configStore.get();
          const summaryConfig = {
            ...cfg.dailySummary,
            ...(body.dailySummary || {}),
            sections: {
              ...cfg.dailySummary.sections,
              ...(body.dailySummary?.sections || {})
            }
          };
          const language = body.language || 'EN';
          const allowedNodes = resolveAllowedNodes(cfg);
          const stats = this.deps.statsRepo.get24hStats({ allowedNodes });
          const nodesByPubkey = new Map(this.deps.orderRepo.listNodes().map((n) => [n.pubkey, n]));

          const activeRouteWithCurrencies = cfg.routes.find((r) => r.enabled && r.currencies.length > 0);
          const currencies: string[] = body.currencies?.length
            ? body.currencies
            : activeRouteWithCurrencies
              ? activeRouteWithCurrencies.currencies
              : Object.keys(stats.offersByCurrency).slice(0, 10).length > 0
                ? Object.keys(stats.offersByCurrency).slice(0, 10)
                : ['USD', 'EUR'];

          const prices = currencies.map((code) => {
            const cached = this.deps.priceService.getCachedBtcPrice(code);
            return {
              currency: code,
              price: cached || (code === 'EUR' ? 88000 : 95000),
              change24h: 1.8,
              source: cached ? ('mostro-nostr' as const) : ('none' as const)
            };
          });

          const formatted = formatDailySummary({
            stats,
            prices,
            currencies,
            nodesByPubkey,
            summaryConfig,
            language
          });
          res.json(formatted);
        } catch (err) {
          const message = err instanceof z.ZodError ? 'Invalid summary preview input' : String(err);
          res.status(400).json({ error: message });
        }
      })
    );

    this.app.post(
      '/api/summary/test',
      this.security.expensiveRateLimit,
      asyncHandler(async (req, res) => {
        const body = SummaryTestSchema.parse(req.body || {});
        const result = await this.deps.summaryScheduler.sendSummaryToAllRoutes(body.routeId);
        if (result.sent === 0 && result.errors.length > 0) {
          res.status(400).json({ error: result.errors.join('; ') });
          return;
        }
        res.json({
          success: true,
          sent: result.sent,
          errors: result.errors,
          message: `Daily summary sent to ${result.sent} route(s)`
        });
      })
    );

    // Periodic summary preview, test send, and custom branding icon upload/delete
    this.app.post(
      '/api/periodic-summary/preview',
      this.security.expensiveRateLimit,
      asyncHandler(async (req, res) => {
        try {
          const body = PeriodicSummaryPreviewSchema.parse(req.body || {});
          const cfg = this.deps.configStore.get();
          const draft = body.periodicSummary;
          const periodicConfig = {
            ...cfg.periodicSummary,
            ...(draft || {}),
            periods: {
              ...cfg.periodicSummary.periods,
              ...(draft?.periods || {})
            },
            branding: {
              ...cfg.periodicSummary.branding,
              ...(draft?.branding || {})
            },
            metrics: {
              ...cfg.periodicSummary.metrics,
              ...(draft?.metrics || {})
            }
          };
          if (periodicConfig.specificNode) {
            const norm = normalizePubkey(periodicConfig.specificNode);
            if (norm) periodicConfig.specificNode = norm;
          }

          const language = body.language || 'EN';
          const route = body.routeId ? cfg.routes.find((r) => r.id === body.routeId) : undefined;
          const allowedNodes = resolvePeriodicAllowedNodes(cfg, periodicConfig, route);
          const nodesByPubkey = new Map(this.deps.orderRepo.listNodes().map((n) => [n.pubkey, n]));
          const singleNode = resolveScopedSingleNode(allowedNodes, nodesByPubkey);

          const window = getCompletedPeriodWindow(body.period, periodicConfig.timezone, language);
          const activeRouteWithCurrencies =
            route && route.currencies.length > 0
              ? route
              : cfg.routes.find((r) => r.enabled && r.currencies.length > 0);
          const currencies =
            route && route.currencies.length > 0 ? route.currencies : undefined;

          const stats = body.useSampleData
            ? buildSamplePeriodStats(window, activeRouteWithCurrencies?.currencies || ['PYG', 'USD'])
            : this.deps.statsRepo.getPeriodStats({
                startMs: window.startMs,
                endMs: window.endMs,
                prevStartMs: window.prevStartMs,
                prevEndMs: window.prevEndMs,
                chartBuckets: window.chartBuckets,
                allowedNodes,
                currencies
              });

          const formatted = formatPeriodicSummary({
            window,
            stats,
            periodicConfig,
            language,
            singleNode
          });

          let imageDataUrl: string | null = null;
          let imageBytes = 0;
          let imageWidth = 0;
          let imageHeight = 0;
          if (periodicConfig.format === 'infographic') {
            const resolvedIcon = await this.iconLoader.resolveBrandingIcon({
              mode: periodicConfig.branding.iconMode,
              nodePictureUrl: singleNode?.picture
            });
            const rendered = renderPeriodicInfographicPng({
              window,
              stats,
              periodicConfig,
              language,
              singleNode,
              iconDataUrl: resolvedIcon?.dataUrl ?? null,
              iconSource: resolvedIcon?.source
            });
            imageDataUrl = `data:image/png;base64,${rendered.buffer.toString('base64')}`;
            imageBytes = rendered.bytes;
            imageWidth = rendered.width;
            imageHeight = rendered.height;
          }

          res.json({
            period: body.period,
            periodKey: window.periodKey,
            format: periodicConfig.format,
            hasCustomIcon: this.iconLoader.hasCustomIcon(),
            settledTrades: stats.settled.totalTrades,
            whatsappText: formatted.whatsappText,
            telegramHtml: formatted.telegramHtml,
            captionText: formatted.captionText,
            captionHtml: formatted.captionHtml,
            imageDataUrl,
            imageBytes,
            imageWidth,
            imageHeight
          });
        } catch (err) {
          const message = err instanceof z.ZodError ? 'Invalid periodic summary preview input' : String(err);
          res.status(400).json({ error: message });
        }
      })
    );

    this.app.post(
      '/api/periodic-summary/test',
      this.security.expensiveRateLimit,
      asyncHandler(async (req, res) => {
        try {
          const body = PeriodicSummaryTestSchema.parse(req.body || {});
          const result = await this.periodicSummaryScheduler.sendPeriodNow({
            period: body.period,
            routeId: body.routeId,
            useSampleData: body.useSampleData
          });
          if (result.sent === 0 && result.errors.length > 0) {
            res.status(400).json({ error: result.errors.join('; ') });
            return;
          }
          res.json({
            success: true,
            sent: result.sent,
            skipped: result.skipped,
            errors: result.errors,
            message: `${body.period[0].toUpperCase()}${body.period.slice(1)} summary sent to ${result.sent} route(s)`
          });
        } catch (err) {
          const message = err instanceof z.ZodError ? 'Invalid periodic summary test input' : String(err);
          res.status(400).json({ error: message });
        }
      })
    );

    this.app.post(
      '/api/periodic-summary/icon',
      this.security.expensiveRateLimit,
      (req: Request, res: Response) => {
        try {
          const body = PeriodicSummaryIconUploadSchema.parse(req.body || {});
          const saved = this.iconLoader.saveCustomIconFromDataUrl(body.dataUrl);
          res.json({
            success: true,
            hasCustomIcon: true,
            mimeType: saved.mimeType,
            bytes: saved.bytes,
            message: `Custom branding icon saved (${Math.round(saved.bytes / 1024)} KB)`
          });
        } catch (err) {
          const message = err instanceof z.ZodError ? 'Invalid icon payload' : err instanceof Error ? err.message : String(err);
          res.status(400).json({ error: message });
        }
      }
    );

    this.app.delete(
      '/api/periodic-summary/icon',
      this.security.expensiveRateLimit,
      (_req: Request, res: Response) => {
        this.iconLoader.deleteCustomIcon();
        res.json({
          success: true,
          hasCustomIcon: false,
          message: 'Custom branding icon removed'
        });
      }
    );

    // Real-time Statistics Dashboard API (authenticated admins only)
    this.app.get('/api/stats/dashboard', (req: Request, res: Response) => {
      try {
        const resolved = this.resolveStatsQuery(req);
        res.json({
          generatedAt: Date.now(),
          range: resolved.window.range,
          rangeLabel: resolved.window.rangeLabel,
          granularity: resolved.window.granularity,
          scopeLabel: resolved.scopeLabel,
          liveBtcPrice: resolved.liveBtcPrice,
          ...resolved.stats,
          byNode: resolved.byNodeNamed
        });
      } catch (err) {
        if (err instanceof InvalidDashboardRangeError) {
          res.status(400).json({ error: err.message });
          return;
        }
        throw err;
      }
    });

    this.app.get(
      '/api/stats/export.csv',
      this.security.expensiveRateLimit,
      (req: Request, res: Response) => {
        const mode = typeof req.query.mode === 'string' ? req.query.mode.trim().toLowerCase() : 'timeline';
        const stamp = new Date().toISOString().slice(0, 10);

        if (mode === 'offers') {
          let scope: ReturnType<WebServer['parseStatsScope']>;
          try {
            scope = this.parseStatsScope(req);
          } catch (err) {
            if (err instanceof InvalidDashboardRangeError) {
              res.status(400).json({ error: err.message });
              return;
            }
            throw err;
          }
          const safeRange = scope.window.range.replace(/[^a-z0-9_-]/gi, '');
          const filename = `mostrifier-offers-${safeRange}-${stamp}.csv`;
          res.setHeader('Content-Type', 'text/csv; charset=utf-8');
          res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
          res.write(
            [
              'event_time_iso',
              'settled_at_iso',
              'node_name',
              'node_pubkey',
              'currency',
              'side',
              'status',
              'was_taken',
              'volume_sats',
              'fiat_amount',
              'premium_pct'
            ].join(',') + '\r\n'
          );
          for (const row of this.deps.statsRepo.iterateOffersForExport({
            startMs: scope.window.startMs,
            endMs: scope.window.endMs,
            allowedNodes: scope.allowedNodes,
            currencies: scope.currencyFilter,
            side: scope.side
          })) {
            const nodeName = scope.nodesByPubkey.get(row.nodePubkey)?.name || '';
            res.write(
              [
                csvCell(new Date(row.eventTimeMs).toISOString()),
                csvCell(row.settledAtMs ? new Date(row.settledAtMs).toISOString() : ''),
                csvCell(nodeName),
                csvCell(row.nodePubkey),
                csvCell(row.currency),
                csvCell(row.side),
                csvCell(row.status),
                csvCell(row.wasTaken),
                csvCell(row.volumeSats),
                csvCell(row.fiatAmount),
                csvCell(row.premium)
              ].join(',') + '\r\n'
            );
          }
          res.end();
          return;
        }

        let resolved: ReturnType<WebServer['resolveStatsQuery']>;
        try {
          resolved = this.resolveStatsQuery(req);
        } catch (err) {
          if (err instanceof InvalidDashboardRangeError) {
            res.status(400).json({ error: err.message });
            return;
          }
          throw err;
        }

        const safeRange = resolved.window.range.replace(/[^a-z0-9_-]/gi, '');
        const filename = `mostrifier-stats-${safeRange}-${stamp}.csv`;
        const lines: string[] = [
          [
            'bucket_label',
            'bucket_start_iso',
            'bucket_end_iso',
            'settled_trades',
            'buy_trades',
            'sell_trades',
            'listed_orders',
            'volume_sats',
            'buy_volume_sats',
            'sell_volume_sats',
            'median_premium_pct',
            'buy_median_premium_pct',
            'sell_median_premium_pct',
            `btc_price_${resolved.priceCurrency}`
          ].join(',')
        ];
        for (const b of resolved.stats.timeline) {
          lines.push(
            [
              csvCell(b.label),
              csvCell(new Date(b.startMs).toISOString()),
              csvCell(new Date(b.endMs).toISOString()),
              csvCell(b.trades),
              csvCell(b.buyTrades),
              csvCell(b.sellTrades),
              csvCell(b.listedCount),
              csvCell(b.volumeSats),
              csvCell(b.buyVolumeSats),
              csvCell(b.sellVolumeSats),
              csvCell(b.medianPremium),
              csvCell(b.buyMedianPremium),
              csvCell(b.sellMedianPremium),
              csvCell(b.btcPrice)
            ].join(',')
          );
        }

        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(`${lines.join('\r\n')}\r\n`);
      }
    );

    this.app.get(
      '/api/stats/card.png',
      this.security.expensiveRateLimit,
      (req: Request, res: Response) => {
        let resolved: ReturnType<WebServer['resolveStatsQuery']>;
        try {
          resolved = this.resolveStatsQuery(req);
        } catch (err) {
          if (err instanceof InvalidDashboardRangeError) {
            res.status(400).json({ error: err.message });
            return;
          }
          throw err;
        }
        const themeParam = typeof req.query.theme === 'string' ? req.query.theme.trim().toLowerCase() : 'dark';
        const theme = themeParam === 'light' ? 'light' : 'dark';
        const rendered = renderStatsCardPng({
          stats: resolved.stats,
          rangeLabel: resolved.window.rangeLabel,
          scopeLabel: resolved.scopeLabel,
          theme,
          liveBtcPrice: resolved.liveBtcPrice
        });
        const stamp = new Date().toISOString().slice(0, 10);
        const safeRange = resolved.window.range.replace(/[^a-z0-9_-]/gi, '');
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Content-Disposition', `attachment; filename="mostrifier-stats-${safeRange}-${stamp}.png"`);
        res.send(rendered.buffer);
      }
    );

    // Maintenance endpoints
    this.app.post(
      '/api/maintenance/clear-orders',
      this.security.expensiveRateLimit,
      (_req: Request, res: Response) => {
        this.deps.orderRepo.clearAllOrders();
        res.json({ success: true, message: 'Tracked order history cleared' });
      }
    );

    this.app.post(
      '/api/maintenance/reset-stats',
      this.security.expensiveRateLimit,
      (_req: Request, res: Response) => {
        this.deps.statsRepo.reset();
        res.json({ success: true, message: 'All historical statistics permanently reset' });
      }
    );

    this.app.post(
      '/api/maintenance/retry-deletions',
      this.security.expensiveRateLimit,
      (_req: Request, res: Response) => {
        const restored = this.deps.orderRepo.resetExhaustedDeletionRetries();
        res.json({
          success: true,
          restored,
          message: `${restored} dead-letter deletion(s) queued for retry`
        });
      }
    );

    // Reference metadata for UI dropdowns
    this.app.get('/api/meta', (_req: Request, res: Response) => {
      res.json({
        currencies: DEFAULT_CURRENCIES,
        countries: COUNTRY_CODES,
        timezones: TIMEZONES,
        defaultClosingMessages: DEFAULT_RANDOM_CLOSING_MESSAGES
      });
    });

    // Recent logs
    this.app.get('/api/logs', (_req: Request, res: Response) => {
      res.json(logger.getRecentLogs(120));
    });

    // Unified Server-Sent Events stream (QR codes, channel states, relay states, logs)
    this.app.get('/api/events', (req: Request, res: Response) => {
      const ip = req.socket.remoteAddress || 'unknown';
      const clientsForIp = Array.from(this.sseClients.values()).filter((client) => client.ip === ip).length;
      if (this.sseClients.size >= MAX_SSE_CLIENTS || clientsForIp >= MAX_SSE_CLIENTS_PER_IP) {
        res.status(429).json({ error: 'Too many event-stream connections' });
        return;
      }

      req.socket.setTimeout(0);
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const session = this.security.getSessionFromRequest(req);
      const keepAlive = setInterval(() => {
        this.writeSSE(res, ': ping\n\n');
      }, 25000);
      this.sseClients.set(res, {
        response: res,
        ip,
        sessionId: session?.id ?? null,
        expiresAt: session?.exp ?? null,
        keepAlive
      });

      const channels = `event: channels\ndata: ${JSON.stringify(this.deps.channels.getAllStatuses())}\n\n`;
      const relays = `event: relays\ndata: ${JSON.stringify(this.deps.monitor.getRelayStatuses())}\n\n`;
      if (!this.writeSSE(res, channels) || !this.writeSSE(res, relays)) return;

      req.on('close', () => this.closeSSEClient(res));
    });
  }

  private setupErrorHandler(): void {
    const handler: ErrorRequestHandler = (err, _req, res, next) => {
      if (res.headersSent) {
        next(err);
        return;
      }
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: 'Invalid request input' });
        return;
      }
      if (err?.type === 'entity.too.large') {
        res.status(413).json({ error: 'Request body is too large' });
        return;
      }
      if (err instanceof SyntaxError && (err as SyntaxError & { status?: number }).status === 400) {
        res.status(400).json({ error: 'Malformed JSON request' });
        return;
      }
      log.error('Unhandled web request error', { error: err instanceof Error ? err.message : String(err) });
      res.status(500).json({ error: 'Internal server error' });
    };
    this.app.use(handler);
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server = this.app.listen(this.port, this.host, () => {
        log.info(`Web UI listening on http://${this.host}:${this.port}`);
        resolve();
      });
      this.server.headersTimeout = 10_000;
      this.server.requestTimeout = 30_000;
      this.server.keepAliveTimeout = 5_000;
      this.server.maxRequestsPerSocket = 1_000;
      this.server.on('connection', (socket) => {
        this.sockets.add(socket);
        socket.on('close', () => this.sockets.delete(socket));
      });
      this.server.on('error', reject);
    });
  }

  stop(): Promise<void> {
    if (this.statsChangedListener) {
      this.deps.statsRepo.off('changed', this.statsChangedListener);
      this.statsChangedListener = null;
    }
    if (this.statsBroadcastTimer) {
      clearTimeout(this.statsBroadcastTimer);
      this.statsBroadcastTimer = null;
    }
    for (const res of Array.from(this.sseClients.keys())) {
      this.closeSSEClient(res);
    }
    const server = this.server;
    if (!server) return Promise.resolve();

    return new Promise((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(forceCloseTimer);
        this.server = null;
        resolve();
      };
      const forceCloseTimer = setTimeout(() => {
        server.closeAllConnections();
        for (const socket of this.sockets) socket.destroy();
        this.sockets.clear();
        finish();
      }, 2000);
      server.close(finish);
      server.closeIdleConnections();
    });
  }
}
