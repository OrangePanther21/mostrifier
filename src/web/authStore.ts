import crypto from 'crypto';
import { AppDatabase } from '../storage/db.js';
import { logger } from '../utils/logger.js';

const log = logger.child('auth');
const AUTH_KEY = 'web_auth';
const MAX_REVOKED_SESSIONS = 10_000;

export const MIN_UI_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 256;
export const MIN_ENV_TOKEN_LENGTH = 24;
export const MAX_ENV_TOKEN_LENGTH = 1024;

interface StoredAuthRecord {
  version: 1;
  passwordHash: string;
  salt: string;
  sessionSecret: string;
  updatedAt: number;
}

export type AuthSource = 'env' | 'db' | 'unconfigured';

export interface AuthStateInfo {
  setupRequired: boolean;
  canChangePassword: boolean;
  source: AuthSource;
}

export interface PasswordValidationResult {
  valid: boolean;
  error?: string;
}

export function validateUiPassword(password: string): PasswordValidationResult {
  if (typeof password !== 'string') {
    return { valid: false, error: 'Password is required' };
  }
  if (password.length < MIN_UI_PASSWORD_LENGTH) {
    return {
      valid: false,
      error: `Password must be at least ${MIN_UI_PASSWORD_LENGTH} characters long`
    };
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return {
      valid: false,
      error: `Password must be at most ${MAX_PASSWORD_LENGTH} characters long`
    };
  }
  if (!/[A-Za-z]/.test(password)) {
    return { valid: false, error: 'Password must include at least one letter' };
  }
  if (!/\d/.test(password)) {
    return { valid: false, error: 'Password must include at least one number' };
  }
  if (!/[^A-Za-z0-9]/.test(password)) {
    return { valid: false, error: 'Password must include at least one special character' };
  }
  return { valid: true };
}

function safeEqualString(actual: string, expected: string): boolean {
  const actualHash = crypto.createHash('sha256').update(actual).digest();
  const expectedHash = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(actualHash, expectedHash);
}

function hashPasswordScryptAsync(password: string, saltHex: string): Promise<string> {
  const salt = Buffer.from(saltHex, 'hex');
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey.toString('hex'));
    });
  });
}

function resolveEnvPassword(explicitToken?: string): string | null {
  const raw = (explicitToken !== undefined ? explicitToken : process.env.WEB_AUTH_TOKEN) ?? '';
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length < MIN_ENV_TOKEN_LENGTH) {
    throw new Error(
      `WEB_AUTH_TOKEN must be at least ${MIN_ENV_TOKEN_LENGTH} characters long when set (or omit it to configure a password in the Web UI)`
    );
  }
  if (trimmed.length > MAX_ENV_TOKEN_LENGTH) {
    throw new Error(`WEB_AUTH_TOKEN must be at most ${MAX_ENV_TOKEN_LENGTH} characters long`);
  }
  return trimmed;
}

export class AuthStore {
  private readonly envPassword: string | null;
  private readonly envSessionSecret: Buffer | null;
  private dbRecord: StoredAuthRecord | null = null;

  constructor(private readonly database: AppDatabase, explicitEnvToken?: string) {
    this.envPassword = resolveEnvPassword(explicitEnvToken);
    this.envSessionSecret = this.envPassword
      ? crypto.createHash('sha256').update(`mostrifier-session:${this.envPassword}`).digest()
      : null;

    if (!this.envPassword) {
      this.dbRecord = this.loadDbRecord();
    }
  }

  private loadDbRecord(): StoredAuthRecord | null {
    const row = this.database.db
      .prepare('SELECT value FROM kv_config WHERE key = ?')
      .get(AUTH_KEY) as { value: string } | undefined;
    if (!row) return null;

    try {
      const parsed = JSON.parse(row.value) as Partial<StoredAuthRecord>;
      if (
        parsed.version === 1 &&
        typeof parsed.passwordHash === 'string' &&
        /^[0-9a-f]{128}$/i.test(parsed.passwordHash) &&
        typeof parsed.salt === 'string' &&
        /^[0-9a-f]{32,128}$/i.test(parsed.salt) &&
        typeof parsed.sessionSecret === 'string' &&
        /^[0-9a-f]{64}$/i.test(parsed.sessionSecret)
      ) {
        return {
          version: 1,
          passwordHash: parsed.passwordHash,
          salt: parsed.salt,
          sessionSecret: parsed.sessionSecret,
          updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now()
        };
      }
      log.warn('Stored web auth record had an unexpected shape; requiring fresh password setup');
      return null;
    } catch {
      log.warn('Failed to parse stored web auth record; requiring fresh password setup');
      return null;
    }
  }

  private saveDbRecord(record: StoredAuthRecord): void {
    this.database.db
      .prepare(
        `INSERT INTO kv_config (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(AUTH_KEY, JSON.stringify(record), record.updatedAt);
    this.dbRecord = record;
  }

  private async buildDbRecord(password: string): Promise<StoredAuthRecord> {
    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = await hashPasswordScryptAsync(password, salt);
    const sessionSecret = crypto.randomBytes(32).toString('hex');
    return {
      version: 1,
      passwordHash,
      salt,
      sessionSecret,
      updatedAt: Date.now()
    };
  }

  getInfo(): AuthStateInfo {
    if (this.envPassword !== null) {
      return {
        setupRequired: false,
        canChangePassword: false,
        source: 'env'
      };
    }
    if (this.dbRecord) {
      return {
        setupRequired: false,
        canChangePassword: true,
        source: 'db'
      };
    }
    return {
      setupRequired: true,
      canChangePassword: true,
      source: 'unconfigured'
    };
  }

  isSetupRequired(): boolean {
    return this.envPassword === null && this.dbRecord === null;
  }

  canChangePassword(): boolean {
    return this.envPassword === null;
  }

  getSessionSecret(): Buffer | null {
    if (this.envSessionSecret) return this.envSessionSecret;
    if (this.dbRecord) return Buffer.from(this.dbRecord.sessionSecret, 'hex');
    return null;
  }

  async verifyPassword(candidate: string): Promise<boolean> {
    if (typeof candidate !== 'string' || !candidate) {
      return false;
    }
    if (this.envPassword !== null) {
      if (candidate.length > MAX_ENV_TOKEN_LENGTH) return false;
      return safeEqualString(candidate, this.envPassword);
    }
    if (!this.dbRecord || candidate.length > MAX_PASSWORD_LENGTH) {
      return false;
    }
    const derived = await hashPasswordScryptAsync(candidate, this.dbRecord.salt);
    return crypto.timingSafeEqual(
      Buffer.from(derived, 'hex'),
      Buffer.from(this.dbRecord.passwordHash, 'hex')
    );
  }

  async setupInitialPassword(password: string): Promise<void> {
    if (this.envPassword !== null) {
      throw new Error('Password is already managed by WEB_AUTH_TOKEN');
    }
    if (this.dbRecord !== null) {
      throw new Error('Admin password has already been configured');
    }
    const validation = validateUiPassword(password);
    if (!validation.valid) {
      throw new Error(validation.error);
    }
    const record = await this.buildDbRecord(password);
    const result = this.database.db
      .prepare(
        `INSERT OR IGNORE INTO kv_config (key, value, updated_at)
         VALUES (?, ?, ?)`
      )
      .run(AUTH_KEY, JSON.stringify(record), record.updatedAt);
    if (result.changes === 0) {
      this.dbRecord = this.loadDbRecord();
      throw new Error('Admin password has already been configured');
    }
    this.dbRecord = record;
    log.info('Admin password created via initial Web UI setup');
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    if (this.envPassword !== null) {
      throw new Error('Password is managed by the WEB_AUTH_TOKEN environment variable and cannot be changed here');
    }
    if (!this.dbRecord) {
      throw new Error('Initial password setup has not been completed yet');
    }
    if (!(await this.verifyPassword(currentPassword))) {
      throw new Error('Current password is incorrect');
    }
    const validation = validateUiPassword(newPassword);
    if (!validation.valid) {
      throw new Error(validation.error);
    }
    if (currentPassword === newPassword) {
      throw new Error('New password must be different from your current password');
    }
    const record = await this.buildDbRecord(newPassword);
    this.saveDbRecord(record);
    log.info('Admin password updated and existing sessions invalidated');
  }

  revokeSession(sessionId: string, expiresAt: number): void {
    const now = Date.now();
    this.database.db.transaction(() => {
      this.database.db.prepare('DELETE FROM revoked_sessions WHERE expires_at <= ?').run(now);
      this.database.db
        .prepare(
          `INSERT INTO revoked_sessions (session_id, expires_at)
           VALUES (?, ?)
           ON CONFLICT(session_id) DO UPDATE SET expires_at = excluded.expires_at`
        )
        .run(sessionId, expiresAt);
      const count = this.database.db
        .prepare('SELECT COUNT(*) AS count FROM revoked_sessions')
        .get() as { count: number };
      if (count.count > MAX_REVOKED_SESSIONS) {
        const overflow = count.count - MAX_REVOKED_SESSIONS;
        this.database.db
          .prepare(
            `DELETE FROM revoked_sessions
             WHERE session_id IN (
               SELECT session_id FROM revoked_sessions
               ORDER BY expires_at ASC
               LIMIT ?
             )`
          )
          .run(overflow);
      }
    })();
  }

  isSessionRevoked(sessionId: string): boolean {
    const row = this.database.db
      .prepare('SELECT expires_at FROM revoked_sessions WHERE session_id = ?')
      .get(sessionId) as { expires_at: number } | undefined;
    if (!row) return false;
    if (row.expires_at <= Date.now()) {
      this.database.db.prepare('DELETE FROM revoked_sessions WHERE session_id = ?').run(sessionId);
      return false;
    }
    return true;
  }

  clearRevokedSessions(): void {
    this.database.db.prepare('DELETE FROM revoked_sessions').run();
  }
}
