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
  let out = '';

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'" && sql[i - 1] !== '\\') {
      inSingleQuote = !inSingleQuote;
      out += ch;
    } else if (ch === '?' && !inSingleQuote) {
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

if (usePostgres) {
  pgPool = new Pool({
    connectionString: DATABASE_URL,
    ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
    max: 10,
  });
} else {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  sqliteInstance = new Database(SQLITE_DB_PATH, { timeout: 10000 });
  sqliteInstance.pragma('busy_timeout = 10000');
  try {
    sqliteInstance.pragma('journal_mode = WAL');
  } catch (err) {
    if (err?.code !== 'SQLITE_BUSY') throw err;
  }
  sqliteInstance.pragma('foreign_keys = ON');
}

function makeExecutor(client) {
  if (usePostgres) {
    return {
      async query(sql, params = []) {
        const res = await client.query(toPgSql(sql), params);
        return res.rows;
      },
      async queryOne(sql, params = []) {
        const res = await client.query(toPgSql(sql), params);
        return res.rows[0] || null;
      },
      async execute(sql, params = []) {
        const res = await client.query(toPgSql(sql), params);
        return { changes: res.rowCount ?? 0 };
      },
    };
  }

  return {
    async query(sql, params = []) {
      return client.prepare(sql).all(...params);
    },
    async queryOne(sql, params = []) {
      return client.prepare(sql).get(...params) || null;
    },
    async execute(sql, params = []) {
      const info = client.prepare(sql).run(...params);
      return { changes: info.changes ?? 0 };
    },
  };
}

const rootExecutor = makeExecutor(usePostgres ? pgPool : sqliteInstance);

export const db = {
  isPostgres: usePostgres,
  sqlite: sqliteInstance,
  pgPool,
  query: rootExecutor.query,
  queryOne: rootExecutor.queryOne,
  execute: rootExecutor.execute,

  async transaction(fn) {
    if (usePostgres) {
      const client = await pgPool.connect();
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

    sqliteInstance.exec('BEGIN IMMEDIATE');
    try {
      const tx = makeExecutor(sqliteInstance);
      const result = await fn(tx);
      sqliteInstance.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        sqliteInstance.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  },
};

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

export async function initDatabase() {
  if (initialized) return;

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
      'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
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
      'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
      ['002_guest_and_oauth', new Date().toISOString()]
    );
  }

  await runMigration003SingleGuestConversation(db);
  await runMigration004ReminderChannelsAndPush(db);

  const now = new Date().toISOString();
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    await db.execute(
      `INSERT INTO settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (key) DO NOTHING`,
      [key, value, now]
    );
  }

  initialized = true;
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
    'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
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

await initDatabase();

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
