import express, { Express, Request, Response } from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { ChannelRegistry } from '../channels/registry.js';
import { BaileysWhatsAppChannel } from '../channels/whatsapp/baileysChannel.js';
import {
  AppConfig,
  COUNTRY_CODES,
  DEFAULT_CURRENCIES,
  RouteRuleSchema
} from '../config/schema.js';
import { ConfigStore, normalizePubkey, pubkeyToNpub } from '../config/store.js';
import { DEFAULT_RANDOM_CLOSING_MESSAGES } from '../formatting/closingMessages.js';
import { formatDailySummary } from '../formatting/summaryFormatter.js';
import { OrderMonitor } from '../nostr/types.js';
import { sanitizeRelayUrl } from '../nostr/parser.js';
import { PriceService } from '../pricing/priceService.js';
import { DailySummaryScheduler, resolveAllowedNodes } from '../scheduler/dailySummary.js';
import { OrderRepository } from '../storage/orderRepo.js';
import { StatsRepository } from '../storage/statsRepo.js';
import { LogEntry, logger } from '../utils/logger.js';
import { APP_VERSION } from '../utils/version.js';

const log = logger.child('web');
const __dirname = path.dirname(fileURLToPath(import.meta.url));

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
  channels: ChannelRegistry;
  monitor: OrderMonitor;
  priceService: PriceService;
  summaryScheduler: DailySummaryScheduler;
  host?: string;
  port?: number;
}

export class WebServer {
  public readonly app: Express;
  private server: http.Server | null = null;
  private sseClients = new Set<Response>();
  private readonly host: string;
  private readonly port: number;

  constructor(private readonly deps: WebServerDeps) {
    this.app = express();
    this.host = deps.host || process.env.WEB_HOST || '127.0.0.1';
    this.port = deps.port || parseInt(process.env.WEB_PORT || '12598', 10);

    this.setupMiddleware();
    this.setupRoutes();
    this.setupLiveEvents();
  }

  private setupMiddleware(): void {
    this.app.use(express.json({ limit: '1mb' }));
    const publicDir = path.join(__dirname, 'public');
    this.app.use(express.static(publicDir));
  }

  private broadcastSSE(type: string, data: unknown): void {
    const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.sseClients) {
      try {
        res.write(payload);
      } catch {
        this.sseClients.delete(res);
      }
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
  }

  private sanitizeConfigForApi(cfg: AppConfig): Record<string, unknown> {
    return {
      ...cfg,
      isFirstRun: this.deps.configStore.getIsFirstRun(),
      channels: {
        whatsapp: cfg.channels.whatsapp,
        telegram: {
          enabled: cfg.channels.telegram.enabled,
          hasBotToken: Boolean(cfg.channels.telegram.botToken),
          botTokenMasked: cfg.channels.telegram.botToken
            ? `${cfg.channels.telegram.botToken.slice(0, 6)}••••${cfg.channels.telegram.botToken.slice(-4)}`
            : ''
        }
      }
    };
  }

  private setupRoutes(): void {
    // Health endpoint (used by Docker / Start9 / Umbrel)
    this.app.get('/api/health', (_req: Request, res: Response) => {
      const relays = this.deps.monitor.getRelayStatuses();
      const connectedRelays = relays.filter((r) => r.connected).length;
      res.json({
        status: 'ok',
        version: APP_VERSION,
        uptimeSeconds: Math.floor(process.uptime()),
        botEnabled: this.deps.configStore.get().botEnabled,
        relaysConnected: connectedRelays,
        relaysTotal: relays.length
      });
    });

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
        channels: this.deps.channels.getAllStatuses(),
        relays,
        counts: {
          pendingOrders: pendingOrders.length,
          discoveredNodes: nodes.length,
          activeRoutes: cfg.routes.filter((r) => r.enabled).length,
          offers24h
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
        const body = req.body as Partial<AppConfig> & {
          channels?: {
            whatsapp?: { enabled?: boolean };
            telegram?: { enabled?: boolean; botToken?: string };
          };
        };

        // Preserve existing Telegram token if caller didn't send a new non-empty one
        const current = this.deps.configStore.get();
        if (body.channels?.telegram && body.channels.telegram.botToken === undefined) {
          body.channels.telegram.botToken = current.channels.telegram.botToken;
        }

        // Validate relays if provided
        if (body.relays) {
          const allowLocal = body.allowLocalRelays ?? current.allowLocalRelays;
          const sanitized = body.relays
            .map((r) => sanitizeRelayUrl(r, allowLocal))
            .filter((r): r is string => Boolean(r));
          if (sanitized.length === 0) {
            res.status(400).json({ error: 'At least one valid wss:// Nostr relay URL is required' });
            return;
          }
          body.relays = Array.from(new Set(sanitized));
        }

        const updated = this.deps.configStore.update(body);
        res.json({ success: true, config: this.sanitizeConfigForApi(updated) });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(400).json({ error: msg });
      }
    });

    // Toggle bot enabled quickly
    this.app.post('/api/bot/toggle', (req: Request, res: Response) => {
      const enabled = Boolean(req.body?.enabled);
      const updated = this.deps.configStore.update({ botEnabled: enabled });
      res.json({ success: true, botEnabled: updated.botEnabled });
    });

    // Trigger manual reconciliation
    this.app.post('/api/reconcile', async (_req: Request, res: Response) => {
      try {
        await this.deps.monitor.reconcileNow();
        res.json({ success: true, message: 'Order book reconciled with Nostr relays' });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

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
      const raw = String(req.body?.pubkeyOrNpub || '').trim();
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : undefined;
      const hex = normalizePubkey(raw);
      if (!hex) {
        res.status(400).json({ error: 'Invalid npub or 64-character hex pubkey' });
        return;
      }

      const existing = this.deps.orderRepo.getNode(hex);
      this.deps.orderRepo.upsertNode({
        pubkey: hex,
        npub: pubkeyToNpub(hex),
        name: name || existing?.name,
        lastSeenAt: existing?.lastSeenAt || Date.now()
      });

      const cfg = this.deps.configStore.get();
      const nextSelected = Array.from(new Set([...cfg.selectedNodes, hex]));
      this.deps.configStore.update({ selectedNodes: nextSelected });

      res.json({ success: true, node: this.deps.orderRepo.getNode(hex) });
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
        paymentMethods: row.payment_methods ? JSON.parse(row.payment_methods) : [],
        expiresAt: row.expires_at,
        firstSeenAt: row.first_seen_at
      }));
      res.json(orders);
    });

    // WhatsApp-specific endpoints
    this.app.get('/api/channels/whatsapp/groups', async (req: Request, res: Response) => {
      const wa = this.deps.channels.get<BaileysWhatsAppChannel>('whatsapp');
      if (!wa || !wa.isReady()) {
        res.json([]);
        return;
      }
      const force = req.query.refresh === 'true';
      const groups = await wa.listGroups(force);
      res.json(groups);
    });

    this.app.post('/api/channels/whatsapp/logout', async (_req: Request, res: Response) => {
      const wa = this.deps.channels.get<BaileysWhatsAppChannel>('whatsapp');
      if (!wa) {
        res.status(404).json({ error: 'WhatsApp channel not registered' });
        return;
      }
      await wa.logout();
      res.json({ success: true, message: 'WhatsApp session cleared. Scan the new QR code.' });
    });

    // Test a route (saved or unsaved draft)
    this.app.post('/api/routes/test', async (req: Request, res: Response) => {
      try {
        const parsed = RouteRuleSchema.parse({
          id: req.body.id || 'test-route',
          name: req.body.name || 'Test Route',
          ...req.body
        });
        const channel = this.deps.channels.get(parsed.channel);
        if (!channel || !channel.isReady()) {
          res.status(503).json({ error: `${parsed.channel} channel is not connected yet` });
          return;
        }
        await channel.sendTest(parsed);
        res.json({ success: true, message: `Test message sent via ${channel.name}!` });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // Daily summary preview & test send
    this.app.post('/api/summary/preview', async (req: Request, res: Response) => {
      try {
        const cfg = this.deps.configStore.get();
        const summaryConfig = {
          ...cfg.dailySummary,
          ...(req.body?.dailySummary || {}),
          sections: {
            ...cfg.dailySummary.sections,
            ...(req.body?.dailySummary?.sections || {})
          }
        };
        const language = req.body?.language === 'ES' ? 'ES' : 'EN';
        const allowedNodes = resolveAllowedNodes(cfg);
        const stats = this.deps.statsRepo.get24hStats({ allowedNodes });
        const nodesByPubkey = new Map(this.deps.orderRepo.listNodes().map((n) => [n.pubkey, n]));

        // Default preview currencies: first enabled route's currencies, else active stats currencies, else USD/EUR
        const activeRouteWithCurrencies = cfg.routes.find((r) => r.enabled && r.currencies.length > 0);
        const currencies: string[] =
          Array.isArray(req.body?.currencies) && req.body.currencies.length > 0
            ? req.body.currencies
            : activeRouteWithCurrencies
              ? activeRouteWithCurrencies.currencies
              : Object.keys(stats.offersByCurrency).length > 0
                ? Object.keys(stats.offersByCurrency)
                : ['USD', 'EUR'];

        // Use cached prices for fast preview, fallback to sample values if none cached yet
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
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    this.app.post('/api/summary/test', async (req: Request, res: Response) => {
      const routeId = typeof req.body?.routeId === 'string' ? req.body.routeId : undefined;
      const result = await this.deps.summaryScheduler.sendSummaryToAllRoutes(routeId);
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
    });

    // Maintenance endpoints
    this.app.post('/api/maintenance/clear-orders', (_req: Request, res: Response) => {
      this.deps.orderRepo.clearAllOrders();
      res.json({ success: true, message: 'Tracked order history cleared' });
    });

    this.app.post('/api/maintenance/reset-stats', (_req: Request, res: Response) => {
      this.deps.statsRepo.reset();
      res.json({ success: true, message: '24h statistics reset' });
    });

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
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      this.sseClients.add(res);

      // Push initial snapshot
      res.write(`event: channels\ndata: ${JSON.stringify(this.deps.channels.getAllStatuses())}\n\n`);
      res.write(`event: relays\ndata: ${JSON.stringify(this.deps.monitor.getRelayStatuses())}\n\n`);

      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(keepAlive);
          this.sseClients.delete(res);
        }
      }, 25000);

      req.on('close', () => {
        clearInterval(keepAlive);
        this.sseClients.delete(res);
      });
    });
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server = this.app.listen(this.port, this.host, () => {
        log.info(`Web UI listening on http://${this.host}:${this.port}`);
        resolve();
      });
      this.server.on('error', reject);
    });
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      for (const client of this.sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      this.sseClients.clear();

      if (this.server) {
        this.server.close(() => resolve());
      } else {
        resolve();
      }
    });
  }
}
