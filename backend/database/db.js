import Database from 'better-sqlite3';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATABASE_URL, DEFAULT_MODEL, DEFAULT_OLLAMA_URL } from '../config/constants.js';

const { Pool } = pg;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DATA_DIR = path.resolve(__dirname, '../data');
export const SQLITE_DB_PATH = process.env.SQLITE_DB_PATH
  ? path.resolve(process.env.SQLITE_DB_PATH)
  : path.join(DATA_DIR, 'codemate.db');

const usePostgres = Boolean(DATABASE_URL && DATABASE_URL.trim());

if (process.env.NODE_ENV === 'production' && !usePostgres) {
  throw new Error(
    '[Gnanesh AI] FATAL: NODE_ENV=production requires DATABASE_URL (PostgreSQL). Refusing to fall back to ephemeral SQLite.'
  );
}

export function isCentralPostgresConfigured() {
  return usePostgres || process.env.ALLOW_TEST_SQLITE === '1';
}

/**
 * Convert `?` placeholders to PostgreSQL `$1, $2, ...` outside single-quoted literals.
 */
export function toPgSql(sql) {
  let index = 0;
  let inSingleQuote = false;
  let inLineComment = false;
  let inBlockComment = false;
  let out = '';

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      out += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      out += ch;
      if (ch === '*' && next === '/') {
        out += next;
        i += 1;
        inBlockComment = false;
      }
      continue;
    }
    if (!inSingleQuote && ch === '-' && next === '-') {
      inLineComment = true;
      out += ch + next;
      i += 1;
      continue;
    }
    if (!inSingleQuote && ch === '/' && next === '*') {
      inBlockComment = true;
      out += ch + next;
      i += 1;
      continue;
    }
    if (ch === "'") {
      if (inSingleQuote && next === "'") {
        // Escaped single quote literal ('') in standard SQL
        out += "''";
        i += 1;
      } else {
        inSingleQuote = !inSingleQuote;
        out += ch;
      }
      continue;
    }
    if (ch === '?' && !inSingleQuote) {
      index += 1;
      out += `$${index}`;
    } else {
      out += ch;
    }
  }
  return out;
}

let sqliteInstance = null;
let pgPool = null;

export function getDatabaseTargetCategory(connectionString = DATABASE_URL) {
  const raw = String(connectionString || '').trim();
  if (!raw) return 'sqlite';
  try {
    const parsed = new URL(raw);
    const host = String(parsed.hostname || '').toLowerCase();
    if (host.endsWith('.neon.tech')) {
      return host.includes('-pooler.') ? 'neon-pooled' : 'neon-direct';
    }
    if (host.endsWith('.render.com')) return 'render';
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return 'local';
    return 'postgresql';
  } catch {
    return 'postgresql';
  }
}

export function resolvePgSslConfig(connectionString = DATABASE_URL, env = process.env) {
  if (env.PGSSLMODE === 'disable') return false;
  const rootCertPath = env.PGSSLROOTCERT;
  if (rootCertPath && fs.existsSync(rootCertPath)) {
    return {
      rejectUnauthorized: true,
      ca: fs.readFileSync(rootCertPath, 'utf8'),
    };
  }
  if (env.PGSSL_REJECT_UNAUTHORIZED === 'true') {
    return { rejectUnauthorized: true };
  }
  if (env.PGSSL_REJECT_UNAUTHORIZED === 'false') {
    return { rejectUnauthorized: false };
  }
  const target = getDatabaseTargetCategory(connectionString);
  if (target === 'neon-direct' || target === 'neon-pooled') {
    return { rejectUnauthorized: true };
  }
  return {
    rejectUnauthorized: true,
  };
}

function ensureSqliteInstance() {
  if (usePostgres) return null;
  if (sqliteInstance) return sqliteInstance;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  sqliteInstance = new Database(SQLITE_DB_PATH, { timeout: 10000 });
  sqliteInstance.pragma('busy_timeout = 10000');
  try {
    sqliteInstance.pragma('journal_mode = WAL');
  } catch (err) {
    if (err?.code !== 'SQLITE_BUSY') throw err;
  }
  sqliteInstance.pragma('foreign_keys = ON');
  return sqliteInstance;
}

function ensurePgPool() {
  if (!usePostgres) return null;
  if (!pgPool) {
    pgPool = new Pool({
      connectionString: DATABASE_URL,
      ssl: resolvePgSslConfig(),
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
      statement_timeout: 30000,
    });
    pgPool.on('error', (err) => {
      console.error('[PG Pool Error] Idle client error:', err?.message || err);
    });
  }
  return pgPool;
}

if (usePostgres) {
  ensurePgPool();
}

function makeExecutor(client) {
  if (usePostgres) {
    const getClient = () => client || ensurePgPool();
    return {
      async query(sql, params = []) {
        const res = await getClient().query(toPgSql(sql), params);
        return res.rows;
      },
      async queryOne(sql, params = []) {
        const res = await getClient().query(toPgSql(sql), params);
        return res.rows[0] || null;
      },
      async execute(sql, params = []) {
        const res = await getClient().query(toPgSql(sql), params);
        return { changes: res.rowCount ?? 0 };
      },
    };
  }

  return {
    async query(sql, params = []) {
      return (client || ensureSqliteInstance()).prepare(sql).all(...params);
    },
    async queryOne(sql, params = []) {
      return (client || ensureSqliteInstance()).prepare(sql).get(...params) || null;
    },
    async execute(sql, params = []) {
      const info = (client || ensureSqliteInstance()).prepare(sql).run(...params);
      return { changes: info.changes ?? 0 };
    },
  };
}

const rootExecutor = makeExecutor(null);

export const db = {
  isPostgres: usePostgres,
  get sqlite() {
    return ensureSqliteInstance();
  },
  get pgPool() {
    return ensurePgPool();
  },
  query: rootExecutor.query,
  queryOne: rootExecutor.queryOne,
  execute: rootExecutor.execute,

  async transaction(fn) {
    if (usePostgres) {
      const client = await ensurePgPool().connect();
      try {
        await client.query('BEGIN');
        const tx = makeExecutor(client);
        const result = await fn(tx);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    }

    return withSqliteTransactionMutex(async () => {
      const sqlite = ensureSqliteInstance();
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const tx = makeExecutor(sqlite);
        const result = await fn(tx);
        sqlite.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          sqlite.exec('ROLLBACK');
        } catch {
          // ignore rollback error
        }
        throw err;
      }
    });
  },
};

let sqliteTxQueue = Promise.resolve();

function withSqliteTransactionMutex(fn) {
  const next = sqliteTxQueue.then(fn, fn);
  sqliteTxQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

export const DEFAULT_SETTINGS = {
  ollamaUrl: DEFAULT_OLLAMA_URL,
  defaultModel: DEFAULT_MODEL,
  responseLanguage: 'auto',
  temperature: '0.2',
  streamResponses: 'true',
  imageProvider: 'auto',
  localSdUrl: 'http://127.0.0.1:7860',
};

let initialized = false;
let initPromise = null;
const PG_INIT_ADVISORY_LOCK_KEY = 98421077;

export async function closeDatabase() {
  const poolToClose = pgPool;
  const sqliteToClose = sqliteInstance;
  pgPool = null;
  sqliteInstance = null;
  initialized = false;
  initPromise = null;
  if (poolToClose) {
    await poolToClose.end().catch(() => {});
  }
  if (sqliteToClose) {
    try {
      sqliteToClose.close();
    } catch {
      // ignore close error
    }
  }
}

export async function initDatabase() {
  if (initialized) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    let lockClient = null;
    try {
      if (usePostgres) {
        const dbTarget = getDatabaseTargetCategory();
        if (dbTarget === 'neon-pooled') {
          console.warn(
            '[Database] WARNING: Neon pooled endpoint detected (-pooler). Use Neon direct connection URL for session-level pg_advisory_lock compatibility.'
          );
        }
        lockClient = await ensurePgPool().connect();
        await lockClient.query('SELECT pg_advisory_lock($1)', [PG_INIT_ADVISORY_LOCK_KEY]);
      }
      await runInitDatabaseSteps();
      initialized = true;
    } finally {
      if (lockClient) {
        try {
          await lockClient.query('SELECT pg_advisory_unlock($1)', [PG_INIT_ADVISORY_LOCK_KEY]);
        } catch {
          // ignore unlock error
        }
        lockClient.release();
      }
      initPromise = null;
    }
  })();

  return initPromise;
}

async function runInitDatabaseSteps() {

  const statements = [
    `CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      title TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'chat',
      language_hint TEXT NOT NULL DEFAULT 'auto',
      model TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
      content TEXT NOT NULL,
      attachments_json TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_messages_conversation
      ON messages(conversation_id, created_at)`,
    `CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      active_file TEXT,
      files_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS user_settings (
      user_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, key)
    )`,
    `CREATE TABLE IF NOT EXISTS generated_images (
      filename TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      filename TEXT NOT NULL,
      file_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      extracted_text TEXT NOT NULL,
      metadata_json TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_documents_user
      ON documents(user_id, created_at)`,
    `CREATE TABLE IF NOT EXISTS generated_documents (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      format TEXT NOT NULL,
      template TEXT NOT NULL DEFAULT 'professional',
      content_json TEXT NOT NULL,
      filename TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_generated_documents_user
      ON generated_documents(user_id, created_at)`,
    `CREATE TABLE IF NOT EXISTS guest_sessions (
      id TEXT PRIMARY KEY,
      daily_count INTEGER NOT NULL DEFAULT 0,
      quota_date TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS product_price_history (
      id TEXT PRIMARY KEY,
      product_key TEXT NOT NULL,
      product_title TEXT NOT NULL,
      retailer TEXT NOT NULL,
      url TEXT NOT NULL,
      price REAL NOT NULL,
      original_price REAL,
      currency TEXT NOT NULL DEFAULT 'USD',
      availability TEXT,
      checked_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_price_history_key
      ON product_price_history(product_key, checked_at)`,
    `CREATE TABLE IF NOT EXISTS tracked_products (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      product_key TEXT NOT NULL,
      product_title TEXT NOT NULL,
      query TEXT NOT NULL,
      target_price REAL,
      currency TEXT NOT NULL DEFAULT 'INR',
      last_lowest_price REAL,
      last_checked_at TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_tracked_products_user
      ON tracked_products(user_id, created_at)`,
    `CREATE TABLE IF NOT EXISTS reminders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      raw_input TEXT,
      due_at TEXT NOT NULL,
      timezone TEXT NOT NULL DEFAULT 'UTC',
      recurrence TEXT NOT NULL DEFAULT 'once',
      status TEXT NOT NULL DEFAULT 'pending',
      last_notified_at TEXT,
      completed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_reminders_user_due
      ON reminders(user_id, status, due_at)`,
  ];

  // Replace SQLite datetime('now') default with CURRENT_TIMESTAMP when creating tables in PostgreSQL
  for (const rawSql of statements) {
    const sql = usePostgres ? rawSql.replace(/datetime\('now'\)/g, 'CURRENT_TIMESTAMP') : rawSql;
    await db.execute(sql);
  }

  // Safe non-destructive migration for existing SQLite databases missing user_id
  const mig001 = await db.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['001_user_ownership']
  );

  if (!mig001) {
    if (!usePostgres) {
      const convCols = await db.query('PRAGMA table_info(conversations)');
      if (!convCols.some((c) => c.name === 'user_id')) {
        await db.execute('ALTER TABLE conversations ADD COLUMN user_id TEXT');
      }
      const projCols = await db.query('PRAGMA table_info(projects)');
      if (!projCols.some((c) => c.name === 'user_id')) {
        await db.execute('ALTER TABLE projects ADD COLUMN user_id TEXT');
      }
    } else {
      await db.execute('ALTER TABLE conversations ADD COLUMN IF NOT EXISTS user_id TEXT');
      await db.execute('ALTER TABLE projects ADD COLUMN IF NOT EXISTS user_id TEXT');
    }

    await db.execute(
      'CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations(user_id, updated_at)'
    );
    await db.execute(
      'CREATE INDEX IF NOT EXISTS idx_projects_user ON projects(user_id, updated_at)'
    );
    await db.execute(
      `INSERT INTO schema_migrations (version, applied_at)
       VALUES (?, ?)
       ON CONFLICT (version) DO NOTHING`,
      ['001_user_ownership', new Date().toISOString()]
    );
  }

  // Migration 002: Guest sessions & Google OAuth columns
  const mig002 = await db.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['002_guest_and_oauth']
  );

  if (!mig002) {
    if (!usePostgres) {
      const convCols = await db.query('PRAGMA table_info(conversations)');
      if (!convCols.some((c) => c.name === 'guest_id')) {
        await db.execute('ALTER TABLE conversations ADD COLUMN guest_id TEXT');
      }
      const userCols = await db.query('PRAGMA table_info(users)');
      if (!userCols.some((c) => c.name === 'auth_provider')) {
        await db.execute("ALTER TABLE users ADD COLUMN auth_provider TEXT NOT NULL DEFAULT 'local'");
      }
      if (!userCols.some((c) => c.name === 'google_sub')) {
        await db.execute('ALTER TABLE users ADD COLUMN google_sub TEXT');
      }
    } else {
      await db.execute('ALTER TABLE conversations ADD COLUMN IF NOT EXISTS guest_id TEXT');
      await db.execute(
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_provider TEXT NOT NULL DEFAULT 'local'"
      );
      await db.execute('ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub TEXT');
    }

    await db.execute(
      'CREATE INDEX IF NOT EXISTS idx_conversations_guest ON conversations(guest_id, updated_at)'
    );
    await db.execute(
      `INSERT INTO schema_migrations (version, applied_at)
       VALUES (?, ?)
       ON CONFLICT (version) DO NOTHING`,
      ['002_guest_and_oauth', new Date().toISOString()]
    );
  }

  await runMigration003SingleGuestConversation(db);
  await runMigration004ReminderChannelsAndPush(db);
  await runMigration005ResumeShortlister(db);
  await runMigration006GoogleSheetsShortlister(db);
  await runMigration007GoogleSheetsHardening(db);
  await runMigration008ServiceAccountSheets(db);
  await runMigration009PublicApplicationForms(db);
  await runMigration010ThreeLevelRolesAndStatus(db);
  await runMigration011CandidatePortfolioUrl(db);
  await runMigration012AccountLifecycleAndAuditLogs(db);
  await runMigration013ProtectPrimaryMainAdmin(db);
  await runMigration014ReconcileStatusAndIndexes(db);
  await runMigration015RevokedJwtTokens(db);
  await runMigration016FileBlobs(db);
  await runMigration017NotesFileManager(db);
  await runMigration018SecurityAuditor(db);
  await runMigration020PhoenixImageQuota(db);
  await runMigration021DesignAuditorHistory(db);

  const now = new Date().toISOString();
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    await db.execute(
      `INSERT INTO settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (key) DO NOTHING`,
      [key, value, now]
    );
  }
}

export async function runMigration003SingleGuestConversation(executor = db) {
  const mig003 = await executor.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['003_single_guest_conversation']
  );
  if (mig003) {
    return { applied: false, alreadyApplied: true };
  }

  const duplicates = await executor.query(
    `SELECT guest_id, COUNT(*) AS conversation_count
     FROM conversations
     WHERE guest_id IS NOT NULL AND user_id IS NULL
     GROUP BY guest_id
     HAVING COUNT(*) > 1`
  );

  if (Array.isArray(duplicates) && duplicates.length > 0) {
    const summary = duplicates
      .slice(0, 10)
      .map((d) => `${d.guest_id} (count=${Number(d.conversation_count)})`)
      .join(', ');
    const extra = duplicates.length > 10 ? ` (+${duplicates.length - 10} more)` : '';
    const err = new Error(
      `[Migration 003] Cannot create unique guest conversation index because duplicate guest conversations exist: ${summary}${extra}. Resolve duplicate guest rows manually before re-running migration 003.`
    );
    err.code = 'MIGRATION_003_DUPLICATE_GUEST_CONVERSATIONS';
    err.duplicates = duplicates;
    throw err;
  }

  await executor.execute(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_single_guest
     ON conversations(guest_id)
     WHERE guest_id IS NOT NULL AND user_id IS NULL`
  );
  await executor.execute(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES (?, ?)
     ON CONFLICT (version) DO NOTHING`,
    ['003_single_guest_conversation', new Date().toISOString()]
  );

  return { applied: true, alreadyApplied: false };
}

export async function runMigration004ReminderChannelsAndPush(executor = db) {
  const mig004 = await executor.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['004_reminder_channels_and_push']
  );
  if (mig004) {
    return { applied: false, alreadyApplied: true };
  }

  if (!executor.isPostgres) {
    const addColSafe = async (colName, colDef) => {
      const remCols = await executor.query('PRAGMA table_info(reminders)');
      if ((remCols || []).some((c) => c.name === colName)) return;
      try {
        await executor.execute(`ALTER TABLE reminders ADD COLUMN ${colName} ${colDef}`);
      } catch (err) {
        if (!String(err?.message || '').toLowerCase().includes('duplicate column')) {
          throw err;
        }
      }
    };
    await addColSafe('notify_email', 'TEXT');
    await addColSafe('notify_phone', 'TEXT');
    await addColSafe('channels_json', 'TEXT');
    await addColSafe('delivery_status_json', 'TEXT');
    await addColSafe('retry_count', 'INTEGER NOT NULL DEFAULT 0');
  } else {
    await executor.execute('ALTER TABLE reminders ADD COLUMN IF NOT EXISTS notify_email TEXT');
    await executor.execute('ALTER TABLE reminders ADD COLUMN IF NOT EXISTS notify_phone TEXT');
    await executor.execute('ALTER TABLE reminders ADD COLUMN IF NOT EXISTS channels_json TEXT');
    await executor.execute('ALTER TABLE reminders ADD COLUMN IF NOT EXISTS delivery_status_json TEXT');
    await executor.execute(
      'ALTER TABLE reminders ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0'
    );
  }

  await executor.execute(
    `CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
  );
  await executor.execute(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_push_sub_user_endpoint
     ON push_subscriptions(user_id, endpoint)`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_push_sub_user
     ON push_subscriptions(user_id)`
  );

  await executor.execute(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES (?, ?)
     ON CONFLICT (version) DO NOTHING`,
    ['004_reminder_channels_and_push', new Date().toISOString()]
  );

  return { applied: true, alreadyApplied: false };
}

export async function runMigration005ResumeShortlister(executor = db) {
  const mig005 = await executor.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['005_resume_shortlister']
  );
  if (mig005) {
    return { applied: false, alreadyApplied: true };
  }

  await executor.execute(
    `CREATE TABLE IF NOT EXISTS shortlist_jobs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      required_skills_json TEXT,
      experience_requirement TEXT,
      shortlist_threshold INTEGER NOT NULL DEFAULT 75,
      sheet_webhook_url TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_shortlist_jobs_user
     ON shortlist_jobs(user_id)`
  );

  await executor.execute(
    `CREATE TABLE IF NOT EXISTS shortlist_candidates (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      full_name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      experience_label TEXT,
      resume_filename TEXT,
      resume_storage_path TEXT,
      resume_sha256 TEXT,
      resume_size_bytes INTEGER NOT NULL DEFAULT 0,
      extracted_text TEXT,
      match_score REAL,
      score_breakdown_json TEXT,
      matched_skills_json TEXT,
      partial_skills_json TEXT,
      missing_skills_json TEXT,
      key_strengths_json TEXT,
      missing_evidence_json TEXT,
      education_summary TEXT,
      ai_summary TEXT,
      analysis_model TEXT,
      status TEXT NOT NULL DEFAULT 'in_review',
      analysis_error TEXT,
      recruiter_notes TEXT,
      verified_outcome TEXT,
      sheet_sync_status TEXT NOT NULL DEFAULT 'local',
      analyzed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_shortlist_cand_user_job
     ON shortlist_candidates(user_id, job_id)`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_shortlist_cand_sha
     ON shortlist_candidates(user_id, job_id, resume_sha256)`
  );

  await executor.execute(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES (?, ?)
     ON CONFLICT (version) DO NOTHING`,
    ['005_resume_shortlister', new Date().toISOString()]
  );

  return { applied: true, alreadyApplied: false };
}

export async function runMigration006GoogleSheetsShortlister(executor = db) {
  const mig006 = await executor.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['006_google_sheets_shortlister']
  );
  if (mig006) {
    return { applied: false, alreadyApplied: true };
  }

  await executor.execute(
    `CREATE TABLE IF NOT EXISTS shortlist_google_connections (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      job_id TEXT,
      google_email TEXT,
      encrypted_refresh_token TEXT,
      spreadsheet_id TEXT,
      spreadsheet_name TEXT,
      worksheet_name TEXT,
      column_mapping_json TEXT,
      webhook_secret_enc TEXT,
      webhook_secret_hash TEXT,
      auto_sync_enabled INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'connected',
      last_synced_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_shortlist_gconn_user
     ON shortlist_google_connections(user_id)`
  );

  await executor.execute(
    `CREATE TABLE IF NOT EXISTS shortlist_sync_runs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      trigger_type TEXT NOT NULL,
      status TEXT NOT NULL,
      total_rows INTEGER NOT NULL DEFAULT 0,
      imported_count INTEGER NOT NULL DEFAULT 0,
      skipped_duplicate_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    )`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_shortlist_sync_conn
     ON shortlist_sync_runs(user_id, connection_id)`
  );

  if (!executor.isPostgres) {
    const addColSafe = async (colName, colDef) => {
      const cols = await executor.query('PRAGMA table_info(shortlist_candidates)');
      if ((cols || []).some((c) => c.name === colName)) return;
      try {
        await executor.execute(`ALTER TABLE shortlist_candidates ADD COLUMN ${colName} ${colDef}`);
      } catch (err) {
        if (!String(err?.message || '').toLowerCase().includes('duplicate column')) {
          throw err;
        }
      }
    };
    await addColSafe('source', "TEXT NOT NULL DEFAULT 'manual_pdf'");
    await addColSafe('source_connection_id', 'TEXT');
    await addColSafe('source_row_key', 'TEXT');
    await addColSafe('applied_at', 'TEXT');
    await addColSafe('drive_file_id', 'TEXT');
  } else {
    await executor.execute(
      "ALTER TABLE shortlist_candidates ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual_pdf'"
    );
    await executor.execute(
      'ALTER TABLE shortlist_candidates ADD COLUMN IF NOT EXISTS source_connection_id TEXT'
    );
    await executor.execute(
      'ALTER TABLE shortlist_candidates ADD COLUMN IF NOT EXISTS source_row_key TEXT'
    );
    await executor.execute(
      'ALTER TABLE shortlist_candidates ADD COLUMN IF NOT EXISTS applied_at TEXT'
    );
    await executor.execute(
      'ALTER TABLE shortlist_candidates ADD COLUMN IF NOT EXISTS drive_file_id TEXT'
    );
  }

  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_shortlist_cand_source_row
     ON shortlist_candidates(user_id, source_connection_id, source_row_key)`
  );

  await executor.execute(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES (?, ?)
     ON CONFLICT (version) DO NOTHING`,
    ['006_google_sheets_shortlister', new Date().toISOString()]
  );

  return { applied: true, alreadyApplied: false };
}

export async function runMigration007GoogleSheetsHardening(executor = db) {
  const mig007 = await executor.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['007_google_sheets_hardening']
  );
  if (mig007) {
    return { applied: false, alreadyApplied: true };
  }

  // Safely de-duplicate any pre-existing source_row_key collisions without deleting candidate records
  const dupGroups = await executor.query(
    `SELECT user_id, source_connection_id, source_row_key
     FROM shortlist_candidates
     WHERE source_connection_id IS NOT NULL AND source_row_key IS NOT NULL
     GROUP BY user_id, source_connection_id, source_row_key
     HAVING COUNT(*) > 1`
  );
  for (const grp of dupGroups || []) {
    const rows = await executor.query(
      `SELECT id, status, created_at
       FROM shortlist_candidates
       WHERE user_id = ? AND source_connection_id = ? AND source_row_key = ?
       ORDER BY CASE WHEN status = 'failed' THEN 1 ELSE 0 END ASC, created_at ASC, id ASC`,
      [grp.user_id, grp.source_connection_id, grp.source_row_key]
    );
    const toClear = (rows || []).slice(1);
    for (const r of toClear) {
      await executor.execute(
        'UPDATE shortlist_candidates SET source_row_key = NULL WHERE id = ?',
        [r.id]
      );
    }
  }

  await executor.execute(
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_shortlist_cand_source_row
     ON shortlist_candidates(user_id, source_connection_id, source_row_key)
     WHERE source_connection_id IS NOT NULL AND source_row_key IS NOT NULL`
  );

  await executor.execute(
    `CREATE TABLE IF NOT EXISTS shortlist_webhook_replays (
      replay_key TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL,
      signature_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'processing',
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_shortlist_webhook_replays_exp
     ON shortlist_webhook_replays(expires_at)`
  );

  await executor.execute(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES (?, ?)
     ON CONFLICT (version) DO NOTHING`,
    ['007_google_sheets_hardening', new Date().toISOString()]
  );

  return { applied: true, alreadyApplied: false };
}

export async function runMigration008ServiceAccountSheets(executor = db) {
  const mig008 = await executor.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['008_google_sheets_service_account']
  );
  if (mig008) {
    return { applied: false, alreadyApplied: true };
  }

  if (!executor.isPostgres) {
    const cols = await executor.query('PRAGMA table_info(shortlist_google_connections)');
    if (!(cols || []).some((c) => c.name === 'auth_mode')) {
      try {
        await executor.execute(
          "ALTER TABLE shortlist_google_connections ADD COLUMN auth_mode TEXT NOT NULL DEFAULT 'oauth'"
        );
      } catch (err) {
        if (!String(err?.message || '').toLowerCase().includes('duplicate column')) {
          throw err;
        }
      }
    }
  } else {
    await executor.execute(
      "ALTER TABLE shortlist_google_connections ADD COLUMN IF NOT EXISTS auth_mode TEXT NOT NULL DEFAULT 'oauth'"
    );
  }

  // Safely de-duplicate any pre-existing duplicate spreadsheet_id rows while preserving latest ownership
  const dupSheets = await executor.query(
    `SELECT spreadsheet_id
     FROM shortlist_google_connections
     WHERE spreadsheet_id IS NOT NULL AND spreadsheet_id != ''
     GROUP BY spreadsheet_id
     HAVING COUNT(*) > 1`
  );
  for (const grp of dupSheets || []) {
    const rows = await executor.query(
      `SELECT id, status, updated_at
       FROM shortlist_google_connections
       WHERE spreadsheet_id = ?
       ORDER BY CASE WHEN status = 'disconnected' THEN 1 ELSE 0 END ASC, updated_at DESC, id ASC`,
      [grp.spreadsheet_id]
    );
    for (const extra of (rows || []).slice(1)) {
      await executor.execute(
        'UPDATE shortlist_google_connections SET spreadsheet_id = NULL WHERE id = ?',
        [extra.id]
      );
    }
  }

  await executor.execute(
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_shortlist_gconn_spreadsheet
     ON shortlist_google_connections(spreadsheet_id)
     WHERE spreadsheet_id IS NOT NULL AND spreadsheet_id != ''`
  );

  await executor.execute(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES (?, ?)
     ON CONFLICT (version) DO NOTHING`,
    ['008_google_sheets_service_account', new Date().toISOString()]
  );

  return { applied: true, alreadyApplied: false };
}

export async function runMigration009PublicApplicationForms(executor = db) {
  const mig009 = await executor.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['009_public_application_forms']
  );
  if (mig009) {
    return { applied: false, alreadyApplied: true };
  }

  const addColSafe = async (table, colName, colDef) => {
    if (!executor.isPostgres) {
      const cols = await executor.query(`PRAGMA table_info(${table})`);
      if ((cols || []).some((c) => c.name === colName)) return;
      try {
        await executor.execute(`ALTER TABLE ${table} ADD COLUMN ${colName} ${colDef}`);
      } catch (err) {
        if (!String(err?.message || '').toLowerCase().includes('duplicate column')) {
          throw err;
        }
      }
    } else {
      await executor.execute(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${colName} ${colDef}`);
    }
  };

  await addColSafe('shortlist_jobs', 'public_apply_slug', 'TEXT');
  await addColSafe('shortlist_jobs', 'public_apply_enabled', 'INTEGER NOT NULL DEFAULT 0');
  await addColSafe('shortlist_jobs', 'public_apply_updated_at', 'TEXT');
  await addColSafe('shortlist_jobs', 'public_position_options_json', 'TEXT');

  await addColSafe('shortlist_candidates', 'submitted_skills_json', 'TEXT');
  await addColSafe('shortlist_candidates', 'applied_position', 'TEXT');

  await executor.execute(
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_shortlist_jobs_apply_slug
     ON shortlist_jobs(public_apply_slug)
     WHERE public_apply_slug IS NOT NULL AND public_apply_slug != ''`
  );

  await executor.execute(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES (?, ?)
     ON CONFLICT (version) DO NOTHING`,
    ['009_public_application_forms', new Date().toISOString()]
  );

  return { applied: true, alreadyApplied: false };
}

export async function runMigration010ThreeLevelRolesAndStatus(executor = db) {
  const mig010 = await executor.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['010_three_level_roles_and_status']
  );
  if (mig010) {
    return { applied: false, alreadyApplied: true };
  }

  if (!executor.isPostgres) {
    const cols = await executor.query('PRAGMA table_info(users)');
    if (!(cols || []).some((c) => c.name === 'is_active')) {
      try {
        await executor.execute('ALTER TABLE users ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1');
      } catch (err) {
        if (!String(err?.message || '').toLowerCase().includes('duplicate column')) {
          throw err;
        }
      }
    }
  } else {
    await executor.execute(
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active INTEGER NOT NULL DEFAULT 1'
    );
  }

  // Promote existing designated owner account to main_admin without disturbing other accounts
  await executor.execute(
    `UPDATE users SET role = 'main_admin', is_active = 1 WHERE LOWER(email) = 'thalagnanesh101@gmail.com'`
  );

  await executor.execute(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES (?, ?)
     ON CONFLICT (version) DO NOTHING`,
    ['010_three_level_roles_and_status', new Date().toISOString()]
  );

  return { applied: true, alreadyApplied: false };
}

export async function runMigration011CandidatePortfolioUrl(executor = db) {
  const mig011 = await executor.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['011_candidate_portfolio_url']
  );
  if (mig011) {
    return { applied: false, alreadyApplied: true };
  }

  if (!executor.isPostgres) {
    const cols = await executor.query('PRAGMA table_info(shortlist_candidates)');
    if (!(cols || []).some((c) => c.name === 'portfolio_url')) {
      try {
        await executor.execute('ALTER TABLE shortlist_candidates ADD COLUMN portfolio_url TEXT');
      } catch (err) {
        if (!String(err?.message || '').toLowerCase().includes('duplicate column')) {
          throw err;
        }
      }
    }
  } else {
    await executor.execute(
      'ALTER TABLE shortlist_candidates ADD COLUMN IF NOT EXISTS portfolio_url TEXT'
    );
  }

  await executor.execute(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES (?, ?)
     ON CONFLICT (version) DO NOTHING`,
    ['011_candidate_portfolio_url', new Date().toISOString()]
  );

  return { applied: true, alreadyApplied: false };
}

export async function runMigration012AccountLifecycleAndAuditLogs(executor = db) {
  const mig012 = await executor.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['012_account_lifecycle_and_audit_logs']
  );
  if (mig012) {
    return { applied: false, alreadyApplied: true };
  }

  const addColSafe = async (table, colName, colDef) => {
    if (!executor.isPostgres) {
      const cols = await executor.query(`PRAGMA table_info(${table})`);
      if ((cols || []).some((c) => c.name === colName)) return;
      try {
        await executor.execute(`ALTER TABLE ${table} ADD COLUMN ${colName} ${colDef}`);
      } catch (err) {
        if (!String(err?.message || '').toLowerCase().includes('duplicate column')) {
          throw err;
        }
      }
    } else {
      await executor.execute(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${colName} ${colDef}`);
    }
  };

  // Account lifecycle & security columns on existing users table (no duplicate account table)
  await addColSafe('users', 'account_status', "TEXT NOT NULL DEFAULT 'active'");
  await addColSafe('users', 'approval_status', "TEXT NOT NULL DEFAULT 'approved'");
  await addColSafe('users', 'approved_by', 'TEXT');
  await addColSafe('users', 'approved_at', 'TEXT');
  await addColSafe('users', 'rejected_by', 'TEXT');
  await addColSafe('users', 'rejected_at', 'TEXT');
  await addColSafe('users', 'status_reason', 'TEXT');
  await addColSafe('users', 'suspended_at', 'TEXT');
  await addColSafe('users', 'suspended_until', 'TEXT');
  await addColSafe('users', 'banned_at', 'TEXT');
  await addColSafe('users', 'banned_by', 'TEXT');
  await addColSafe('users', 'deleted_at', 'TEXT');
  await addColSafe('users', 'deleted_by', 'TEXT');
  await addColSafe('users', 'last_login_at', 'TEXT');
  await addColSafe('users', 'last_activity_at', 'TEXT');
  await addColSafe('users', 'session_version', 'INTEGER NOT NULL DEFAULT 1');

  // Shared audit logs table for account lifecycle, role changes, auth security, and candidate deletion
  await executor.execute(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT,
      actor_email TEXT,
      actor_role TEXT,
      target_type TEXT NOT NULL,
      target_id TEXT,
      target_label TEXT,
      action TEXT NOT NULL,
      reason TEXT,
      metadata_json TEXT DEFAULT '{}',
      created_at TEXT NOT NULL
    )
  `);
  await executor.execute(
    'CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at DESC)'
  );
  await executor.execute(
    'CREATE INDEX IF NOT EXISTS idx_audit_logs_target ON audit_logs(target_type, target_id)'
  );

  // Safe backfill for existing accounts: never lock out active users or primary Main Admin
  const now = new Date().toISOString();
  await executor.execute(
    `UPDATE users
     SET account_status = CASE WHEN COALESCE(is_active, 1) = 0 THEN 'suspended' ELSE 'active' END,
         approval_status = CASE WHEN COALESCE(is_active, 1) = 0 THEN 'pending' ELSE 'approved' END,
         approved_at = COALESCE(approved_at, CASE WHEN COALESCE(is_active, 1) != 0 THEN ? ELSE NULL END)
     WHERE account_status IS NULL OR account_status = ''`,
    [now]
  );

  // Guarantee initial bootstrap owner remains active & approved main_admin
  await executor.execute(
    `UPDATE users
     SET role = 'main_admin', is_active = 1, account_status = 'active', approval_status = 'approved',
         approved_at = COALESCE(approved_at, ?)
     WHERE LOWER(email) = 'thalagnanesh101@gmail.com'`,
    [now]
  );

  await executor.execute(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES (?, ?)
     ON CONFLICT (version) DO NOTHING`,
    ['012_account_lifecycle_and_audit_logs', now]
  );

  return { applied: true, alreadyApplied: false };
}

/**
 * Migration 013: Database-level protection for the permanent primary Main Admin
 * account (thalagnanesh101@gmail.com). Prevents even direct SQL updates/deletes
 * from demoting, suspending, banning, deactivating, renaming email, revoking sessions
 * improperly, or deleting the owner account.
 */
export async function runMigration013ProtectPrimaryMainAdmin(executor = db) {
  const mig013 = await executor.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['013_protect_primary_main_admin']
  );
  if (mig013) {
    return { applied: false, alreadyApplied: true };
  }

  const now = new Date().toISOString();
  // Ensure owner account is guaranteed valid before installing protection triggers
  await executor.execute(
    `UPDATE users
     SET role = 'main_admin',
         is_active = 1,
         account_status = 'active',
         approval_status = 'approved',
         suspended_at = NULL,
         suspended_until = NULL,
         banned_at = NULL,
         banned_by = NULL,
         deleted_at = NULL,
         deleted_by = NULL,
         approved_at = COALESCE(approved_at, ?)
     WHERE LOWER(email) = 'thalagnanesh101@gmail.com'`,
    [now]
  );

  if (executor.isPostgres) {
    await executor.execute(`
      CREATE OR REPLACE FUNCTION fn_protect_primary_main_admin()
      RETURNS TRIGGER AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          IF LOWER(OLD.email) = 'thalagnanesh101@gmail.com' THEN
            RAISE EXCEPTION 'PROTECTED_MAIN_ADMIN: Cannot delete the primary Main Admin account.';
          END IF;
          RETURN OLD;
        END IF;

        IF TG_OP = 'UPDATE' AND LOWER(OLD.email) = 'thalagnanesh101@gmail.com' THEN
          IF LOWER(NEW.email) <> 'thalagnanesh101@gmail.com' THEN
            RAISE EXCEPTION 'PROTECTED_MAIN_ADMIN: Cannot change primary Main Admin email.';
          END IF;
          IF NEW.role <> 'main_admin' THEN
            RAISE EXCEPTION 'PROTECTED_MAIN_ADMIN: Cannot demote or change primary Main Admin role.';
          END IF;
          IF COALESCE(NEW.is_active, 1) <> 1 THEN
            RAISE EXCEPTION 'PROTECTED_MAIN_ADMIN: Cannot deactivate primary Main Admin account.';
          END IF;
          IF COALESCE(NEW.account_status, 'active') <> 'active' THEN
            RAISE EXCEPTION 'PROTECTED_MAIN_ADMIN: Cannot suspend, ban, reject, or delete primary Main Admin account.';
          END IF;
          IF COALESCE(NEW.approval_status, 'approved') <> 'approved' THEN
            RAISE EXCEPTION 'PROTECTED_MAIN_ADMIN: Primary Main Admin approval status must remain approved.';
          END IF;
          IF OLD.google_sub IS NOT NULL AND OLD.google_sub <> '' AND COALESCE(NEW.google_sub, '') <> OLD.google_sub THEN
            RAISE EXCEPTION 'PROTECTED_MAIN_ADMIN: Cannot replace primary Main Admin Google identity.';
          END IF;
          IF COALESCE(NEW.session_version, 1) <> COALESCE(OLD.session_version, 1) THEN
            RAISE EXCEPTION 'PROTECTED_MAIN_ADMIN: Cannot revoke primary Main Admin sessions via account management.';
          END IF;
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await executor.execute('DROP TRIGGER IF EXISTS trg_protect_primary_main_admin_update ON users');
    await executor.execute('DROP TRIGGER IF EXISTS trg_protect_primary_main_admin_delete ON users');
    await executor.execute(`
      CREATE TRIGGER trg_protect_primary_main_admin_update
      BEFORE UPDATE ON users
      FOR EACH ROW
      EXECUTE FUNCTION fn_protect_primary_main_admin()
    `);
    await executor.execute(`
      CREATE TRIGGER trg_protect_primary_main_admin_delete
      BEFORE DELETE ON users
      FOR EACH ROW
      EXECUTE FUNCTION fn_protect_primary_main_admin()
    `);
  } else {
    await executor.execute(`
      CREATE TRIGGER IF NOT EXISTS trg_protect_primary_main_admin_delete
      BEFORE DELETE ON users
      WHEN LOWER(OLD.email) = 'thalagnanesh101@gmail.com'
      BEGIN
        SELECT RAISE(ABORT, 'PROTECTED_MAIN_ADMIN: Cannot delete the primary Main Admin account.');
      END
    `);
    await executor.execute(`
      CREATE TRIGGER IF NOT EXISTS trg_protect_primary_main_admin_update
      BEFORE UPDATE ON users
      WHEN LOWER(OLD.email) = 'thalagnanesh101@gmail.com'
       AND (
         LOWER(NEW.email) != 'thalagnanesh101@gmail.com'
         OR NEW.role != 'main_admin'
         OR COALESCE(NEW.is_active, 1) != 1
         OR COALESCE(NEW.account_status, 'active') != 'active'
         OR COALESCE(NEW.approval_status, 'approved') != 'approved'
         OR (OLD.google_sub IS NOT NULL AND OLD.google_sub != '' AND COALESCE(NEW.google_sub, '') != OLD.google_sub)
         OR COALESCE(NEW.session_version, 1) != COALESCE(OLD.session_version, 1)
       )
      BEGIN
        SELECT RAISE(ABORT, 'PROTECTED_MAIN_ADMIN: Cannot modify role, email, status, identity, or session version of the primary Main Admin account.');
      END
    `);
  }

  await executor.execute(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES (?, ?)
     ON CONFLICT (version) DO NOTHING`,
    ['013_protect_primary_main_admin', now]
  );

  return { applied: true, alreadyApplied: false };
}

/**
 * Migration 014: Reconcile pre-Migration-012 accounts affected by NOT NULL DEFAULT 'active',
 * drop redundant overlapping indexes, and add missing scheduler/query indexes safely.
 */
export async function runMigration014ReconcileStatusAndIndexes(executor = db) {
  const existing = await executor.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['014_reconcile_status_and_indexes']
  );
  if (existing) {
    return { applied: false, alreadyApplied: true };
  }

  const now = new Date().toISOString();

  // Reconcile any deactivated legacy user whose default account_status stayed 'active' after Migration 012
  await executor.execute(
    `UPDATE users
     SET account_status = 'suspended',
         approval_status = 'pending'
     WHERE COALESCE(is_active, 1) = 0
       AND account_status = 'active'
       AND LOWER(email) != 'thalagnanesh101@gmail.com'`
  );

  // Backfill approved_at for existing active approved users missing it
  await executor.execute(
    `UPDATE users
     SET approved_at = COALESCE(approved_at, created_at, ?)
     WHERE account_status = 'active'
       AND approval_status = 'approved'
       AND approved_at IS NULL`,
    [now]
  );

  // Drop redundant indexes superseded by unique indexes with matching leading columns
  await executor.execute('DROP INDEX IF EXISTS idx_shortlist_cand_source_row');
  await executor.execute('DROP INDEX IF EXISTS idx_push_sub_user');

  // Add missing performance indexes
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_reminders_pending_due
     ON reminders(due_at)
     WHERE status = 'pending'`
  );
  await executor.execute(
    'CREATE INDEX IF NOT EXISTS idx_generated_images_user ON generated_images(user_id)'
  );
  await executor.execute(
    'CREATE INDEX IF NOT EXISTS idx_shortlist_cand_created ON shortlist_candidates(created_at DESC, id DESC)'
  );
  await executor.execute(
    'CREATE INDEX IF NOT EXISTS idx_shortlist_gconn_autosync ON shortlist_google_connections(auth_mode, status, auto_sync_enabled)'
  );

  // Add unique functional/partial indexes only when existing data has zero duplicates
  const skippedIndexes = [];
  const lowerEmailDupes = await executor.query(
    `SELECT LOWER(email) AS le, COUNT(*) AS cnt FROM users GROUP BY LOWER(email) HAVING COUNT(*) > 1`
  );
  if (!lowerEmailDupes || lowerEmailDupes.length === 0) {
    await executor.execute(
      'CREATE UNIQUE INDEX IF NOT EXISTS uq_users_lower_email ON users (LOWER(email))'
    );
  } else {
    skippedIndexes.push({ index: 'uq_users_lower_email', duplicateGroups: lowerEmailDupes.length });
    console.warn(`[Migration 014] Skipped uq_users_lower_email due to ${lowerEmailDupes.length} duplicate group(s).`);
  }

  const googleSubDupes = await executor.query(
    `SELECT google_sub, COUNT(*) AS cnt FROM users WHERE google_sub IS NOT NULL AND google_sub != '' GROUP BY google_sub HAVING COUNT(*) > 1`
  );
  if (!googleSubDupes || googleSubDupes.length === 0) {
    await executor.execute(
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_users_google_sub
       ON users(google_sub)
       WHERE google_sub IS NOT NULL AND google_sub != ''`
    );
  } else {
    skippedIndexes.push({ index: 'uq_users_google_sub', duplicateGroups: googleSubDupes.length });
    console.warn(`[Migration 014] Skipped uq_users_google_sub due to ${googleSubDupes.length} duplicate group(s).`);
  }

  const trackedDupes = await executor.query(
    `SELECT user_id, product_key, COUNT(*) AS cnt FROM tracked_products GROUP BY user_id, product_key HAVING COUNT(*) > 1`
  );
  if (!trackedDupes || trackedDupes.length === 0) {
    await executor.execute(
      'CREATE UNIQUE INDEX IF NOT EXISTS uq_tracked_products_user_key ON tracked_products(user_id, product_key)'
    );
  } else {
    skippedIndexes.push({ index: 'uq_tracked_products_user_key', duplicateGroups: trackedDupes.length });
    console.warn(`[Migration 014] Skipped uq_tracked_products_user_key due to ${trackedDupes.length} duplicate group(s).`);
  }

  await executor.execute(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES (?, ?)
     ON CONFLICT (version) DO NOTHING`,
    ['014_reconcile_status_and_indexes', now]
  );

  return { applied: true, alreadyApplied: false, skippedIndexes };
}

export async function runMigration015RevokedJwtTokens(executor = db) {
  const existing = await executor.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['015_revoked_jwt_tokens']
  );
  if (existing) {
    return { applied: false, alreadyApplied: true };
  }

  await executor.execute(
    `CREATE TABLE IF NOT EXISTS revoked_jwt_tokens (
      jti TEXT PRIMARY KEY,
      user_id TEXT,
      expires_at TEXT NOT NULL,
      revoked_at TEXT NOT NULL
    )`
  );
  await executor.execute(
    'CREATE INDEX IF NOT EXISTS idx_revoked_jwt_expires ON revoked_jwt_tokens(expires_at)'
  );

  await executor.execute(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES (?, ?)
     ON CONFLICT (version) DO NOTHING`,
    ['015_revoked_jwt_tokens', new Date().toISOString()]
  );

  return { applied: true, alreadyApplied: false };
}

export async function runMigration016FileBlobs(executor = db) {
  const existing = await executor.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['016_file_blobs']
  );
  if (existing) {
    return { applied: false, alreadyApplied: true };
  }

  const binaryType = executor.isPostgres ? 'BYTEA' : 'BLOB';
  await executor.execute(
    `CREATE TABLE IF NOT EXISTS file_blobs (
      object_key TEXT PRIMARY KEY,
      user_id TEXT,
      category TEXT NOT NULL,
      content_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      data ${binaryType} NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
  );
  await executor.execute(
    'CREATE INDEX IF NOT EXISTS idx_file_blobs_user ON file_blobs(user_id)'
  );
  await executor.execute(
    'CREATE INDEX IF NOT EXISTS idx_file_blobs_category ON file_blobs(category)'
  );

  await executor.execute(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES (?, ?)
     ON CONFLICT (version) DO NOTHING`,
    ['016_file_blobs', new Date().toISOString()]
  );

  return { applied: true, alreadyApplied: false };
}

export async function runMigration017NotesFileManager(executor = db) {
  const existing = await executor.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['017_notes_file_manager']
  );
  if (existing) {
    return { applied: false, alreadyApplied: true };
  }

  await executor.execute(
    `CREATE TABLE IF NOT EXISTS note_folders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      parent_id TEXT,
      name TEXT NOT NULL,
      slug TEXT,
      icon TEXT,
      is_default INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 100,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
  );
  await executor.execute(
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_note_folders_user_default_slug
     ON note_folders(user_id, slug)
     WHERE slug IS NOT NULL`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_note_folders_user_parent
     ON note_folders(user_id, parent_id)`
  );

  await executor.execute(
    `CREATE TABLE IF NOT EXISTS note_items (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      folder_id TEXT,
      title TEXT NOT NULL,
      item_type TEXT NOT NULL DEFAULT 'note',
      content TEXT NOT NULL DEFAULT '',
      url TEXT,
      tags_json TEXT NOT NULL DEFAULT '[]',
      is_favorite INTEGER NOT NULL DEFAULT 0,
      filename TEXT,
      storage_filename TEXT,
      mime_type TEXT,
      file_ext TEXT,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_note_items_user_folder
     ON note_items(user_id, folder_id, updated_at DESC)`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_note_items_user_fav
     ON note_items(user_id, is_favorite)`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_note_items_user_updated
     ON note_items(user_id, updated_at DESC)`
  );

  await executor.execute(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES (?, ?)
     ON CONFLICT (version) DO NOTHING`,
    ['017_notes_file_manager', new Date().toISOString()]
  );

  return { applied: true, alreadyApplied: false };
}

export async function runMigration018SecurityAuditor(executor = db) {
  const existing = await executor.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['018_security_auditor']
  );
  if (existing) {
    return { applied: false, alreadyApplied: true };
  }

  await executor.execute(
    `CREATE TABLE IF NOT EXISTS security_scans (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      target_url TEXT NOT NULL,
      final_url TEXT,
      hostname TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'completed',
      security_score INTEGER,
      risk_level TEXT NOT NULL DEFAULT 'unknown',
      critical_count INTEGER NOT NULL DEFAULT 0,
      high_count INTEGER NOT NULL DEFAULT 0,
      medium_count INTEGER NOT NULL DEFAULT 0,
      low_count INTEGER NOT NULL DEFAULT 0,
      passed_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      inconclusive_count INTEGER NOT NULL DEFAULT 0,
      not_checked_count INTEGER NOT NULL DEFAULT 0,
      wordpress_detected INTEGER NOT NULL DEFAULT 0,
      http_status INTEGER,
      response_time_ms INTEGER,
      redirect_count INTEGER NOT NULL DEFAULT 0,
      dkim_selector TEXT,
      scoring_json TEXT NOT NULL DEFAULT '{}',
      checks_json TEXT NOT NULL DEFAULT '{}',
      ai_summary_json TEXT,
      limitations_json TEXT NOT NULL DEFAULT '[]',
      error_message TEXT,
      created_at TEXT NOT NULL
    )`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_security_scans_user_created
     ON security_scans(user_id, created_at DESC)`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_security_scans_user_host
     ON security_scans(user_id, hostname, created_at DESC)`
  );

  await executor.execute(
    `CREATE TABLE IF NOT EXISTS security_findings (
      id TEXT PRIMARY KEY,
      scan_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      category TEXT NOT NULL,
      check_key TEXT NOT NULL,
      title TEXT NOT NULL,
      severity TEXT NOT NULL,
      status TEXT NOT NULL,
      evidence TEXT NOT NULL DEFAULT '',
      explanation TEXT NOT NULL DEFAULT '',
      recommendation TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      FOREIGN KEY (scan_id) REFERENCES security_scans(id) ON DELETE CASCADE
    )`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_security_findings_scan
     ON security_findings(scan_id, user_id)`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_security_findings_user_sev
     ON security_findings(user_id, severity)`
  );

  await executor.execute(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES (?, ?)
     ON CONFLICT (version) DO NOTHING`,
    ['018_security_auditor', new Date().toISOString()]
  );

  return { applied: true, alreadyApplied: false };
}

export async function runMigration020PhoenixImageQuota(executor = db) {
  const existing = await executor.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['020_phoenix_image_quota']
  );
  if (existing) {
    return { applied: false, alreadyApplied: true };
  }

  await executor.execute(
    `CREATE TABLE IF NOT EXISTS phoenix_image_quota_reservations (
      id TEXT PRIMARY KEY,
      utc_day TEXT NOT NULL,
      user_id TEXT NOT NULL,
      model TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'reserved',
      error_code TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      refunded_at TEXT
    )`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_phoenix_quota_day_status
     ON phoenix_image_quota_reservations(utc_day, status)`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_phoenix_quota_user_day_status
     ON phoenix_image_quota_reservations(user_id, utc_day, status)`
  );

  await executor.execute(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES (?, ?)
     ON CONFLICT (version) DO NOTHING`,
    ['020_phoenix_image_quota', new Date().toISOString()]
  );

  return { applied: true, alreadyApplied: false };
}

export async function runMigration021DesignAuditorHistory(executor = db) {
  const existing = await executor.queryOne(
    'SELECT version FROM schema_migrations WHERE version = ?',
    ['021_design_auditor_history']
  );
  if (existing) {
    return { applied: false, alreadyApplied: true };
  }

  await executor.execute(
    `CREATE TABLE IF NOT EXISTS design_audits (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      target_url TEXT NOT NULL,
      origin TEXT NOT NULL,
      domain TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      inspection_mode TEXT NOT NULL DEFAULT 'static_fallback',
      overall_score INTEGER,
      design_quality_score INTEGER,
      accessibility_score INTEGER,
      responsive_score INTEGER,
      cross_page_score INTEGER,
      technical_health_score INTEGER,
      grade TEXT,
      discovered_count INTEGER NOT NULL DEFAULT 0,
      selected_count INTEGER NOT NULL DEFAULT 0,
      analysed_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      coverage_percent INTEGER NOT NULL DEFAULT 0,
      selected_urls_json TEXT NOT NULL DEFAULT '[]',
      discovered_urls_json TEXT NOT NULL DEFAULT '[]',
      failed_urls_json TEXT NOT NULL DEFAULT '[]',
      report_json TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_design_audits_user_created
     ON design_audits(user_id, created_at DESC)`
  );
  await executor.execute(
    `CREATE INDEX IF NOT EXISTS idx_design_audits_user_domain
     ON design_audits(user_id, domain, created_at DESC)`
  );

  await executor.execute(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES (?, ?)
     ON CONFLICT (version) DO NOTHING`,
    ['021_design_auditor_history', new Date().toISOString()]
  );

  return { applied: true, alreadyApplied: false };
}

function stripLargeReportScreenshots(report) {
  if (!report || typeof report !== 'object') return null;
  const slimShots = Array.isArray(report.screenshots)
    ? report.screenshots.map(({ dataUrl, ...meta }) => ({
        ...meta,
        omittedFromHistory: Boolean(dataUrl),
      }))
    : [];
  return { ...report, screenshots: slimShots };
}

export async function saveDesignAudit(audit, executor = db) {
  const now = new Date().toISOString();
  const createdAt = audit.createdAt || now;
  const updatedAt = audit.updatedAt || now;
  const reportObj = stripLargeReportScreenshots(audit.report);
  const reportJson = reportObj ? JSON.stringify(reportObj) : null;
  const selectedJson = JSON.stringify(Array.isArray(audit.selectedUrls) ? audit.selectedUrls : []);
  const discoveredJson = JSON.stringify(Array.isArray(audit.discoveredUrls) ? audit.discoveredUrls : []);
  const failedJson = JSON.stringify(Array.isArray(audit.failedPages) ? audit.failedPages : []);

  const params = [
    audit.id,
    String(audit.userId),
    audit.targetUrl,
    audit.origin,
    audit.domain,
    audit.status || 'completed',
    audit.inspectionMode || 'static_fallback',
    audit.overallScore ?? null,
    audit.designQualityScore ?? null,
    audit.accessibilityScore ?? null,
    audit.responsiveScore ?? null,
    audit.crossPageScore ?? null,
    audit.technicalHealthScore ?? null,
    audit.grade || null,
    Number(audit.discoveredCount || 0),
    Number(audit.selectedCount || 0),
    Number(audit.analysedCount || 0),
    Number(audit.failedCount || 0),
    Number(audit.coveragePercent || 0),
    selectedJson,
    discoveredJson,
    failedJson,
    reportJson,
    audit.errorMessage || null,
    createdAt,
    updatedAt,
  ];

  await executor.execute(
    `INSERT INTO design_audits (
      id, user_id, target_url, origin, domain, status, inspection_mode,
      overall_score, design_quality_score, accessibility_score, responsive_score,
      cross_page_score, technical_health_score, grade,
      discovered_count, selected_count, analysed_count, failed_count, coverage_percent,
      selected_urls_json, discovered_urls_json, failed_urls_json, report_json, error_message,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      status = excluded.status,
      inspection_mode = excluded.inspection_mode,
      overall_score = excluded.overall_score,
      design_quality_score = excluded.design_quality_score,
      accessibility_score = excluded.accessibility_score,
      responsive_score = excluded.responsive_score,
      cross_page_score = excluded.cross_page_score,
      technical_health_score = excluded.technical_health_score,
      grade = excluded.grade,
      discovered_count = excluded.discovered_count,
      selected_count = excluded.selected_count,
      analysed_count = excluded.analysed_count,
      failed_count = excluded.failed_count,
      coverage_percent = excluded.coverage_percent,
      selected_urls_json = excluded.selected_urls_json,
      discovered_urls_json = excluded.discovered_urls_json,
      failed_urls_json = excluded.failed_urls_json,
      report_json = COALESCE(excluded.report_json, design_audits.report_json),
      error_message = excluded.error_message,
      updated_at = excluded.updated_at`,
    params
  );
  return audit.id;
}

export async function listDesignAudits(userId, { search = '', limit = 30, offset = 0 } = {}, executor = db) {
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
  const safeOffset = Math.max(0, Number(offset) || 0);
  const trimmedSearch = String(search || '').trim().toLowerCase();

  const where = trimmedSearch
    ? 'WHERE user_id = ? AND (LOWER(domain) LIKE ? OR LOWER(target_url) LIKE ?)'
    : 'WHERE user_id = ?';
  const params = trimmedSearch
    ? [String(userId), `%${trimmedSearch}%`, `%${trimmedSearch}%`, safeLimit, safeOffset]
    : [String(userId), safeLimit, safeOffset];

  const rows = await executor.query(
    `SELECT id, user_id, target_url, origin, domain, status, inspection_mode,
            overall_score, design_quality_score, accessibility_score, responsive_score,
            cross_page_score, technical_health_score, grade,
            discovered_count, selected_count, analysed_count, failed_count, coverage_percent,
            error_message, created_at, updated_at
     FROM design_audits
     ${where}
     ORDER BY updated_at DESC
     LIMIT ? OFFSET ?`,
    params
  );

  return rows.map((r) => ({
    id: r.id,
    targetUrl: r.target_url,
    origin: r.origin,
    domain: r.domain,
    status: r.status,
    inspectionMode: r.inspection_mode,
    overallScore: r.overall_score,
    designQualityScore: r.design_quality_score,
    accessibilityScore: r.accessibility_score,
    responsiveScore: r.responsive_score,
    crossPageScore: r.cross_page_score,
    technicalHealthScore: r.technical_health_score,
    grade: r.grade,
    discoveredCount: r.discovered_count,
    selectedCount: r.selected_count,
    analysedCount: r.analysed_count,
    failedCount: r.failed_count,
    coveragePercent: r.coverage_percent,
    errorMessage: r.error_message,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

export async function getDesignAuditById(id, userId, executor = db) {
  const row = await executor.queryOne(
    `SELECT * FROM design_audits WHERE id = ? AND user_id = ?`,
    [id, String(userId)]
  );
  if (!row) return null;
  let report = null;
  let selectedUrls = [];
  let discoveredUrls = [];
  let failedPages = [];
  try { report = row.report_json ? JSON.parse(row.report_json) : null; } catch { report = null; }
  try { selectedUrls = row.selected_urls_json ? JSON.parse(row.selected_urls_json) : []; } catch { selectedUrls = []; }
  try { discoveredUrls = row.discovered_urls_json ? JSON.parse(row.discovered_urls_json) : []; } catch { discoveredUrls = []; }
  try { failedPages = row.failed_urls_json ? JSON.parse(row.failed_urls_json) : []; } catch { failedPages = []; }

  return {
    id: row.id,
    userId: row.user_id,
    targetUrl: row.target_url,
    origin: row.origin,
    domain: row.domain,
    status: row.status,
    inspectionMode: row.inspection_mode,
    overallScore: row.overall_score,
    designQualityScore: row.design_quality_score,
    accessibilityScore: row.accessibility_score,
    responsiveScore: row.responsive_score,
    crossPageScore: row.cross_page_score,
    technicalHealthScore: row.technical_health_score,
    grade: row.grade,
    discoveredCount: row.discovered_count,
    selectedCount: row.selected_count,
    analysedCount: row.analysed_count,
    failedCount: row.failed_count,
    coveragePercent: row.coverage_percent,
    selectedUrls,
    discoveredUrls,
    failedPages,
    report,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function deleteDesignAudit(id, userId, executor = db) {
  const res = await executor.execute(
    `DELETE FROM design_audits WHERE id = ? AND user_id = ?`,
    [id, String(userId)]
  );
  return (res?.changes ?? res?.rowCount ?? 0) > 0;
}

export async function getAllSettings(userId = null) {
  const globalRows = await db.query('SELECT key, value FROM settings');
  const result = { ...DEFAULT_SETTINGS };
  for (const row of globalRows) {
    result[row.key] = row.value;
  }

  if (userId) {
    const userRows = await db.query(
      'SELECT key, value FROM user_settings WHERE user_id = ?',
      [userId]
    );
    for (const row of userRows) {
      result[row.key] = row.value;
    }
  }

  return {
    ollamaUrl: result.ollamaUrl,
    defaultModel: result.defaultModel,
    responseLanguage: result.responseLanguage,
    temperature: Number(result.temperature),
    streamResponses: result.streamResponses === 'true',
    imageProvider: result.imageProvider || 'auto',
    localSdUrl: result.localSdUrl || 'http://127.0.0.1:7860',
  };
}

export async function updateSettings(updates, userId = null) {
  const now = new Date().toISOString();

  await db.transaction(async (tx) => {
    for (const [key, val] of Object.entries(updates)) {
      if (!(key in DEFAULT_SETTINGS) || val === undefined || val === null) continue;
      if (userId) {
        await tx.execute(
          `INSERT INTO user_settings (user_id, key, value, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (user_id, key) DO UPDATE SET
             value = EXCLUDED.value,
             updated_at = EXCLUDED.updated_at`,
          [userId, key, String(val), now]
        );
      } else {
        await tx.execute(
          `INSERT INTO settings (key, value, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT (key) DO UPDATE SET
             value = EXCLUDED.value,
             updated_at = EXCLUDED.updated_at`,
          [key, String(val), now]
        );
      }
    }
  });

  return getAllSettings(userId);
}

export default db;
