import { EventEmitter } from 'events';
import { nip19 } from 'nostr-tools';
import { AppDatabase } from '../storage/db.js';
import { AppConfig, AppConfigSchema } from './schema.js';
import { logger } from '../utils/logger.js';

const log = logger.child('config');
const CONFIG_KEY = 'app_config';

export function normalizePubkey(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  if (trimmed.startsWith('npub1')) {
    try {
      const decoded = nip19.decode(trimmed);
      if (decoded.type === 'npub' && typeof decoded.data === 'string') {
        return decoded.data.toLowerCase();
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function pubkeyToNpub(hexPubkey: string): string {
  try {
    return nip19.npubEncode(hexPubkey.toLowerCase());
  } catch {
    return hexPubkey;
  }
}

function normalizeNodeList(nodes: string[]): string[] {
  return Array.from(
    new Set(
      nodes.map((node) => {
        const normalized = normalizePubkey(node);
        if (!normalized) throw new Error('Invalid Mostro node pubkey or npub');
        return normalized;
      })
    )
  );
}

export class ConfigStore extends EventEmitter {
  private config: AppConfig;
  private isFirstRun = false;

  constructor(private readonly database: AppDatabase) {
    super();
    this.config = this.load();
  }

  private buildEnvDefaults(): AppConfig {
    const relaysEnv = process.env.NOSTR_RELAYS
      ? process.env.NOSTR_RELAYS.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;

    const nodesEnv = process.env.MOSTRO_NODES
      ? normalizeNodeList(process.env.MOSTRO_NODES.split(',').map((s) => s.trim()).filter(Boolean))
      : [];

    const reconcileMinutes = process.env.RECONCILE_INTERVAL_MINUTES
      ? parseInt(process.env.RECONCILE_INTERVAL_MINUTES, 10)
      : 5;

    const telegramToken = process.env.TELEGRAM_BOT_TOKEN || '';
    const whatsappEnabled = process.env.WHATSAPP_ENABLED !== 'false';
    let signalApiUrl = (process.env.SIGNAL_API_URL || 'http://signal-api:8080').trim();
    try {
      const parsedSignalUrl = new URL(signalApiUrl);
      if (
        !['http:', 'https:'].includes(parsedSignalUrl.protocol) ||
        !parsedSignalUrl.hostname ||
        parsedSignalUrl.username ||
        parsedSignalUrl.password
      ) {
        throw new Error('unsupported');
      }
    } catch {
      log.warn('Ignoring invalid SIGNAL_API_URL (expected http:// or https:// without credentials); using the default');
      signalApiUrl = 'http://signal-api:8080';
    }
    const signalPhoneNumber = (process.env.SIGNAL_PHONE_NUMBER || '').trim();
    const signalEnabled =
      process.env.SIGNAL_ENABLED === 'true' ||
      (process.env.SIGNAL_ENABLED !== 'false' && Boolean(signalPhoneNumber));

    const torProxyEnv = (process.env.TOR_PROXY || process.env.SOCKS_PROXY || '').trim();
    const torProxyUrl = torProxyEnv || 'socks5h://127.0.0.1:9050';
    const torEnabled =
      process.env.TOR_ENABLED === 'true' ||
      (process.env.TOR_ENABLED !== 'false' && Boolean(torProxyEnv));

    return AppConfigSchema.parse({
      botEnabled: process.env.BOT_ENABLED === 'true',
      reconcileIntervalMinutes: Number.isFinite(reconcileMinutes) ? Math.max(1, reconcileMinutes) : 5,
      orderLinkTemplate:
        process.env.ORDER_LINK_TEMPLATE || 'https://app.mostro.network/#/order_link?link={mostroLink}',
      relays: relaysEnv && relaysEnv.length > 0 ? relaysEnv : undefined,
      allowLocalRelays: process.env.ALLOW_LOCAL_RELAYS === 'true',
      nodeMonitorMode: 'selected',
      selectedNodes: nodesEnv,
      channels: {
        whatsapp: { enabled: whatsappEnabled },
        telegram: {
          enabled: Boolean(telegramToken),
          botToken: telegramToken
        },
        signal: {
          enabled: signalEnabled,
          apiUrl: signalApiUrl,
          phoneNumber: signalPhoneNumber
        }
      },
      routes: [],
      tor: {
        enabled: torEnabled,
        proxyUrl: torProxyUrl,
        routeNostr: process.env.TOR_ROUTE_NOSTR !== 'false',
        routePrices: process.env.TOR_ROUTE_PRICES !== 'false',
        routeTelegram: process.env.TOR_ROUTE_TELEGRAM !== 'false',
        routeWhatsApp: process.env.TOR_ROUTE_WHATSAPP === 'true'
      },
      linkShortener: {},
      dailySummary: {},
      periodicSummary: {}
    });
  }

  private load(): AppConfig {
    const row = this.database.db
      .prepare('SELECT value FROM kv_config WHERE key = ?')
      .get(CONFIG_KEY) as { value: string } | undefined;

    if (!row) {
      this.isFirstRun = true;
      const defaults = this.buildEnvDefaults();
      log.info('No saved configuration found — using environment defaults (first run)');
      return defaults;
    }

    try {
      const parsedJson = JSON.parse(row.value);
      const parsed = AppConfigSchema.parse(parsedJson);
      this.isFirstRun = false;
      return parsed;
    } catch (err) {
      log.warn('Failed to parse saved config, falling back to defaults', {
        error: err instanceof Error ? err.message : String(err)
      });
      this.isFirstRun = true;
      return this.buildEnvDefaults();
    }
  }

  get(): AppConfig {
    return this.config;
  }

  getDatabase(): AppDatabase {
    return this.database;
  }

  getIsFirstRun(): boolean {
    return this.isFirstRun;
  }

  update(patch: Partial<AppConfig>): AppConfig {
    const merged = {
      ...this.config,
      ...patch,
      channels: patch.channels
        ? {
            whatsapp: { ...this.config.channels.whatsapp, ...patch.channels.whatsapp },
            telegram: { ...this.config.channels.telegram, ...patch.channels.telegram },
            signal: { ...this.config.channels.signal, ...patch.channels.signal }
          }
        : this.config.channels,
      tor: patch.tor
        ? {
            ...this.config.tor,
            ...patch.tor
          }
        : this.config.tor,
      linkShortener: patch.linkShortener
        ? {
            ...this.config.linkShortener,
            ...patch.linkShortener
          }
        : this.config.linkShortener,
      dailySummary: patch.dailySummary
        ? {
            ...this.config.dailySummary,
            ...patch.dailySummary,
            sections: patch.dailySummary.sections
              ? { ...this.config.dailySummary.sections, ...patch.dailySummary.sections }
              : this.config.dailySummary.sections
          }
        : this.config.dailySummary,
      periodicSummary: patch.periodicSummary
        ? {
            ...this.config.periodicSummary,
            ...patch.periodicSummary,
            periods: patch.periodicSummary.periods
              ? { ...this.config.periodicSummary.periods, ...patch.periodicSummary.periods }
              : this.config.periodicSummary.periods,
            branding: patch.periodicSummary.branding
              ? { ...this.config.periodicSummary.branding, ...patch.periodicSummary.branding }
              : this.config.periodicSummary.branding,
            metrics: patch.periodicSummary.metrics
              ? { ...this.config.periodicSummary.metrics, ...patch.periodicSummary.metrics }
              : this.config.periodicSummary.metrics
          }
        : this.config.periodicSummary
    };

    // Normalize any npubs passed into selectedNodes, periodicSummary.specificNode, or route.nodes
    if (merged.selectedNodes) {
      merged.selectedNodes = normalizeNodeList(merged.selectedNodes);
    }

    if (merged.periodicSummary?.specificNode) {
      const normalized = normalizePubkey(merged.periodicSummary.specificNode);
      if (!normalized) {
        throw new Error('Invalid Mostro node pubkey or npub for periodic summary');
      }
      merged.periodicSummary = {
        ...merged.periodicSummary,
        specificNode: normalized
      };
    }

    if (merged.routes) {
      merged.routes = merged.routes.map((route) => ({
        ...route,
        currencies: Array.from(new Set(route.currencies.map((c) => c.trim().toUpperCase()).filter(Boolean))),
        nodes: normalizeNodeList(route.nodes)
      }));
    }

    const validated = AppConfigSchema.parse(merged);
    const previous = this.config;
    this.config = validated;
    this.isFirstRun = false;

    this.database.db
      .prepare(
        `INSERT INTO kv_config (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(CONFIG_KEY, JSON.stringify(validated), Date.now());

    this.emit('changed', validated, previous);
    log.info('Configuration updated and saved');
    return validated;
  }
}
