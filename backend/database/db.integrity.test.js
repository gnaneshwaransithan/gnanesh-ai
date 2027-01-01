import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {
  runMigration014ReconcileStatusAndIndexes,
  runMigration018SecurityAuditor,
} from './db.js';

function createTempExecutor() {
  const raw = new Database(':memory:');
  return {
    raw,
    isPostgres: false,
    async query(sql, params = []) {
      return raw.prepare(sql).all(...params);
    },
    async queryOne(sql, params = []) {
      return raw.prepare(sql).get(...params) || null;
    },
    async execute(sql, params = []) {
      const info = raw.prepare(sql).run(...params);
      return { changes: Number(info.changes || 0), lastInsertRowid: info.lastInsertRowid };
    },
  };
}

test('Migration 014 reports skippedIndexes and warns instead of silently skipping duplicates', async () => {
  const exec = createTempExecutor();
  exec.raw.exec(`
    CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, is_active INTEGER, account_status TEXT, approval_status TEXT, approved_at TEXT, created_at TEXT, google_sub TEXT);
    CREATE TABLE tracked_products (id TEXT PRIMARY KEY, user_id TEXT, product_key TEXT);
    CREATE TABLE reminders (id TEXT PRIMARY KEY, status TEXT, due_at TEXT);
    CREATE TABLE generated_images (id TEXT PRIMARY KEY, user_id TEXT);
    CREATE TABLE shortlist_candidates (id TEXT PRIMARY KEY, created_at TEXT);
    CREATE TABLE shortlist_google_connections (id TEXT PRIMARY KEY, auth_mode TEXT, status TEXT, auto_sync_enabled INTEGER);
    INSERT INTO users VALUES ('u1', 'dup@example.com', 1, 'active', 'approved', NULL, '2026-01-01', 'sub-1');
    INSERT INTO users VALUES ('u2', 'DUP@example.com', 1, 'active', 'approved', NULL, '2026-01-02', 'sub-1');
    INSERT INTO tracked_products VALUES ('t1', 'u1', 'pk1');
    INSERT INTO tracked_products VALUES ('t2', 'u1', 'pk1');
  `);

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const res = await runMigration014ReconcileStatusAndIndexes(exec);
    assert.equal(res.applied, true);
    assert.equal(res.skippedIndexes.length, 3);
    assert.equal(warnings.length, 3);
    assert.ok(warnings.some((w) => w.includes('uq_users_lower_email')));
    assert.ok(warnings.some((w) => w.includes('uq_users_google_sub')));
    assert.ok(warnings.some((w) => w.includes('uq_tracked_products_user_key')));
  } finally {
    console.warn = origWarn;
    exec.raw.close();
  }
});

test('Migration 018 creates security_findings FK with ON DELETE CASCADE and is idempotent', async () => {
  const exec = createTempExecutor();
  exec.raw.pragma('foreign_keys = ON');
  exec.raw.exec(`
    CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
  `);
  try {
    const first = await runMigration018SecurityAuditor(exec);
    assert.equal(first.applied, true);
    const second = await runMigration018SecurityAuditor(exec);
    assert.equal(second.alreadyApplied, true);

    const fks = exec.raw.prepare('PRAGMA foreign_key_list(security_findings)').all();
    assert.equal(fks.length, 1);
    assert.equal(fks[0].table, 'security_scans');
    assert.equal(fks[0].from, 'scan_id');
    assert.equal(fks[0].on_delete.toUpperCase(), 'CASCADE');
  } finally {
    exec.raw.close();
  }
});

test('Opt-in Migration 019 SQL draft is safe, non-destructive, and covers MED-09 + LOW-13', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const sqlPath = path.join(import.meta.dirname, 'migrations', '019_price_precision_and_legacy_fks.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  assert.match(sql, /NUMERIC\(14,4\)/);
  assert.match(sql, /NOT VALID/);
  assert.match(sql, /019_price_precision_and_legacy_fks/);
  assert.doesNotMatch(sql, /^\s*(DROP\s+TABLE|TRUNCATE|DELETE\s+FROM)\b/im);
});
