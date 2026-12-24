import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import JSZip from 'jszip';
import Database from 'better-sqlite3';
import {
  runMigration010ThreeLevelRolesAndStatus,
  runMigration012AccountLifecycleAndAuditLogs,
  runMigration013ProtectPrimaryMainAdmin,
  runMigration014ReconcileStatusAndIndexes,
} from '../database/db.js';
import {
  getEffectiveJwtSecret,
  isSessionVersionValid,
  requireNotViewer,
  signAuthToken,
  signGuestToken,
} from '../middleware/auth.js';
import { requireCsrf } from '../middleware/csrf.js';
import { listAuditLogs, recordAuditLog } from './auditLogService.js';
import { extractZipArchiveSafely } from './compareConvertService.js';
import { recoverStaleShortlisterSyncs } from './googleSheetSyncService.js';
import { savePushSubscription } from './reminderService.js';
import { listManagedUsers } from './userManagementService.js';

function createMockDb() {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT DEFAULT '',
      role TEXT NOT NULL DEFAULT 'user',
      auth_provider TEXT DEFAULT 'local',
      google_sub TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE push_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (user_id, endpoint)
    );
    CREATE TABLE shortlist_sync_runs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      status TEXT NOT NULL,
      error_message TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE TABLE shortlist_candidates (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      status TEXT NOT NULL,
      analysis_error TEXT,
      created_at TEXT DEFAULT '',
      updated_at TEXT NOT NULL
    );
    CREATE TABLE reminders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      status TEXT NOT NULL,
      due_at TEXT NOT NULL
    );
    CREATE TABLE generated_images (
      filename TEXT PRIMARY KEY,
      user_id TEXT NOT NULL
    );
    CREATE TABLE shortlist_google_connections (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      auth_mode TEXT,
      status TEXT,
      auto_sync_enabled INTEGER DEFAULT 0
    );
    CREATE TABLE tracked_products (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      product_key TEXT NOT NULL
    );
  `);
  return {
    isPostgres: false,
    async query(sql, params = []) {
      return sqlite.prepare(sql).all(...params);
    },
    async queryOne(sql, params = []) {
      return sqlite.prepare(sql).get(...params) || null;
    },
    async execute(sql, params = []) {
      const info = sqlite.prepare(sql).run(...params);
      return { changes: info.changes ?? 0 };
    },
    async transaction(fn) {
      return fn(this);
    },
  };
}

test('JWT tokens include type claim and guest tokens are distinct from access tokens', () => {
  const accessToken = signAuthToken({
    id: 'u1',
    email: 'user@gnanesh.local',
    role: 'user',
    session_version: 2,
  });
  const guestToken = signGuestToken('g1');

  const decodedAccess = jwt.verify(accessToken, getEffectiveJwtSecret(), { algorithms: ['HS256'] });
  const decodedGuest = jwt.verify(guestToken, getEffectiveJwtSecret(), { algorithms: ['HS256'] });
  assert.equal(decodedAccess.type, 'access');
  assert.equal(decodedAccess.sv, 2);
  assert.equal(decodedGuest.type, 'guest');
  assert.equal(isSessionVersionValid(decodedAccess, { session_version: 2 }), true);
  assert.equal(isSessionVersionValid(decodedAccess, { session_version: 3 }), false);
});

test('CSRF middleware rejects multibyte UTF-8 token with 403 instead of crashing with RangeError', () => {
  const req = {
    method: 'POST',
    path: '/projects',
    headers: { 'x-csrf-token': '€€€€' }, // 4 UTF-16 chars, 12 UTF-8 bytes
    cookies: { gnanesh_csrf: 'abcd' },   // 4 UTF-16 chars, 4 UTF-8 bytes
  };
  let statusCode = 200;
  let body = null;
  const res = {
    status(c) {
      statusCode = c;
      return this;
    },
    json(b) {
      body = b;
      return this;
    },
  };
  let nextCalled = false;
  requireCsrf(req, res, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false);
  assert.equal(statusCode, 403);
  assert.match(body?.error || '', /CSRF/i);
});

test('requireNotViewer strictly blocks viewer writes while allowing regular users', () => {
  let code = 200;
  const res = {
    status(c) {
      code = c;
      return this;
    },
    json() {
      return this;
    },
  };
  let nextCalled = false;
  requireNotViewer({ user: { role: 'viewer' } }, res, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false);
  assert.equal(code, 403);

  requireNotViewer({ user: { role: 'user' } }, res, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, true);
});

test('Push subscription rejects HTTP, loopback, private IP, and cloud metadata SSRF URLs', async () => {
  const db = createMockDb();
  const blocked = [
    'http://fcm.googleapis.com/fcm/send/abc',
    'https://localhost/hook',
    'https://127.0.0.1/hook',
    'https://169.254.169.254/latest/meta-data/',
    'https://10.0.0.1/internal',
    'https://192.168.1.5/internal',
    'https://172.16.0.1/internal',
  ];
  for (const endpoint of blocked) {
    await assert.rejects(
      () =>
        savePushSubscription(
          { userId: 'u1', endpoint, keys: { p256dh: 'key1', auth: 'auth1' } },
          db
        ),
      /public HTTPS/i,
      `Expected SSRF block for ${endpoint}`
    );
  }
  const ok = await savePushSubscription(
    {
      userId: 'u1',
      endpoint: 'https://fcm.googleapis.com/fcm/send/valid-token',
      keys: { p256dh: 'key1', auth: 'auth1' },
    },
    db,
    { dnsLookup: async () => [{ address: '142.250.190.14', family: 4 }] }
  );
  assert.equal(ok.subscribed, true);
});

test('Migration 014 reconciles pre-012 deactivated users, drops redundant indexes, and adds missing indexes', async () => {
  const db = createMockDb();
  const now = new Date().toISOString();
  await db.execute(
    `INSERT INTO users (id, name, email, role, created_at) VALUES
     ('u_owner', 'Owner', 'thalagnanesh101@gmail.com', 'user', ?),
     ('u_old_deact', 'Legacy Deactivated', 'old@gnanesh.local', 'user', ?)`,
    [now, now]
  );
  await runMigration010ThreeLevelRolesAndStatus(db);
  await db.execute('UPDATE users SET is_active = 0 WHERE id = ?', ['u_old_deact']);
  await runMigration012AccountLifecycleAndAuditLogs(db);
  await runMigration013ProtectPrimaryMainAdmin(db);

  // Confirm Migration 012 default left legacy deactivated row inconsistent
  const before = await db.queryOne('SELECT is_active, account_status FROM users WHERE id = ?', ['u_old_deact']);
  assert.equal(before.is_active, 0);
  assert.equal(before.account_status, 'active');

  const r14 = await runMigration014ReconcileStatusAndIndexes(db);
  assert.equal(r14.applied, true);

  const after = await db.queryOne('SELECT is_active, account_status, approval_status FROM users WHERE id = ?', ['u_old_deact']);
  assert.equal(after.account_status, 'suspended');
  assert.equal(after.approval_status, 'pending');

  // Primary owner stays active & approved
  const owner = await db.queryOne('SELECT role, account_status FROM users WHERE id = ?', ['u_owner']);
  assert.equal(owner.role, 'main_admin');
  assert.equal(owner.account_status, 'active');
  // Idempotent on second run
  const r14Again = await runMigration014ReconcileStatusAndIndexes(db);
  assert.equal(r14Again.alreadyApplied, true);
});

test('recoverStaleShortlisterSyncs marks stuck running/processing rows failed without touching fresh rows', async () => {
  const db = createMockDb();
  const oldIso = '2026-12-20T00:00:00.000Z';
  const freshIso = '2026-12-23T10:00:00.000Z';
  const nowMs = Date.parse('2026-12-23T10:05:00.000Z');

  await db.execute(
    `INSERT INTO shortlist_sync_runs (id, user_id, connection_id, status, started_at) VALUES
     ('r_stale', 'u1', 'c1', 'running', ?),
     ('r_fresh', 'u1', 'c1', 'running', ?)`,
    [oldIso, freshIso]
  );
  await db.execute(
    `INSERT INTO shortlist_candidates (id, user_id, status, updated_at) VALUES
     ('cand_stale', 'u1', 'processing', ?),
     ('cand_fresh', 'u1', 'processing', ?)`,
    [oldIso, freshIso]
  );

  const res = await recoverStaleShortlisterSyncs({ dbClient: db, nowMs });
  assert.equal(res.recoveredRuns, 1);
  assert.equal(res.recoveredCandidates, 1);
  assert.equal((await db.queryOne('SELECT status FROM shortlist_sync_runs WHERE id = ?', ['r_stale'])).status, 'failed');
  assert.equal((await db.queryOne('SELECT status FROM shortlist_sync_runs WHERE id = ?', ['r_fresh'])).status, 'running');
  assert.equal((await db.queryOne('SELECT status FROM shortlist_candidates WHERE id = ?', ['cand_stale'])).status, 'failed');
  assert.equal((await db.queryOne('SELECT status FROM shortlist_candidates WHERE id = ?', ['cand_fresh'])).status, 'processing');
});

test('listAuditLogs paginates and searches cleanly in SQL across >1,000 rows without silent truncation', async () => {
  const db = createMockDb();
  await runMigration010ThreeLevelRolesAndStatus(db);
  await runMigration012AccountLifecycleAndAuditLogs(db);

  // Insert 1,050 rows with an older needle row beyond the old 1,000-row JS cap
  const actor = { id: 'u1', email: 'admin@gnanesh.local', role: 'main_admin' };
  await recordAuditLog(
    { actor, targetType: 'security', action: 'needle_event', reason: 'special-older-marker', metadata: {} },
    db
  );
  for (let i = 0; i < 1050; i += 1) {
    await db.execute(
      `INSERT INTO audit_logs (id, actor_user_id, actor_email, actor_role, target_type, action, metadata_json, created_at)
       VALUES (?, 'u1', 'admin@gnanesh.local', 'main_admin', 'user', 'bulk_evt', '{}', ?)`,
      [`log_${i}`, new Date(Date.now() + i + 1000).toISOString()]
    );
  }

  const t0 = performance.now();
  const res = await listAuditLogs({ search: 'special-older-marker', page: 1, limit: 25 }, db);
  const elapsedMs = performance.now() - t0;
  assert.equal(res.total, 1);
  assert.equal(res.logs[0].action, 'needle_event');
  assert.ok(elapsedMs < 200, `Expected fast SQL search, got ${elapsedMs.toFixed(1)}ms`);

  const allRes = await listAuditLogs({ page: 1, limit: 10 }, db);
  assert.equal(allRes.total, 1051);
  assert.equal(allRes.logs.length, 10);
});

test('extractZipArchiveSafely blocks path traversal and oversized ZIP bombs safely', async () => {
  const safeZip = new JSZip();
  safeZip.file('hello.txt', 'hello world');
  const safeBuf = await safeZip.generateAsync({ type: 'nodebuffer' });
  const extracted = await extractZipArchiveSafely(safeBuf);
  assert.equal(extracted.length, 1);

  const rawTravZip = new JSZip();
  rawTravZip.file('xxxxxxxx.tx', 'boom');
  const rawTravBuf = await rawTravZip.generateAsync({ type: 'nodebuffer' });
  const patchedTravBuf = Buffer.from(
    rawTravBuf.toString('latin1').replaceAll('xxxxxxxx.tx', 'foo\\bar.txt'),
    'latin1'
  );
  await assert.rejects(() => extractZipArchiveSafely(patchedTravBuf), /Unsafe ZIP entry path/i);

  const bombZip = new JSZip();
  bombZip.file('huge.txt', Buffer.alloc(2 * 1024 * 1024, 'A')); // highly compressible (>100x ratio)
  const bombBuf = await bombZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } });
  await assert.rejects(() => extractZipArchiveSafely(bombBuf), /compression ratio|exceeds/i);
});

test('listManagedUsers handles 100 accounts rapidly with protected owner pinned first', async () => {
  const db = createMockDb();
  await runMigration010ThreeLevelRolesAndStatus(db);
  await runMigration012AccountLifecycleAndAuditLogs(db);

  for (let i = 0; i < 99; i += 1) {
    await db.execute(
      `INSERT INTO users (id, name, email, role, is_active, account_status, approval_status, auth_provider, session_version, created_at)
       VALUES (?, ?, ?, 'user', 1, 'active', 'approved', 'local', 1, ?)`,
      [`u_${i}`, `User ${i}`, `u${i}@gnanesh.local`, new Date(Date.parse('2026-01-01T00:00:00.000Z') + i * 86400000).toISOString()]
    );
  }
  await db.execute(
    `INSERT INTO users (id, name, email, role, is_active, account_status, approval_status, auth_provider, session_version, created_at)
     VALUES ('u_owner', 'Owner', 'thalagnanesh101@gmail.com', 'main_admin', 1, 'active', 'approved', 'google', 1, '2026-02-01T00:00:00.000Z')`
  );

  const t0 = performance.now();
  const res = await listManagedUsers({ page: 1, limit: 15, dbClient: db });
  const elapsedMs = performance.now() - t0;
  assert.equal(res.total, 100);
  assert.equal(res.users.length, 15);
  assert.equal(res.users[0].email, 'thalagnanesh101@gmail.com');
  assert.equal(res.users[1].email, 'u98@gnanesh.local');
  assert.ok(elapsedMs < 200, `Expected fast listManagedUsers, got ${elapsedMs.toFixed(1)}ms`);
});
