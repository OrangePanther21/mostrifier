import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { logger } from '../utils/logger.js';

const log = logger.child('db');

// All state created by the application is private by default, including files
// created by dependencies which do not specify restrictive modes themselves.
process.umask(0o077);

export function securePrivateDirectory(directoryPath: string): void {
  fs.mkdirSync(directoryPath, { recursive: true, mode: 0o700 });
  fs.chmodSync(directoryPath, 0o700);

  for (const entry of fs.readdirSync(directoryPath, { withFileTypes: true })) {
    const entryPath = path.join(directoryPath, entry.name);
    if (entry.isDirectory()) {
      securePrivateDirectory(entryPath);
    } else if (entry.isFile()) {
      fs.chmodSync(entryPath, 0o600);
    }
  }
}

export function secureDatabaseFiles(dbPath: string): void {
  if (dbPath === ':memory:') return;
  for (const filePath of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) {
    if (fs.existsSync(filePath)) {
      fs.chmodSync(filePath, 0o600);
    }
  }
}

export function resolveDataDir(): string {
  if (process.env.DATA_DIR) {
    return path.resolve(process.env.DATA_DIR);
  }
  try {
    if (fs.existsSync('/data')) {
      fs.accessSync('/data', fs.constants.W_OK);
      return '/data';
    }
  } catch {
    // fallback to local ./data
  }
  return path.resolve('./data');
}

interface Migration {
  version: number;
  name: string;
  up: (db: Database.Database) => void;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS kv_config (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS mostro_nodes (
          pubkey TEXT PRIMARY KEY,
          npub TEXT NOT NULL,
          name TEXT,
          about TEXT,
          picture TEXT,
          website TEXT,
          version TEXT,
          fee REAL,
          min_order_amount INTEGER,
          max_order_amount INTEGER,
          fiat_currencies TEXT,
          protocol_version TEXT,
          escrow_mode TEXT,
          maintenance_mode INTEGER DEFAULT 0,
          bond_enabled INTEGER DEFAULT 0,
          relays_json TEXT,
          health_status TEXT,
          health_updated_at INTEGER,
          last_seen_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS tracked_orders (
          order_key TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          node_pubkey TEXT NOT NULL,
          kind TEXT NOT NULL,
          status TEXT NOT NULL,
          fiat_code TEXT NOT NULL,
          fiat_amount REAL,
          min_amount REAL,
          max_amount REAL,
          sats_amount INTEGER,
          premium REAL,
          payment_methods TEXT,
          expires_at INTEGER,
          event_created_at INTEGER NOT NULL,
          first_seen_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sent_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          order_key TEXT NOT NULL,
          route_id TEXT NOT NULL,
          channel TEXT NOT NULL,
          target_key TEXT NOT NULL,
          message_ref TEXT NOT NULL,
          sent_at INTEGER NOT NULL,
          delete_pending INTEGER DEFAULT 0,
          delete_attempts INTEGER DEFAULT 0,
          UNIQUE(order_key, route_id),
          FOREIGN KEY (order_key) REFERENCES tracked_orders(order_key) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_sent_messages_order ON sent_messages(order_key);
        CREATE INDEX IF NOT EXISTS idx_sent_messages_delete ON sent_messages(delete_pending);

        CREATE TABLE IF NOT EXISTS stats_offers (
          order_key TEXT PRIMARY KEY,
          hour_bucket INTEGER NOT NULL,
          node_pubkey TEXT NOT NULL,
          currency TEXT NOT NULL,
          side TEXT NOT NULL,
          volume_sats INTEGER NOT NULL DEFAULT 0,
          premium REAL
        );

        CREATE INDEX IF NOT EXISTS idx_stats_offers_bucket ON stats_offers(hour_bucket);

        CREATE TABLE IF NOT EXISTS stats_node_health (
          hour_bucket INTEGER NOT NULL,
          node_pubkey TEXT NOT NULL,
          checks INTEGER NOT NULL DEFAULT 0,
          healthy_checks INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (hour_bucket, node_pubkey)
        );
      `);
    }
  },
  {
    version: 2,
    name: 'security_event_identity_and_retention',
    up: (db) => {
      const orderColumns = new Set(
        (db.pragma('table_info(tracked_orders)') as Array<{ name: string }>).map((column) => column.name)
      );
      if (!orderColumns.has('event_id')) {
        db.exec("ALTER TABLE tracked_orders ADD COLUMN event_id TEXT NOT NULL DEFAULT ''");
      }
      if (!orderColumns.has('expiration')) {
        db.exec('ALTER TABLE tracked_orders ADD COLUMN expiration INTEGER');
      }

      const nodeColumns = new Set(
        (db.pragma('table_info(mostro_nodes)') as Array<{ name: string }>).map((column) => column.name)
      );
      for (const source of ['info', 'profile', 'health', 'relays']) {
        if (!nodeColumns.has(`${source}_event_at`)) {
          db.exec(`ALTER TABLE mostro_nodes ADD COLUMN ${source}_event_at INTEGER NOT NULL DEFAULT 0`);
        }
        if (!nodeColumns.has(`${source}_event_id`)) {
          db.exec(`ALTER TABLE mostro_nodes ADD COLUMN ${source}_event_id TEXT NOT NULL DEFAULT ''`);
        }
      }
      db.exec(`
        UPDATE mostro_nodes SET health_event_at = COALESCE(health_updated_at, 0)
        WHERE health_event_at = 0;
        CREATE INDEX IF NOT EXISTS idx_tracked_orders_retention
          ON tracked_orders(status, updated_at);
        CREATE INDEX IF NOT EXISTS idx_mostro_nodes_last_seen
          ON mostro_nodes(last_seen_at);
      `);
    }
  },
  {
    version: 3,
    name: 'persisted_revoked_sessions',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS revoked_sessions (
          session_id TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_revoked_sessions_expires
          ON revoked_sessions(expires_at);
      `);
    }
  },
  {
    version: 4,
    name: 'stats_offer_status',
    up: (db) => {
      const statsColumns = new Set(
        (db.pragma('table_info(stats_offers)') as Array<{ name: string }>).map((column) => column.name)
      );
      if (!statsColumns.has('status')) {
        db.exec("ALTER TABLE stats_offers ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'");
      }
      db.exec(`
        UPDATE stats_offers
        SET status = COALESCE(
          (SELECT t.status FROM tracked_orders t WHERE t.order_key = stats_offers.order_key),
          status
        );
        CREATE INDEX IF NOT EXISTS idx_stats_offers_bucket_status
          ON stats_offers(hour_bucket, status);
      `);
    }
  },
  {
    version: 5,
    name: 'short_links',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS short_links (
          code TEXT PRIMARY KEY,
          order_key TEXT NOT NULL,
          target_url TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_short_links_order_target
          ON short_links(order_key, target_url);
        CREATE INDEX IF NOT EXISTS idx_short_links_expires
          ON short_links(expires_at);
      `);
    }
  },
  {
    version: 6,
    name: 'periodic_summaries_and_lifetime_stats',
    up: (db) => {
      const statsColumns = new Set(
        (db.pragma('table_info(stats_offers)') as Array<{ name: string }>).map((column) => column.name)
      );
      if (!statsColumns.has('event_time_ms')) {
        db.exec('ALTER TABLE stats_offers ADD COLUMN event_time_ms INTEGER');
      }
      if (!statsColumns.has('settled_at_ms')) {
        db.exec('ALTER TABLE stats_offers ADD COLUMN settled_at_ms INTEGER');
      }
      if (!statsColumns.has('fiat_amount')) {
        db.exec('ALTER TABLE stats_offers ADD COLUMN fiat_amount REAL');
      }
      if (!statsColumns.has('was_taken')) {
        db.exec('ALTER TABLE stats_offers ADD COLUMN was_taken INTEGER NOT NULL DEFAULT 0');
      }

      // Backfill existing rows from hour_bucket and tracked_orders when available.
      db.exec(`
        UPDATE stats_offers
        SET event_time_ms = hour_bucket * 3600000
        WHERE event_time_ms IS NULL;

        UPDATE stats_offers
        SET settled_at_ms = COALESCE(event_time_ms, hour_bucket * 3600000)
        WHERE status = 'success' AND settled_at_ms IS NULL;

        UPDATE stats_offers
        SET was_taken = 1
        WHERE status IN ('in-progress', 'success') AND was_taken = 0;

        UPDATE stats_offers
        SET fiat_amount = (
          SELECT COALESCE(t.fiat_amount, t.max_amount, t.min_amount)
          FROM tracked_orders t
          WHERE t.order_key = stats_offers.order_key
        )
        WHERE fiat_amount IS NULL;

        CREATE INDEX IF NOT EXISTS idx_stats_offers_event_time
          ON stats_offers(event_time_ms);
        CREATE INDEX IF NOT EXISTS idx_stats_offers_settled_at
          ON stats_offers(settled_at_ms);

        CREATE TABLE IF NOT EXISTS stats_lifetime_archive (
          node_pubkey TEXT NOT NULL,
          currency TEXT NOT NULL,
          side TEXT NOT NULL,
          trade_count INTEGER NOT NULL DEFAULT 0,
          volume_sats INTEGER NOT NULL DEFAULT 0,
          volume_fiat REAL NOT NULL DEFAULT 0,
          first_trade_ms INTEGER,
          PRIMARY KEY (node_pubkey, currency, side)
        );

        CREATE TABLE IF NOT EXISTS sent_periodic_summaries (
          period_type TEXT NOT NULL,
          period_key TEXT NOT NULL,
          route_id TEXT NOT NULL,
          sent_at INTEGER NOT NULL,
          PRIMARY KEY (period_type, period_key, route_id)
        );

        CREATE INDEX IF NOT EXISTS idx_sent_periodic_sent_at
          ON sent_periodic_summaries(sent_at);
      `);
    }
  },
  {
    version: 7,
    name: 'stats_btc_price_history',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS stats_btc_prices (
          hour_bucket INTEGER NOT NULL,
          currency TEXT NOT NULL,
          price REAL NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (hour_bucket, currency)
        );

        CREATE INDEX IF NOT EXISTS idx_stats_btc_prices_currency_bucket
          ON stats_btc_prices(currency, hour_bucket);
      `);
    }
  }
];

export class AppDatabase {
  public readonly db: Database.Database;
  public readonly dbPath: string;

  constructor(dbPath?: string) {
    if (dbPath === ':memory:') {
      this.dbPath = ':memory:';
    } else {
      const dataDir = dbPath ? path.dirname(dbPath) : resolveDataDir();
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dataDir, 0o700);
      this.dbPath = dbPath || path.join(dataDir, 'mostrifier.db');
      secureDatabaseFiles(this.dbPath);
    }

    this.db = new Database(this.dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
    secureDatabaseFiles(this.dbPath);
    log.info(`SQLite database ready at ${this.dbPath} (schema v${this.getSchemaVersion()})`);
  }

  getSchemaVersion(): number {
    return Number(this.db.pragma('user_version', { simple: true }) || 0);
  }

  private migrate(): void {
    const currentVersion = this.getSchemaVersion();
    const pending = MIGRATIONS.filter((m) => m.version > currentVersion);
    if (pending.length === 0) return;

    for (const migration of pending) {
      const runMigration = this.db.transaction(() => {
        migration.up(this.db);
        this.db.pragma(`user_version = ${migration.version}`);
      });
      runMigration();
      log.info(`Applied DB migration v${migration.version}: ${migration.name}`);
    }
  }

  close(): void {
    secureDatabaseFiles(this.dbPath);
    this.db.close();
    secureDatabaseFiles(this.dbPath);
  }
}
