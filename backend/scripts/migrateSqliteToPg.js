import 'dotenv/config';
import Database from 'better-sqlite3';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, SQLITE_DB_PATH, initDatabase } from '../database/db.js';

const { Pool } = pg;

function getArg(name) {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : '';
}

const databaseUrl = process.env.DATABASE_URL || '';
const ownerEmail = (getArg('owner-email') || process.env.ADMIN_EMAIL || '').trim().toLowerCase();

if (!databaseUrl) {
  console.error('Error: DATABASE_URL environment variable is required to migrate to PostgreSQL.');
  process.exit(1);
}
if (!ownerEmail) {
  console.error('Error: Provide --owner-email=<admin-email> to assign legacy SQLite records.');
  process.exit(1);
}
if (!fs.existsSync(SQLITE_DB_PATH)) {
  console.error(`Error: SQLite database not found at ${SQLITE_DB_PATH}`);
  process.exit(1);
}

// 1. Mandatory pre-migration SQLite backup
const backupsDir = path.join(DATA_DIR, 'backups');
fs.mkdirSync(backupsDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupPath = path.join(backupsDir, `codemate-pre-pg-migrate-${stamp}.db`);

const sqliteRead = new Database(SQLITE_DB_PATH, { readonly: true });
fs.copyFileSync(SQLITE_DB_PATH, backupPath);
console.log(`Created pre-migration SQLite backup: ${backupPath}`);

// 2. Ensure PostgreSQL schema is initialized
await initDatabase();

const pool = new Pool({
  connectionString: databaseUrl,
  ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
});

const client = await pool.connect();

try {
  const ownerRes = await client.query('SELECT id FROM users WHERE email = $1', [ownerEmail]);
  if (!ownerRes.rows[0]) {
    throw new Error(
      `Owner user "${ownerEmail}" does not exist in PostgreSQL. Run seedAdmin.js first.`
    );
  }
  const ownerId = ownerRes.rows[0].id;

  const conversations = sqliteRead.prepare('SELECT * FROM conversations').all();
  const messages = sqliteRead.prepare('SELECT * FROM messages').all();
  const projects = sqliteRead.prepare('SELECT * FROM projects').all();
  const settings = sqliteRead.prepare('SELECT * FROM settings').all();

  await client.query('BEGIN');

  let convCount = 0;
  for (const c of conversations) {
    const res = await client.query(
      `INSERT INTO conversations (id, user_id, title, mode, language_hint, model, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO NOTHING`,
      [c.id, c.user_id || ownerId, c.title, c.mode, c.language_hint, c.model, c.created_at, c.updated_at]
    );
    convCount += res.rowCount;
  }

  let msgCount = 0;
  for (const m of messages) {
    const res = await client.query(
      `INSERT INTO messages (id, conversation_id, role, content, attachments_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO NOTHING`,
      [m.id, m.conversation_id, m.role, m.content, m.attachments_json, m.created_at]
    );
    msgCount += res.rowCount;
  }

  let projCount = 0;
  for (const p of projects) {
    const res = await client.query(
      `INSERT INTO projects (id, user_id, name, description, active_file, files_json, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO NOTHING`,
      [
        p.id,
        p.user_id || ownerId,
        p.name,
        p.description,
        p.active_file,
        p.files_json,
        p.created_at,
        p.updated_at,
      ]
    );
    projCount += res.rowCount;
  }

  let setCount = 0;
  for (const s of settings) {
    const res = await client.query(
      `INSERT INTO user_settings (user_id, key, value, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, key) DO NOTHING`,
      [ownerId, s.key, s.value, s.updated_at]
    );
    setCount += res.rowCount;
  }

  await client.query('COMMIT');
  console.log(
    `Migration complete: ${convCount} conversations, ${msgCount} messages, ${projCount} projects, ${setCount} user_settings migrated to PostgreSQL.`
  );
} catch (err) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('Migration failed and rolled back cleanly:', err.message);
  process.exitCode = 1;
} finally {
  client.release();
  sqliteRead.close();
  await pool.end();
}
