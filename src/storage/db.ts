import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { logger } from '../utils/logger.js';

const log = logger.child('db');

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
      fs.mkdirSync(dataDir, { recursive: true });
      this.dbPath = dbPath || path.join(dataDir, 'mostrifier.db');
    }

    this.db = new Database(this.dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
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
    this.db.close();
  }
}
