import 'dotenv/config';
import Database from 'better-sqlite3';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DATA_DIR, SQLITE_DB_PATH, initDatabase } from '../database/db.js';

const { Pool } = pg;

const REQUIRED_SCHEMA = {
  users: ['id', 'name', 'email', 'password_hash', 'role', 'auth_provider', 'google_sub', 'created_at'],
  guest_sessions: ['id', 'daily_count', 'quota_date', 'created_at', 'updated_at'],
  conversations: ['id', 'user_id', 'guest_id', 'title', 'mode', 'language_hint', 'model', 'created_at', 'updated_at'],
  messages: ['id', 'conversation_id', 'role', 'content', 'attachments_json', 'created_at'],
  projects: ['id', 'user_id', 'name', 'description', 'active_file', 'files_json', 'created_at', 'updated_at'],
  documents: ['id', 'user_id', 'filename', 'file_type', 'size_bytes', 'extracted_text', 'metadata_json', 'created_at'],
  generated_documents: ['id', 'user_id', 'title', 'format', 'template', 'content_json', 'filename', 'size_bytes', 'created_at'],
  generated_images: ['filename', 'user_id', 'mime_type', 'created_at'],
  user_settings: ['user_id', 'key', 'value', 'updated_at'],
  settings: ['key', 'value', 'updated_at'],
};

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function getArg(name) {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : '';
}

export function createVerifiedSqliteBackup(sqlitePath = SQLITE_DB_PATH) {
  if (!fs.existsSync(sqlitePath)) {
    throw new Error(`SQLite database not found at ${sqlitePath}`);
  }
  const backupsDir = path.join(DATA_DIR, 'backups');
  fs.mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupsDir, `codemate-pre-pg-migrate-${stamp}.db`);
  fs.copyFileSync(sqlitePath, backupPath);

  const srcSize = fs.statSync(sqlitePath).size;
  const dstSize = fs.statSync(backupPath).size;
  if (!fs.existsSync(backupPath) || dstSize !== srcSize || dstSize === 0) {
    throw new Error(`Backup verification failed at ${backupPath}`);
  }
  return { backupPath, sizeBytes: dstSize };
}

export function readSqliteSnapshot(sqlitePath = SQLITE_DB_PATH) {
  const sqliteRead = new Database(sqlitePath, { readonly: true });
  try {
    const readAll = (table) => {
      const exists = sqliteRead
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
        .get(table);
      return exists ? sqliteRead.prepare(`SELECT * FROM ${table}`).all() : [];
    };

    const snapshot = {
      users: readAll('users'),
      guest_sessions: readAll('guest_sessions'),
      conversations: readAll('conversations'),
      messages: readAll('messages'),
      projects: readAll('projects'),
      documents: readAll('documents'),
      generated_documents: readAll('generated_documents'),
      generated_images: readAll('generated_images'),
      user_settings: readAll('user_settings'),
      settings: readAll('settings'),
    };
    return snapshot;
  } finally {
    sqliteRead.close();
  }
}

export function analyzeConflictsAndMappings(snapshot, pgExisting = {}) {
  const userIdMap = new Map();
  const conflicts = [];
  const identicalSkips = {};
  const expectedInserts = {};

  const tables = [
    'users',
    'guest_sessions',
    'conversations',
    'messages',
    'projects',
    'documents',
    'generated_documents',
    'generated_images',
    'user_settings',
    'settings',
  ];
  for (const t of tables) {
    identicalSkips[t] = 0;
    expectedInserts[t] = 0;
  }

  const resolveUid = (uid) => (uid ? userIdMap.get(uid) || uid : null);

  // 1. users (id, email)
  const pgUsersById = new Map((pgExisting.users || []).map((u) => [u.id, u]));
  const pgUsersByEmail = new Map(
    (pgExisting.users || []).map((u) => [String(u.email || '').toLowerCase(), u])
  );

  for (const u of snapshot.users || []) {
    const emailNorm = String(u.email || '').toLowerCase();
    const byId = pgUsersById.get(u.id);
    const byEmail = pgUsersByEmail.get(emailNorm);

    if (byId && String(byId.email || '').toLowerCase() !== emailNorm) {
      conflicts.push({
        table: 'users',
        key: u.id,
        reason: 'Same user ID exists in PostgreSQL with a different email.',
      });
    } else if (byEmail && byEmail.id !== u.id) {
      userIdMap.set(u.id, byEmail.id);
      identicalSkips.users += 1;
    } else if (byId) {
      identicalSkips.users += 1;
    } else {
      expectedInserts.users += 1;
    }
  }

  // 2. guest_sessions (id, daily_count, quota_date)
  const pgGuests = new Map((pgExisting.guest_sessions || []).map((g) => [g.id, g]));
  for (const g of snapshot.guest_sessions || []) {
    const existing = pgGuests.get(g.id);
    if (!existing) {
      expectedInserts.guest_sessions += 1;
    } else if (
      Number(existing.daily_count) === Number(g.daily_count) &&
      existing.quota_date === g.quota_date
    ) {
      identicalSkips.guest_sessions += 1;
    } else {
      conflicts.push({
        table: 'guest_sessions',
        key: g.id,
        reason: 'Guest session ID exists in PostgreSQL with different quota_date or daily_count.',
      });
    }
  }

  // 3. conversations (id, user_id, guest_id, title)
  const pgConvs = new Map((pgExisting.conversations || []).map((c) => [c.id, c]));
  for (const c of snapshot.conversations || []) {
    const existing = pgConvs.get(c.id);
    if (!existing) {
      expectedInserts.conversations += 1;
    } else if (
      (existing.user_id || null) === resolveUid(c.user_id) &&
      (existing.guest_id || null) === (c.guest_id || null) &&
      existing.title === c.title
    ) {
      identicalSkips.conversations += 1;
    } else {
      conflicts.push({
        table: 'conversations',
        key: c.id,
        reason: 'Conversation ID exists in PostgreSQL with different ownership or title.',
      });
    }
  }

  // 4. messages (id, conversation_id, role, content)
  const pgMsgs = new Map((pgExisting.messages || []).map((m) => [m.id, m]));
  for (const m of snapshot.messages || []) {
    const existing = pgMsgs.get(m.id);
    if (!existing) {
      expectedInserts.messages += 1;
    } else if (
      existing.conversation_id === m.conversation_id &&
      existing.role === m.role &&
      existing.content === m.content
    ) {
      identicalSkips.messages += 1;
    } else {
      conflicts.push({
        table: 'messages',
        key: m.id,
        reason: 'Message ID exists in PostgreSQL with different conversation_id, role, or content.',
      });
    }
  }

  // 5. projects, documents, generated_documents, generated_images
  const checkOwnedTable = (table, pkField, compareFields) => {
    const pgMap = new Map((pgExisting[table] || []).map((r) => [r[pkField], r]));
    for (const row of snapshot[table] || []) {
      const existing = pgMap.get(row[pkField]);
      if (!existing) {
        expectedInserts[table] += 1;
        continue;
      }
      const sameOwner = (existing.user_id || null) === resolveUid(row.user_id);
      const sameFields = compareFields.every((f) => existing[f] === row[f]);
      if (sameOwner && sameFields) {
        identicalSkips[table] += 1;
      } else {
        conflicts.push({
          table,
          key: row[pkField],
          reason: `Record ${row[pkField]} exists in PostgreSQL with different ownership or content.`,
        });
      }
    }
  };

  checkOwnedTable('projects', 'id', ['name']);
  checkOwnedTable('documents', 'id', ['filename']);
  checkOwnedTable('generated_documents', 'id', ['title', 'format']);
  checkOwnedTable('generated_images', 'filename', ['mime_type']);

  // 6. user_settings (composite unique: user_id + key)
  const pgUserSettings = new Map(
    (pgExisting.user_settings || []).map((us) => [`${us.user_id}::${us.key}`, us])
  );
  for (const us of snapshot.user_settings || []) {
    const mappedUid = resolveUid(us.user_id);
    const compKey = `${mappedUid}::${us.key}`;
    const existing = pgUserSettings.get(compKey);
    if (!existing) {
      expectedInserts.user_settings += 1;
    } else if (existing.value === us.value) {
      identicalSkips.user_settings += 1;
    } else {
      conflicts.push({
        table: 'user_settings',
        key: compKey,
        reason: `User setting "${us.key}" for user ${mappedUid} has a different value in PostgreSQL.`,
      });
    }
  }

  // 7. settings (primary key: key) - compare actual SQLite vs PostgreSQL values
  const pgSettingsMap = new Map((pgExisting.settings || []).map((s) => [s.key, s.value]));
  const sqliteSettingsMap = new Map((snapshot.settings || []).map((s) => [s.key, s.value]));
  const settingsComparison = {
    matching: [],
    differing: [],
    missingInPg: [],
    extraInPg: [],
  };

  for (const [key, sqliteValue] of sqliteSettingsMap.entries()) {
    if (!pgSettingsMap.has(key)) {
      settingsComparison.missingInPg.push({ key, value: sqliteValue });
      expectedInserts.settings += 1;
    } else {
      const pgValue = pgSettingsMap.get(key);
      if (pgValue === sqliteValue) {
        settingsComparison.matching.push({ key, value: sqliteValue });
        identicalSkips.settings += 1;
      } else {
        settingsComparison.differing.push({ key, sqliteValue, pgValue });
        conflicts.push({
          table: 'settings',
          key,
          reason: `Setting "${key}" differs (SQLite="${sqliteValue}" vs PostgreSQL="${pgValue}").`,
        });
      }
    }
  }
  for (const [key, pgValue] of pgSettingsMap.entries()) {
    if (!sqliteSettingsMap.has(key)) {
      settingsComparison.extraInPg.push({ key, value: pgValue });
    }
  }

  return {
    userIdMap,
    conflicts,
    identicalSkips,
    expectedInserts,
    settingsComparison,
  };
}

async function validatePgSchema(client) {
  const res = await client.query(
    `SELECT table_name, column_name
     FROM information_schema.columns
     WHERE table_schema = 'public'`
  );
  const tableCols = new Map();
  for (const row of res.rows) {
    if (!tableCols.has(row.table_name)) tableCols.set(row.table_name, new Set());
    tableCols.get(row.table_name).add(row.column_name);
  }

  const missing = [];
  for (const [table, cols] of Object.entries(REQUIRED_SCHEMA)) {
    const existingCols = tableCols.get(table);
    if (!existingCols) {
      missing.push(`Missing table: ${table}`);
      continue;
    }
    for (const col of cols) {
      if (!existingCols.has(col)) {
        missing.push(`Missing column: ${table}.${col}`);
      }
    }
  }
  return missing;
}

async function resetPgSequences(client) {
  const seqRes = await client.query(
    `SELECT table_name, column_name
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND (column_default LIKE 'nextval%' OR is_identity = 'YES')`
  );
  let resetCount = 0;
  for (const row of seqRes.rows) {
    const q = `SELECT setval(pg_get_serial_sequence($1, $2), COALESCE((SELECT MAX(${row.column_name}) FROM ${row.table_name}), 1), true)`;
    await client.query(q, [row.table_name, row.column_name]);
    resetCount += 1;
  }
  return resetCount;
}

async function runCli() {
  const isDryRun = hasFlag('dry-run');
  const isLocalSnapshotCheck = hasFlag('local-snapshot-check');
  const claimLegacy = hasFlag('claim-legacy');
  const ownerEmail = (getArg('owner-email') || process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const databaseUrl = process.env.DATABASE_URL || '';

  const backup = createVerifiedSqliteBackup(SQLITE_DB_PATH);
  console.log(`Verified SQLite backup: ${backup.backupPath} (${backup.sizeBytes} bytes)`);

  const snapshot = readSqliteSnapshot(SQLITE_DB_PATH);
  const sourceCounts = Object.fromEntries(
    Object.entries(snapshot).map(([k, v]) => [k, v.length])
  );
  console.log('Source SQLite counts:', JSON.stringify(sourceCounts));

  if (isLocalSnapshotCheck) {
    const analysis = analyzeConflictsAndMappings(snapshot, {});
    console.log(
      JSON.stringify(
        {
          mode: 'local-snapshot-check',
          backup,
          sourceCounts,
          expectedInserts: analysis.expectedInserts,
          identicalSkips: analysis.identicalSkips,
          conflictCount: analysis.conflicts.length,
          conflicts: analysis.conflicts,
          userIdMapSize: analysis.userIdMap.size,
        },
        null,
        2
      )
    );
    return;
  }

  if (!databaseUrl) {
    console.error('Error: DATABASE_URL environment variable is required to connect to PostgreSQL.');
    process.exit(1);
  }

  if (!isDryRun) {
    await initDatabase();
  }

  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
  });
  const client = await pool.connect();

  try {
    const missingSchema = await validatePgSchema(client);
    const destCounts = {};
    for (const table of Object.keys(REQUIRED_SCHEMA)) {
      if (missingSchema.some((m) => m === `Missing table: ${table}`)) {
        destCounts[table] = null;
      } else {
        const r = await client.query(`SELECT COUNT(*) AS c FROM ${table}`);
        destCounts[table] = Number(r.rows[0]?.c || 0);
      }
    }

    const pgExisting = {
      users: destCounts.users !== null ? (await client.query('SELECT id, email FROM users')).rows : [],
      guest_sessions:
        destCounts.guest_sessions !== null
          ? (await client.query('SELECT id, daily_count, quota_date FROM guest_sessions')).rows
          : [],
      conversations:
        destCounts.conversations !== null
          ? (await client.query('SELECT id, user_id, guest_id, title FROM conversations')).rows
          : [],
      messages:
        destCounts.messages !== null
          ? (await client.query('SELECT id, conversation_id, role, content FROM messages')).rows
          : [],
      projects:
        destCounts.projects !== null
          ? (await client.query('SELECT id, user_id, name FROM projects')).rows
          : [],
      documents:
        destCounts.documents !== null
          ? (await client.query('SELECT id, user_id, filename FROM documents')).rows
          : [],
      generated_documents:
        destCounts.generated_documents !== null
          ? (await client.query('SELECT id, user_id, title, format FROM generated_documents')).rows
          : [],
      generated_images:
        destCounts.generated_images !== null
          ? (await client.query('SELECT filename, user_id, mime_type FROM generated_images')).rows
          : [],
      user_settings:
        destCounts.user_settings !== null
          ? (await client.query('SELECT user_id, key, value FROM user_settings')).rows
          : [],
      settings:
        destCounts.settings !== null
          ? (await client.query('SELECT key, value FROM settings')).rows
          : [],
    };

    const {
      userIdMap,
      conflicts,
      identicalSkips,
      expectedInserts,
      settingsComparison,
    } = analyzeConflictsAndMappings(snapshot, pgExisting);

    if (isDryRun) {
      console.log(
        JSON.stringify(
          {
            mode: 'dry-run',
            backup,
            schemaValid: missingSchema.length === 0,
            missingSchema,
            sourceCounts,
            destCounts,
            expectedInserts,
            identicalSkips,
            conflictCount: conflicts.length,
            conflicts,
            userIdMappings: Array.from(userIdMap.entries()),
            settingsComparison,
          },
          null,
          2
        )
      );
      return;
    }

    if (missingSchema.length > 0) {
      throw new Error(`PostgreSQL schema validation failed: ${missingSchema.join('; ')}`);
    }
    if (conflicts.length > 0) {
      throw new Error(
        `Detected ${conflicts.length} data conflict(s): ${JSON.stringify(conflicts)}`
      );
    }

    let legacyOwnerId = null;
    if (claimLegacy && ownerEmail) {
      const foundOwner = pgExisting.users.find((u) => u.email.toLowerCase() === ownerEmail);
      const localOwner = snapshot.users.find((u) => u.email.toLowerCase() === ownerEmail);
      legacyOwnerId = foundOwner?.id || localOwner?.id || null;
    }

    const resolveUserId = (rawId) => {
      if (!rawId) return legacyOwnerId;
      return userIdMap.get(rawId) || rawId;
    };

    await client.query('BEGIN');

    const inserted = {};
    const insertRows = async (table, rows, sql, mapFn) => {
      let count = 0;
      for (const r of rows) {
        const res = await client.query(sql, mapFn(r));
        count += res.rowCount;
      }
      inserted[table] = count;
    };

    await insertRows(
      'users',
      snapshot.users,
      `INSERT INTO users (id, name, email, password_hash, role, auth_provider, google_sub, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO NOTHING`,
      (u) => [
        userIdMap.get(u.id) || u.id,
        u.name,
        u.email,
        u.password_hash,
        u.role || 'user',
        u.auth_provider || 'local',
        u.google_sub || null,
        u.created_at,
      ]
    );

    await insertRows(
      'guest_sessions',
      snapshot.guest_sessions,
      `INSERT INTO guest_sessions (id, daily_count, quota_date, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO NOTHING`,
      (g) => [g.id, g.daily_count, g.quota_date, g.created_at, g.updated_at]
    );

    await insertRows(
      'conversations',
      snapshot.conversations,
      `INSERT INTO conversations (id, user_id, guest_id, title, mode, language_hint, model, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO NOTHING`,
      (c) => [
        c.id,
        resolveUserId(c.user_id),
        c.guest_id || null,
        c.title,
        c.mode,
        c.language_hint,
        c.model,
        c.created_at,
        c.updated_at,
      ]
    );

    await insertRows(
      'messages',
      snapshot.messages,
      `INSERT INTO messages (id, conversation_id, role, content, attachments_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO NOTHING`,
      (m) => [m.id, m.conversation_id, m.role, m.content, m.attachments_json, m.created_at]
    );

    await insertRows(
      'projects',
      snapshot.projects,
      `INSERT INTO projects (id, user_id, name, description, active_file, files_json, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO NOTHING`,
      (p) => [
        p.id,
        resolveUserId(p.user_id),
        p.name,
        p.description,
        p.active_file,
        p.files_json,
        p.created_at,
        p.updated_at,
      ]
    );

    await insertRows(
      'documents',
      snapshot.documents,
      `INSERT INTO documents (id, user_id, filename, file_type, size_bytes, extracted_text, metadata_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO NOTHING`,
      (d) => [
        d.id,
        resolveUserId(d.user_id),
        d.filename,
        d.file_type,
        d.size_bytes,
        d.extracted_text,
        d.metadata_json,
        d.created_at,
      ]
    );

    await insertRows(
      'generated_documents',
      snapshot.generated_documents,
      `INSERT INTO generated_documents (id, user_id, title, format, template, content_json, filename, size_bytes, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO NOTHING`,
      (g) => [
        g.id,
        resolveUserId(g.user_id),
        g.title,
        g.format,
        g.template,
        g.content_json,
        g.filename,
        g.size_bytes,
        g.created_at,
      ]
    );

    await insertRows(
      'generated_images',
      snapshot.generated_images,
      `INSERT INTO generated_images (filename, user_id, mime_type, created_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (filename) DO NOTHING`,
      (img) => [img.filename, resolveUserId(img.user_id), img.mime_type, img.created_at]
    );

    await insertRows(
      'user_settings',
      snapshot.user_settings,
      `INSERT INTO user_settings (user_id, key, value, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, key) DO NOTHING`,
      (us) => [resolveUserId(us.user_id), us.key, us.value, us.updated_at]
    );

    await insertRows(
      'settings',
      snapshot.settings,
      `INSERT INTO settings (key, value, updated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (key) DO NOTHING`,
      (s) => [s.key, s.value, s.updated_at]
    );

    // Verify referential integrity inside transaction before commit
    const orphanMsgs = await client.query(
      'SELECT COUNT(*) AS c FROM messages m LEFT JOIN conversations c ON m.conversation_id = c.id WHERE c.id IS NULL'
    );
    if (Number(orphanMsgs.rows[0]?.c || 0) > 0) {
      throw new Error('Integrity check failed: orphaned messages detected.');
    }

    const sequencesReset = await resetPgSequences(client);
    await client.query('COMMIT');

    const postCounts = {};
    for (const table of Object.keys(REQUIRED_SCHEMA)) {
      const r = await client.query(`SELECT COUNT(*) AS c FROM ${table}`);
      postCounts[table] = Number(r.rows[0]?.c || 0);
    }

    console.log(
      JSON.stringify(
        {
          mode: 'migrated',
          backup,
          inserted,
          postCounts,
          sequencesReset,
        },
        null,
        2
      )
    );
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Migration failed and rolled back cleanly:', err.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  runCli();
}
