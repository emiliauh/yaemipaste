import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ConfigService } from './config.service.js'
import {
  AVATAR_ALLOWED_MIMES,
  deriveSecretKey,
  encryptSecret,
  isEncryptedSecret,
  parseDataUrlImage,
} from './crypto.js'

export type DbRow = Record<string, any>
type PreparedStatement = ReturnType<DatabaseSync['prepare']>

export const SCHEMA_VERSION = 1

const V1_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    token TEXT UNIQUE NOT NULL,
    created_at INTEGER NOT NULL,
    is_admin INTEGER NOT NULL DEFAULT 0,
    suspended_at INTEGER,
    suspended_reason TEXT,
    session_version INTEGER NOT NULL DEFAULT 0,
    avatar_color TEXT,
    avatar_mime TEXT,
    avatar_blob BLOB,
    avatar_hash TEXT,
    pins TEXT
  );
  CREATE TABLE IF NOT EXISTS passkeys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    credential_id TEXT UNIQUE NOT NULL,
    public_key BLOB NOT NULL,
    sign_count INTEGER NOT NULL DEFAULT 0,
    transports TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    name TEXT,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_passkeys_user_id ON passkeys(user_id);
  CREATE TABLE IF NOT EXISTS tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK(kind IN ('registration', 'revoked', 'admin_claim')),
    token_value TEXT UNIQUE NOT NULL,
    label TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    used_at INTEGER,
    revoked_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_tokens_kind_created ON tokens(kind, created_at DESC);
  CREATE TABLE IF NOT EXISTS admin_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    updated_by TEXT
  );
  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    actor TEXT,
    action TEXT NOT NULL,
    target TEXT,
    status TEXT NOT NULL,
    reason TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_audit_log_created_at ON audit_log(created_at DESC);
  CREATE TABLE IF NOT EXISTS webhooks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT NOT NULL,
    events TEXT NOT NULL,
    secret_preview TEXT,
    secret_enc TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    updated_by TEXT
  );
  CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    webhook_id INTEGER,
    event TEXT NOT NULL,
    status TEXT NOT NULL,
    status_code INTEGER,
    error TEXT,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER,
    dismissed_at INTEGER,
    FOREIGN KEY(webhook_id) REFERENCES webhooks(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_created_at ON webhook_deliveries(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook_id ON webhook_deliveries(webhook_id, id DESC);
  CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_status_dismissed ON webhook_deliveries(status, dismissed_at);
  CREATE TABLE IF NOT EXISTS uploads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    owner_scope TEXT NOT NULL,
    file_name TEXT NOT NULL,
    storage_key TEXT UNIQUE NOT NULL,
    kind TEXT NOT NULL DEFAULT 'file' CHECK(kind IN ('file', 'url', 'oneshot', 'oneshot_url')),
    size_bytes INTEGER NOT NULL,
    mime_type TEXT NOT NULL,
    display_name TEXT,
    uploader TEXT,
    source TEXT,
    password_salt TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS idx_uploads_owner_created ON uploads(owner_scope, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_uploads_user_created ON uploads(user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_uploads_file_name ON uploads(file_name);
  CREATE INDEX IF NOT EXISTS idx_uploads_expires_at ON uploads(expires_at) WHERE expires_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_uploads_kind_file ON uploads(kind, file_name);
`

@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name)
  readonly db: DatabaseSync
  readonly path: string
  readonly secretKey: Buffer
  private readonly stmtCache = new Map<string, PreparedStatement>()

  constructor(config: ConfigService) {
    this.path = process.env.DB_PATH || '/var/lib/yaemipaste-auth/users.db'
    this.secretKey = deriveSecretKey(process.env.JWT_SECRET || 'change-me-in-production')
    if (this.path !== ':memory:') mkdirSync(dirname(this.path), { recursive: true })
    this.db = new DatabaseSync(this.path)
    const pragmas = this.path === ':memory:'
      ? 'PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;'
      : 'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;'
    this.db.exec(pragmas)
    this.initialize(config.value.passkeysEnabled)
    this.logger.log(`Using SQLite database ${this.path} (schema v${this.userVersion()})`)
  }

  userVersion(): number {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
    return Number(row?.user_version ?? 0)
  }

  private tableExists(name: string): boolean {
    const row = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(name)
    return !!row
  }

  private tableColumns(name: string): Set<string> {
    if (!this.tableExists(name)) return new Set()
    const rows = this.db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>
    return new Set(rows.map(row => row.name))
  }

  private initialize(passkeysEnabledByDefault: boolean) {
    const version = this.userVersion()
    if (version < 1) {
      if (this.tableExists('users')) {
        this.migrateV0ToV1()
      } else {
        this.db.exec(V1_SCHEMA_SQL)
        this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      }
    }
    this.ensureTurnstileSecretEncrypted()
    const now = nowSeconds()
    const access = process.env.ALLOW_ANONYMOUS_UPLOADS === '1' ? 'public' : 'private'
    const insert = this.db.prepare('INSERT OR IGNORE INTO admin_settings (key,value,updated_at,updated_by) VALUES (?,?,?,?)')
    for (const [key, value] of [
      ['app_name', 'yaemipaste'],
      ['public_title', 'yaemipaste'],
      ['base_api_url', ''],
      ['registration_enabled', 'true'],
      ['file_size_limit_bytes', '0'],
      ['file_size_limit_unlimited', 'false'],
      ['upload_access_mode', access],
      ['passkeys_enabled', passkeysEnabledByDefault ? 'true' : 'false'],
    ]) {
      insert.run(key, value, now, 'system')
    }
  }

  private migrateV0ToV1() {
    this.logger.log('Migrating SQLite schema from v0 to v1')
    this.db.exec('PRAGMA foreign_keys = OFF')
    let migrated = false
    this.db.exec('BEGIN IMMEDIATE')
    try {
      // 1. Rebuild users -> drop dead/write-only/ephemeral columns, convert avatar_image -> binary BLOB
      const userCols = this.tableColumns('users')
      this.db.exec(`
        CREATE TABLE users_v1 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT UNIQUE NOT NULL,
          password TEXT NOT NULL,
          token TEXT UNIQUE NOT NULL,
          created_at INTEGER NOT NULL,
          is_admin INTEGER NOT NULL DEFAULT 0,
          suspended_at INTEGER,
          suspended_reason TEXT,
          session_version INTEGER NOT NULL DEFAULT 0,
          avatar_color TEXT,
          avatar_mime TEXT,
          avatar_blob BLOB,
          avatar_hash TEXT,
          pins TEXT
        )
      `)
      const selectUsers = this.db.prepare(`
        SELECT id, username, password, token, created_at,
          ${userCols.has('is_admin') ? 'is_admin' : '0 AS is_admin'},
          ${userCols.has('suspended_at') ? 'suspended_at' : 'NULL AS suspended_at'},
          ${userCols.has('suspended_reason') ? 'suspended_reason' : 'NULL AS suspended_reason'},
          ${userCols.has('session_version') ? 'session_version' : '0 AS session_version'},
          ${userCols.has('avatar_color') ? 'avatar_color' : 'NULL AS avatar_color'},
          ${userCols.has('avatar_image') ? 'avatar_image' : 'NULL AS avatar_image'}
        FROM users
      `)
      const insertUser = this.db.prepare(`
        INSERT INTO users_v1 (
          id, username, password, token, created_at, is_admin,
          suspended_at, suspended_reason, session_version,
          avatar_color, avatar_mime, avatar_blob, avatar_hash, pins
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `)
      for (const row of selectUsers.all() as DbRow[]) {
        const parsedAvatar = typeof row.avatar_image === 'string' && row.avatar_image.trim()
          ? parseDataUrlImage(row.avatar_image, AVATAR_ALLOWED_MIMES, 1_500_000)
          : null
        insertUser.run(
          row.id,
          row.username,
          row.password,
          row.token,
          row.created_at,
          Number(row.is_admin ?? 0),
          row.suspended_at ?? null,
          row.suspended_reason ?? null,
          Number(row.session_version ?? 0),
          row.avatar_color ?? null,
          parsedAvatar?.mime ?? null,
          parsedAvatar?.buffer ?? null,
          parsedAvatar?.hash ?? null,
        )
      }
      this.db.exec('DROP TABLE users; ALTER TABLE users_v1 RENAME TO users;')

      // 2. Rebuild passkeys -> drop duplicated/drifting passkey_data JSON
      if (this.tableExists('passkeys')) {
        const pkCols = this.tableColumns('passkeys')
        this.db.exec(`
          CREATE TABLE passkeys_v1 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            credential_id TEXT UNIQUE NOT NULL,
            public_key BLOB NOT NULL,
            sign_count INTEGER NOT NULL DEFAULT 0,
            transports TEXT,
            created_at INTEGER NOT NULL,
            last_used_at INTEGER,
            name TEXT,
            FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
          )
        `)
        const selectPk = this.db.prepare(`
          SELECT id, user_id, credential_id, public_key, sign_count, transports, created_at, last_used_at,
            ${pkCols.has('name') ? 'name' : 'NULL AS name'},
            ${pkCols.has('passkey_data') ? 'passkey_data' : 'NULL AS passkey_data'}
          FROM passkeys
        `)
        const insertPk = this.db.prepare(`
          INSERT INTO passkeys_v1 (id, user_id, credential_id, public_key, sign_count, transports, created_at, last_used_at, name)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        for (const row of selectPk.all() as DbRow[]) {
          let publicKey = row.public_key
          if ((!publicKey || publicKey.length === 0) && typeof row.passkey_data === 'string' && row.passkey_data) {
            try {
              const parsed = JSON.parse(row.passkey_data)
              if (typeof parsed?.publicKey === 'string' && parsed.publicKey) {
                publicKey = Buffer.from(parsed.publicKey, 'base64url')
              }
            } catch { /* ignore malformed legacy json */ }
          }
          insertPk.run(
            row.id,
            row.user_id,
            row.credential_id,
            publicKey ?? Buffer.alloc(0),
            Number(row.sign_count ?? 0),
            row.transports ?? null,
            row.created_at,
            row.last_used_at ?? null,
            row.name ?? null,
          )
        }
        this.db.exec('DROP TABLE passkeys; ALTER TABLE passkeys_v1 RENAME TO passkeys;')
      }

      // 3. Merge registration_tokens, revoked_tokens, and admin_claims into unified tokens table
      this.db.exec(`
        CREATE TABLE tokens (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL CHECK(kind IN ('registration', 'revoked', 'admin_claim')),
          token_value TEXT UNIQUE NOT NULL,
          label TEXT,
          created_at INTEGER NOT NULL,
          expires_at INTEGER,
          used_at INTEGER,
          revoked_at INTEGER
        )
      `)
      const insertToken = this.db.prepare(`
        INSERT INTO tokens (kind, token_value, label, created_at, expires_at, used_at, revoked_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(token_value) DO UPDATE SET
          revoked_at = COALESCE(tokens.revoked_at, excluded.revoked_at)
      `)
      if (this.tableExists('registration_tokens')) {
        const rows = this.db.prepare('SELECT token, label, created_at, expires_at, revoked_at FROM registration_tokens').all() as DbRow[]
        for (const row of rows) {
          insertToken.run('registration', row.token, row.label ?? null, row.created_at, row.expires_at ?? null, null, row.revoked_at ?? null)
        }
        this.db.exec('DROP TABLE registration_tokens')
      }
      if (this.tableExists('revoked_tokens')) {
        const rows = this.db.prepare('SELECT token, revoked_at FROM revoked_tokens').all() as DbRow[]
        for (const row of rows) {
          insertToken.run('revoked', row.token, null, row.revoked_at, null, null, row.revoked_at)
        }
        this.db.exec('DROP TABLE revoked_tokens')
      }
      if (this.tableExists('admin_claims')) {
        const rows = this.db.prepare('SELECT token_hash, created_at, expires_at, used_at FROM admin_claims').all() as DbRow[]
        for (const row of rows) {
          insertToken.run('admin_claim', row.token_hash, null, row.created_at, row.expires_at ?? null, row.used_at ?? null, null)
        }
        this.db.exec('DROP TABLE admin_claims')
      }

      // 4. Clean admin_settings (drop orphaned key, encrypt turnstile_secret_key)
      if (this.tableExists('admin_settings')) {
        this.db.prepare("DELETE FROM admin_settings WHERE key = 'storage_warning_bytes'").run()
        const secretRow = this.db.prepare("SELECT value FROM admin_settings WHERE key = 'turnstile_secret_key'").get() as { value?: string } | undefined
        if (secretRow?.value && secretRow.value.trim() && !isEncryptedSecret(secretRow.value)) {
          const encrypted = encryptSecret(this.secretKey, secretRow.value.trim())
          this.db.prepare("UPDATE admin_settings SET value = ? WHERE key = 'turnstile_secret_key'").run(encrypted)
        }
      }

      // 5. Clean noisy dashboard view entries from audit_log
      if (this.tableExists('audit_log')) {
        this.db.prepare("DELETE FROM audit_log WHERE action = 'admin.dashboard.view'").run()
      }

      // 6. Rebuild webhooks (drop write-only secret_hash)
      if (this.tableExists('webhooks')) {
        const whCols = this.tableColumns('webhooks')
        this.db.exec(`
          CREATE TABLE webhooks_v1 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            url TEXT NOT NULL,
            events TEXT NOT NULL,
            secret_preview TEXT,
            secret_enc TEXT,
            enabled INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            updated_by TEXT
          )
        `)
        this.db.exec(`
          INSERT INTO webhooks_v1 (id, url, events, secret_preview, secret_enc, enabled, created_at, updated_at, updated_by)
          SELECT id, url, events, secret_preview,
            ${whCols.has('secret_enc') ? 'secret_enc' : 'NULL'},
            enabled, created_at, updated_at, updated_by
          FROM webhooks
        `)
        this.db.exec('DROP TABLE webhooks; ALTER TABLE webhooks_v1 RENAME TO webhooks;')
      }

      // 7. Rebuild webhook_deliveries (drop write-only payload, reconcile AUTOINCREMENT)
      if (this.tableExists('webhook_deliveries')) {
        const wdCols = this.tableColumns('webhook_deliveries')
        this.db.exec(`
          CREATE TABLE webhook_deliveries_v1 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            webhook_id INTEGER,
            event TEXT NOT NULL,
            status TEXT NOT NULL,
            status_code INTEGER,
            error TEXT,
            created_at INTEGER NOT NULL,
            delivered_at INTEGER,
            dismissed_at INTEGER,
            FOREIGN KEY(webhook_id) REFERENCES webhooks(id) ON DELETE SET NULL
          )
        `)
        this.db.exec(`
          INSERT INTO webhook_deliveries_v1 (id, webhook_id, event, status, status_code, error, created_at, delivered_at, dismissed_at)
          SELECT id, webhook_id, event, status, status_code, error, created_at, delivered_at,
            ${wdCols.has('dismissed_at') ? 'dismissed_at' : 'NULL'}
          FROM webhook_deliveries
        `)
        this.db.exec('DROP TABLE webhook_deliveries; ALTER TABLE webhook_deliveries_v1 RENAME TO webhook_deliveries;')
      }

      // 8. Ensure remaining v1 tables and all indexes exist
      this.db.exec(V1_SCHEMA_SQL)

      // 9. Verify foreign key integrity before committing
      const fkViolations = this.db.prepare('PRAGMA foreign_key_check').all()
      if (fkViolations.length > 0) {
        throw new Error(`Foreign key check failed during v0->v1 migration: ${JSON.stringify(fkViolations.slice(0, 5))}`)
      }

      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      this.db.exec('COMMIT')
      migrated = true
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON')
    }

    if (migrated && this.path !== ':memory:') {
      try {
        this.db.exec('VACUUM')
      } catch (error) {
        this.logger.warn(`Post-migration VACUUM skipped: ${String(error)}`)
      }
    }
    this.logger.log('Completed SQLite schema migration to v1')
  }

  private ensureTurnstileSecretEncrypted() {
    const row = this.db.prepare("SELECT value FROM admin_settings WHERE key = 'turnstile_secret_key'").get() as { value?: string } | undefined
    if (row?.value && row.value.trim() && !isEncryptedSecret(row.value)) {
      const encrypted = encryptSecret(this.secretKey, row.value.trim())
      this.db.prepare("UPDATE admin_settings SET value = ? WHERE key = 'turnstile_secret_key'").run(encrypted)
    }
  }

  private prepare(sql: string): PreparedStatement {
    let statement = this.stmtCache.get(sql)
    if (!statement) {
      if (this.stmtCache.size >= 500) this.stmtCache.clear()
      statement = this.db.prepare(sql)
      this.stmtCache.set(sql, statement)
    }
    return statement
  }

  query<T extends DbRow = DbRow>(sql: string, params: any[] = []): T[] {
    return this.prepare(sql).all(...params) as T[]
  }

  get<T extends DbRow = DbRow>(sql: string, params: any[] = []): T | undefined {
    return this.prepare(sql).get(...params) as T | undefined
  }

  run(sql: string, params: any[] = []): any {
    return this.prepare(sql).run(...params)
  }

  onModuleDestroy() {
    this.stmtCache.clear()
    this.db.close()
  }
}

export function nowSeconds(): number { return Math.floor(Date.now() / 1000) }
