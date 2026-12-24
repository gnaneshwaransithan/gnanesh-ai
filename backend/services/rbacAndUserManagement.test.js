import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import ExcelJS from 'exceljs';
import express from 'express';
import {
  runMigration010ThreeLevelRolesAndStatus,
  runMigration012AccountLifecycleAndAuditLogs,
  runMigration013ProtectPrimaryMainAdmin,
} from '../database/db.js';
import {
  SEVEN_DAYS_MS,
  evaluateAccountAccess,
  isSessionVersionValid,
  requireAdmin,
  requireMainAdmin,
  requireNotViewer,
  requirePrimaryMainAdmin,
  signAuthToken,
} from '../middleware/auth.js';
import {
  approveManagedUser,
  banManagedUser,
  createManagedUser,
  deleteManagedUser,
  listManagedUsers,
  rejectManagedUser,
  restoreManagedUser,
  suspendManagedUser,
  updateManagedUserEmail,
  updateManagedUserRole,
  updateManagedUserStatus,
} from './userManagementService.js';
import { listAuditLogs, recordAuditLog } from './auditLogService.js';
import {
  createShortlistJob,
  deleteShortlistCandidate,
  exportCandidatesExcelBuffer,
  listShortlistCandidates,
} from './resumeShortlisterService.js';
import {
  deleteCandidateHandler,
  exportCandidatesExcelHandler,
  getAdminOverviewHandler,
  reconnectCentralizedGoogleFormHandler,
  listCandidatesHandler,
  updateDecisionHandler,
} from '../controllers/resumeShortlisterController.js';

function createMemoryDb() {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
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
    CREATE TABLE shortlist_jobs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      required_skills_json TEXT DEFAULT '[]',
      experience_requirement TEXT DEFAULT '',
      shortlist_threshold INTEGER NOT NULL DEFAULT 75,
      sheet_webhook_url TEXT DEFAULT '',
      public_apply_slug TEXT,
      public_apply_enabled INTEGER NOT NULL DEFAULT 0,
      public_apply_updated_at TEXT,
      public_position_options_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE shortlist_candidates (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      full_name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      experience_label TEXT,
      applied_position TEXT,
      submitted_skills_json TEXT,
      portfolio_url TEXT,
      resume_filename TEXT,
      resume_storage_path TEXT,
      resume_sha256 TEXT,
      resume_size_bytes INTEGER DEFAULT 0,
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
      recruiter_notes TEXT DEFAULT '',
      verified_outcome TEXT,
      sheet_sync_status TEXT DEFAULT 'local',
      source TEXT DEFAULT 'manual_pdf',
      source_connection_id TEXT,
      source_row_key TEXT,
      applied_at TEXT,
      drive_file_id TEXT,
      analyzed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  return {
    isPostgres: false,
    sqlite,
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

test('Migration 010 and 012 backfill safely, promote primary Main Admin, create audit_logs, and are idempotent', async () => {
  const db = createMemoryDb();
  const now = new Date().toISOString();
  await db.execute(
    `INSERT INTO users (id, name, email, role, created_at) VALUES
     ('u1', 'Owner', 'thalagnanesh101@gmail.com', 'user', ?),
     ('u2', 'Existing User', 'existing@gnanesh.local', 'user', ?)`,
    [now, now]
  );

  const r10 = await runMigration010ThreeLevelRolesAndStatus(db);
  assert.equal(r10.applied, true);
  const r12 = await runMigration012AccountLifecycleAndAuditLogs(db);
  assert.equal(r12.applied, true);
  const r12Again = await runMigration012AccountLifecycleAndAuditLogs(db);
  assert.equal(r12Again.alreadyApplied, true);

  const owner = await db.queryOne('SELECT role, is_active, account_status, approval_status FROM users WHERE id = ?', ['u1']);
  assert.equal(owner.role, 'main_admin');
  assert.equal(owner.is_active, 1);
  assert.equal(owner.account_status, 'active');
  assert.equal(owner.approval_status, 'approved');

  const existing = await db.queryOne('SELECT role, is_active, account_status, approval_status FROM users WHERE id = ?', ['u2']);
  assert.equal(existing.role, 'user');
  assert.equal(existing.is_active, 1);
  assert.equal(existing.account_status, 'active');
  assert.equal(existing.approval_status, 'approved');
});

test('Full 4-role lifecycle: multiple Main Admins, last-Main-Admin protection, approval, 7-day suspension expiry, permanent ban, delete, and audit sanitization', async () => {
  const db = createMemoryDb();
  await runMigration010ThreeLevelRolesAndStatus(db);
  await runMigration012AccountLifecycleAndAuditLogs(db);

  const actorMain = { id: 'm1', email: 'thalagnanesh101@gmail.com', role: 'main_admin' };
  const ownerId = 'm_owner_1';
  await db.execute(
    `INSERT INTO users (id, name, email, role, is_active, account_status, approval_status, auth_provider, session_version, created_at)
     VALUES (?, 'Primary Owner', 'thalagnanesh101@gmail.com', 'main_admin', 1, 'active', 'approved', 'google', 1, ?)`,
    [ownerId, new Date().toISOString()]
  );
  const main1 = (await listManagedUsers({ dbClient: db })).users.find((u) => u.id === ownerId);
  assert.equal(main1.role, 'main_admin');
  assert.equal(main1.isProtectedOwner, true);

  // Install DB trigger protection (Migration 013)
  const r13 = await runMigration013ProtectPrimaryMainAdmin(db);
  assert.equal(r13.applied, true);

  // Primary Main Admin CANNOT be demoted, email-changed, deactivated, suspended, banned, deleted, or session-revoked
  await assert.rejects(() => updateManagedUserRole(main1.id, 'admin', { actor: main1, dbClient: db }), /protected primary Main Admin/i);
  await assert.rejects(() => updateManagedUserEmail(main1.id, 'hacker@example.com', { actor: main1, dbClient: db }), /protected primary Main Admin/i);
  await assert.rejects(() => updateManagedUserStatus(main1.id, false, { actor: main1, dbClient: db }), /protected primary Main Admin/i);
  await assert.rejects(() => suspendManagedUser(main1.id, {}, { actor: main1, dbClient: db }), /protected primary Main Admin/i);
  await assert.rejects(() => banManagedUser(main1.id, {}, { actor: main1, dbClient: db }), /protected primary Main Admin/i);
  await assert.rejects(() => rejectManagedUser(main1.id, {}, { actor: main1, dbClient: db }), /protected primary Main Admin/i);
  await assert.rejects(() => restoreManagedUser(main1.id, {}, { actor: main1, dbClient: db }), /protected primary Main Admin/i);
  await assert.rejects(() => deleteManagedUser(main1.id, {}, { actor: main1, dbClient: db }), /protected primary Main Admin/i);

  // Direct SQL trigger also blocks tampering on thalagnanesh101@gmail.com
  await assert.rejects(() => db.execute("UPDATE users SET role = 'user' WHERE id = ?", [ownerId]), /PROTECTED_MAIN_ADMIN/);
  await assert.rejects(() => db.execute("UPDATE users SET email = 'other@x.com' WHERE id = ?", [ownerId]), /PROTECTED_MAIN_ADMIN/);
  await assert.rejects(() => db.execute("UPDATE users SET is_active = 0 WHERE id = ?", [ownerId]), /PROTECTED_MAIN_ADMIN/);
  await assert.rejects(() => db.execute("UPDATE users SET account_status = 'banned' WHERE id = ?", [ownerId]), /PROTECTED_MAIN_ADMIN/);
  await assert.rejects(() => db.execute('UPDATE users SET session_version = 99 WHERE id = ?', [ownerId]), /PROTECTED_MAIN_ADMIN/);
  await assert.rejects(() => db.execute('DELETE FROM users WHERE id = ?', [ownerId]), /PROTECTED_MAIN_ADMIN/);

  // Create second Main Admin, Admin, Viewer, and Pending User
  const main2 = await createManagedUser(
    { name: 'Backup Owner', email: 'backup-owner@gnanesh.local', role: 'main_admin' },
    { actor: main1, dbClient: db }
  );
  assert.equal(main2.role, 'main_admin');
  // Another Main Admin STILL cannot modify the protected primary Main Admin!
  await assert.rejects(() => updateManagedUserRole(main1.id, 'user', { actor: main2, dbClient: db }), /protected primary Main Admin/i);
  await assert.rejects(() => suspendManagedUser(main1.id, {}, { actor: main2, dbClient: db }), /protected primary Main Admin/i);
  await assert.rejects(() => banManagedUser(main1.id, {}, { actor: main2, dbClient: db }), /protected primary Main Admin/i);
  await assert.rejects(() => deleteManagedUser(main1.id, {}, { actor: main2, dbClient: db }), /protected primary Main Admin/i);

  // Primary Main Admin CAN demote the second Main Admin safely
  const demoted = await updateManagedUserRole(main2.id, 'admin', { actor: main1, dbClient: db });
  assert.equal(demoted.role, 'admin');

  // Admin cannot create admin or main_admin accounts
  await assert.rejects(
    () => createManagedUser({ name: 'Sneaky', email: 'sneaky@gnanesh.local', role: 'main_admin' }, { actor: demoted, dbClient: db }),
    /Admins can only create User or Viewer/i
  );
  await assert.rejects(
    () => createManagedUser({ name: 'Sneaky2', email: 'sneaky2@gnanesh.local', role: 'admin' }, { actor: demoted, dbClient: db }),
    /Admins can only create User or Viewer/i
  );
  // Admin CAN create viewer
  const viewer = await createManagedUser(
    { name: 'Audit Viewer', email: 'viewer@gnanesh.local', role: 'viewer' },
    { actor: demoted, dbClient: db }
  );
  assert.equal(viewer.role, 'viewer');

  // Pending Approval workflow
  const pending = await createManagedUser(
    { name: 'Pending Recruiter', email: 'pending@gnanesh.local', password: 'Password123!', role: 'user', status: 'pending_approval' },
    { actor: main1, dbClient: db }
  );
  const pendingRow = await db.queryOne('SELECT * FROM users WHERE id = ?', [pending.id]);
  const pendingAccess = await evaluateAccountAccess(pendingRow, { dbClient: db });
  assert.equal(pendingAccess.allowed, false);
  assert.equal(pendingAccess.code, 'PENDING_APPROVAL');

  // Approve -> Active
  const approved = await approveManagedUser(pending.id, { role: 'user' }, { actor: main1, dbClient: db });
  assert.equal(approved.accountStatus, 'active');
  assert.equal(approved.approvalStatus, 'approved');

  // 7-day suspension: verify exact expiry, session revocation, and post-expiry -> pending_approval (NO auto-login!)
  const t0 = Date.parse('2026-12-21T10:00:00.000Z');
  const preSuspendRow = await db.queryOne('SELECT * FROM users WHERE id = ?', [pending.id]);
  const preTokenPayload = { sv: Number(preSuspendRow.session_version) };

  const suspended = await suspendManagedUser(pending.id, { reason: 'Policy check' }, { actor: main1, dbClient: db, nowMs: t0 });
  assert.equal(suspended.accountStatus, 'suspended');
  assert.equal(Date.parse(suspended.suspendedUntil), t0 + SEVEN_DAYS_MS);

  const midRow = await db.queryOne('SELECT * FROM users WHERE id = ?', [pending.id]);
  assert.equal(isSessionVersionValid(preTokenPayload, midRow), false); // old token revoked!
  const midAccess = await evaluateAccountAccess(midRow, { dbClient: db, nowMs: t0 + 3 * 24 * 60 * 60 * 1000 });
  assert.equal(midAccess.allowed, false);
  assert.equal(midAccess.code, 'ACCOUNT_SUSPENDED');

  // After 7 days -> transitions to pending_approval (NOT active!)
  const expiredAccess = await evaluateAccountAccess(midRow, { dbClient: db, nowMs: t0 + SEVEN_DAYS_MS + 1000 });
  assert.equal(expiredAccess.allowed, false);
  assert.equal(expiredAccess.code, 'PENDING_APPROVAL');
  assert.equal(expiredAccess.transitionedToPending, true);

  // Permanent ban -> no auto-expiry, explicit restore required
  await banManagedUser(pending.id, { reason: 'Repeated violation' }, { actor: main1, dbClient: db });
  const bannedRow = await db.queryOne('SELECT * FROM users WHERE id = ?', [pending.id]);
  const bannedAccess = await evaluateAccountAccess(bannedRow, { dbClient: db, nowMs: t0 + 365 * 24 * 60 * 60 * 1000 });
  assert.equal(bannedAccess.allowed, false);
  assert.equal(bannedAccess.code, 'ACCOUNT_BANNED');

  const restored = await restoreManagedUser(pending.id, { reason: 'Cleared on review' }, { actor: main1, dbClient: db });
  assert.equal(restored.accountStatus, 'active');

  // Reject & Delete account safely
  const toReject = await createManagedUser(
    { name: 'Reject Me', email: 'reject@gnanesh.local', role: 'user', status: 'pending_approval' },
    { actor: main1, dbClient: db }
  );
  const rejected = await rejectManagedUser(toReject.id, { reason: 'Not authorized' }, { actor: main1, dbClient: db });
  assert.equal(rejected.accountStatus, 'rejected');

  await deleteManagedUser(toReject.id, { reason: 'Cleanup' }, { actor: main1, dbClient: db });
  const deletedRow = await db.queryOne('SELECT * FROM users WHERE id = ?', [toReject.id]);
  assert.equal(deletedRow.account_status, 'deleted');
  assert.equal(deletedRow.password_hash, '');
  assert.equal(deletedRow.google_sub, null);

  // Audit log sanitization: secrets must NEVER be stored
  await recordAuditLog(
    { actor: main1, targetType: 'system', action: 'sanitize_test', metadata: { safe: 'ok', password: 'SECRET', accessToken: 'TOK', apiKey: 'KEY' } },
    db
  );
  const logsRes = await listAuditLogs({ limit: 50 }, db);
  assert.ok(logsRes.logs.length >= 8);
  const san = logsRes.logs.find((l) => l.action === 'sanitize_test');
  assert.deepEqual(san.metadata, { safe: 'ok' });

  // Summary counts include deleted, while default list excludes deleted accounts
  const listRes = await listManagedUsers({ dbClient: db });
  assert.equal(listRes.summary.total, 5);
  assert.equal(listRes.summary.mainAdmins, 1);
  assert.equal(listRes.summary.admins, 1);
  assert.equal(listRes.summary.viewers, 1);
  assert.equal(listRes.summary.deleted, 1);
  assert.equal(listRes.users.some((u) => u.accountStatus === 'deleted'), false);
  assert.equal(listRes.total, 4);

  // Explicit deleted filter reveals deleted account for audit review
  const delOnly = await listManagedUsers({ status: 'deleted', dbClient: db });
  assert.equal(delOnly.total, 1);
  assert.equal(delOnly.users[0].email, 'reject@gnanesh.local');

  // Provider filter (google vs local) and approved filter
  const googleOnly = await listManagedUsers({ provider: 'google', dbClient: db });
  assert.ok(googleOnly.users.every((u) => u.authProvider === 'google'));
  assert.ok(googleOnly.users.some((u) => u.email === 'thalagnanesh101@gmail.com'));
  const approvedOnly = await listManagedUsers({ status: 'approved', dbClient: db });
  assert.ok(approvedOnly.users.every((u) => u.approvalStatus === 'approved' && u.accountStatus !== 'deleted'));

  // Sort by name ascending keeps protected primary Main Admin first, remaining accounts sorted by name
  const sortedByName = await listManagedUsers({ sortBy: 'name', sortDir: 'asc', dbClient: db });
  assert.equal(sortedByName.users[0].email, 'thalagnanesh101@gmail.com');
  const restNames = sortedByName.users.slice(1).map((u) => u.name);
  assert.deepEqual(restNames, [...restNames].sort((a, b) => a.localeCompare(b)));
});

test('All Accounts ordering always keeps protected primary Main Admin first and remaining accounts by created_at DESC', async () => {
  const db = createMemoryDb();
  await runMigration010ThreeLevelRolesAndStatus(db);
  await runMigration012AccountLifecycleAndAuditLogs(db);

  // Insert 7+ accounts with owner having a middle timestamp to prove pinning overrides timestamps
  await db.execute(
    `INSERT INTO users (id, name, email, role, is_active, account_status, approval_status, auth_provider, last_login_at, session_version, created_at)
     VALUES
       ('u_old1', 'Oldest Staff', 'oldest@gnanesh.local', 'user', 1, 'active', 'approved', 'google', '2026-01-05T10:00:00.000Z', 1, '2026-01-01T09:00:00.000Z'),
       ('u_old2', 'Second Staff', 'second@gnanesh.local', 'admin', 1, 'active', 'approved', 'google', '2026-03-10T10:00:00.000Z', 1, '2026-02-01T09:00:00.000Z'),
       ('u_susp', 'Suspended Older', 'susp@gnanesh.local', 'user', 0, 'suspended', 'approved', 'local', NULL, 1, '2026-03-01T09:00:00.000Z'),
       ('u_mid', 'Middle Staff', 'middle@gnanesh.local', 'viewer', 1, 'active', 'approved', 'local', '2026-12-01T10:00:00.000Z', 1, '2026-04-01T09:00:00.000Z'),
       ('u_owner', 'Gnanesh Owner', 'thalagnanesh101@gmail.com', 'main_admin', 1, 'active', 'approved', 'google', '2026-01-02T10:00:00.000Z', 1, '2026-06-01T09:00:00.000Z'),
       ('u_recent1', 'Recent One', 'recent1@gnanesh.local', 'user', 1, 'active', 'approved', 'google', '2026-07-05T10:00:00.000Z', 1, '2026-07-01T09:00:00.000Z'),
       ('u_pending', 'Pending Newbie', 'pending@gnanesh.local', 'user', 0, 'pending_approval', 'pending', 'local', NULL, 1, '2026-08-01T09:00:00.000Z')`
  );

  // Default ordering (All Accounts): protected owner first, then newest -> oldest created_at DESC
  const defaultList = await listManagedUsers({ dbClient: db });
  assert.deepEqual(
    defaultList.users.map((u) => u.email),
    [
      'thalagnanesh101@gmail.com',
      'pending@gnanesh.local',
      'recent1@gnanesh.local',
      'middle@gnanesh.local',
      'susp@gnanesh.local',
      'second@gnanesh.local',
      'oldest@gnanesh.local',
    ]
  );

  // Newly registered account automatically appears immediately below the protected Main Admin
  const ownerRow = defaultList.users[0];
  await createManagedUser(
    { name: 'Brand New User', email: 'brandnew@gnanesh.local', password: 'Password123!', role: 'user', status: 'pending_approval' },
    { actor: ownerRow, dbClient: db }
  );
  const afterRegister = await listManagedUsers({ dbClient: db });
  assert.equal(afterRegister.users[0].email, 'thalagnanesh101@gmail.com');
  assert.equal(afterRegister.users[1].email, 'brandnew@gnanesh.local');
  assert.equal(afterRegister.users[afterRegister.users.length - 1].email, 'oldest@gnanesh.local');

  // Protected owner remains FIRST regardless of sort changes
  for (const opts of [
    { sortBy: 'created_at', sortDir: 'desc' },
    { sortBy: 'created_at', sortDir: 'asc' },
    { sortBy: 'last_login_at', sortDir: 'desc' },
    { sortBy: 'last_login_at', sortDir: 'asc' },
    { sortBy: 'name', sortDir: 'asc' },
    { sortBy: 'name', sortDir: 'desc' },
  ]) {
    const res = await listManagedUsers({ ...opts, dbClient: db });
    assert.equal(res.users[0].email, 'thalagnanesh101@gmail.com', `Owner must be first for ${JSON.stringify(opts)}`);
  }

  // Explicit created_at asc keeps owner first and remaining accounts oldest -> newest
  const ascRes = await listManagedUsers({ sortBy: 'created_at', sortDir: 'asc', dbClient: db });
  assert.equal(ascRes.users[0].email, 'thalagnanesh101@gmail.com');
  assert.equal(ascRes.users[1].email, 'oldest@gnanesh.local');
  assert.equal(ascRes.users[ascRes.users.length - 1].email, 'brandnew@gnanesh.local');

  // Protected owner stays first with filters (status, provider, search)
  const activeOnly = await listManagedUsers({ status: 'active', dbClient: db });
  assert.deepEqual(
    activeOnly.users.map((u) => u.email),
    [
      'thalagnanesh101@gmail.com',
      'recent1@gnanesh.local',
      'middle@gnanesh.local',
      'second@gnanesh.local',
      'oldest@gnanesh.local',
    ]
  );
  const googleOnly = await listManagedUsers({ provider: 'google', dbClient: db });
  assert.deepEqual(
    googleOnly.users.map((u) => u.email),
    [
      'thalagnanesh101@gmail.com',
      'recent1@gnanesh.local',
      'second@gnanesh.local',
      'oldest@gnanesh.local',
    ]
  );
  const searchRes = await listManagedUsers({ search: 'gnanesh', dbClient: db });
  assert.equal(searchRes.users[0].email, 'thalagnanesh101@gmail.com');
  assert.equal(searchRes.users[1].email, 'brandnew@gnanesh.local');

  // Pagination keeps protected owner first on page 1 followed by newest accounts, oldest on last page
  const page1 = await listManagedUsers({ page: 1, limit: 3, dbClient: db });
  assert.deepEqual(
    page1.users.map((u) => u.email),
    ['thalagnanesh101@gmail.com', 'brandnew@gnanesh.local', 'pending@gnanesh.local']
  );
  const page3 = await listManagedUsers({ page: 3, limit: 3, dbClient: db });
  assert.deepEqual(
    page3.users.map((u) => u.email),
    ['second@gnanesh.local', 'oldest@gnanesh.local']
  );

  // Larger list check (20 accounts total): owner first, remaining 19 strictly descending by created_at
  for (let i = 1; i <= 12; i += 1) {
    const day = String(i).padStart(2, '0');
    await db.execute(
      `INSERT INTO users (id, name, email, role, is_active, account_status, approval_status, auth_provider, session_version, created_at)
       VALUES (?, ?, ?, 'user', 1, 'active', 'approved', 'local', 1, ?)`,
      [`u_bulk_${i}`, `Bulk User ${i}`, `bulk${day}@gnanesh.local`, `2026-09-${day}T09:00:00.000Z`]
    );
  }
  const bulkList = await listManagedUsers({ limit: 50, dbClient: db });
  assert.equal(bulkList.total, 20);
  assert.equal(bulkList.users[0].email, 'thalagnanesh101@gmail.com');
  for (let i = 1; i < bulkList.users.length - 1; i += 1) {
    assert.ok(
      new Date(bulkList.users[i].createdAt).getTime() >= new Date(bulkList.users[i + 1].createdAt).getTime(),
      `Expected created_at DESC at index ${i}`
    );
  }

  // Legacy call signature listManagedUsers(dbClient) uses the same ordering
  const legacyList = await listManagedUsers(db);
  assert.equal(legacyList[0].email, 'thalagnanesh101@gmail.com');
  assert.equal(legacyList[1].email, 'brandnew@gnanesh.local');
  assert.equal(legacyList[legacyList.length - 1].email, 'oldest@gnanesh.local');
});

test('Candidate deletion removes only target row + local PDF, leaves unrelated rows intact, logs audit, and rejects duplicates', async () => {
  const db = createMemoryDb();
  await runMigration010ThreeLevelRolesAndStatus(db);
  await runMigration012AccountLifecycleAndAuditLogs(db);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-del-test-'));
  try {
    const job = await createShortlistJob('u_main', { title: 'UI/UX', description: 'Design' }, db);
    const pdfA = path.join(tmpDir, 'cand_a.pdf');
    const pdfB = path.join(tmpDir, 'cand_b.pdf');
    fs.writeFileSync(pdfA, '%PDF-1.7 A');
    fs.writeFileSync(pdfB, '%PDF-1.7 B');

    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO shortlist_candidates (id, user_id, job_id, full_name, applied_position, source, status, match_score, resume_storage_path, created_at, updated_at)
       VALUES
         ('cand_a', 'u_main', ?, 'Alice', 'UI/UX', 'google_sheets_sync', 'shortlisted', 90, ?, ?, ?),
         ('cand_b', 'u_main', ?, 'Bob', 'Backend', 'manual_pdf', 'rejected', 35, ?, ?, ?)`,
      [job.id, pdfA, now, now, job.id, pdfB, now, now]
    );

    const res = await deleteShortlistCandidate('u_main', 'cand_a', {
      actor: { id: 'u_main', email: 'thalagnanesh101@gmail.com', role: 'main_admin' },
      includeAllUsers: true,
      dbClient: db,
      storageRoot: tmpDir,
    });
    assert.equal(res.deleted, true);
    assert.equal(res.pdfRemoved, true);
    assert.equal(fs.existsSync(pdfA), false);
    assert.equal(fs.existsSync(pdfB), true); // unrelated candidate PDF preserved!

    // Duplicate delete returns 404
    await assert.rejects(
      () => deleteShortlistCandidate('u_main', 'cand_a', { includeAllUsers: true, dbClient: db, storageRoot: tmpDir }),
      /Candidate not found/i
    );

    const remaining = await listShortlistCandidates('u_main', { includeAllUsers: true }, db);
    assert.equal(remaining.candidates.length, 1);
    assert.equal(remaining.candidates[0].id, 'cand_b');

    const audit = await listAuditLogs({ targetType: 'candidate' }, db);
    assert.equal(audit.logs.length, 1);
    assert.equal(audit.logs[0].action, 'candidate_deleted');
    assert.equal(audit.logs[0].targetId, 'cand_a');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3-level candidate visibility, manual upload isolation, and exports enforce strict RBAC', async () => {
  const db = createMemoryDb();
  const now = new Date().toISOString();
  const jobA = await createShortlistJob('u_main', { title: 'Backend', description: 'API role' }, db);
  const jobB = await createShortlistJob('u_user1', { title: 'Designer', description: 'UI role' }, db);

  await db.execute(
    `INSERT INTO shortlist_candidates (id, user_id, job_id, full_name, status, source, match_score, created_at, updated_at)
     VALUES
       ('c_gf', 'u_main', ?, 'GF Cand', 'shortlisted', 'google_sheets_sync', 90, ?, ?),
       ('c_pf', 'u_main', ?, 'PF Cand', 'in_review', 'public_form', 75, ?, ?),
       ('c_man_u1', 'u_user1', ?, 'U1 Manual', 'shortlisted', 'manual_pdf', 80, ?, ?),
       ('c_man_u2', 'u_user2', ?, 'U2 Manual', 'in_review', 'manual_pdf', 60, ?, ?)`,
    [jobA.id, now, now, jobA.id, now, now, jobB.id, now, now, jobB.id, now, now]
  );

  // Admin Excel export filtered to manual_pdf excludes Google Form & legacy rows
  const manualXlsx = await exportCandidatesExcelBuffer(
    'u_admin',
    { source: 'manual_pdf', scope: 'all', includeGoogleForm: true, includeAllUsers: true },
    db
  );
  const adminWb = new ExcelJS.Workbook();
  await adminWb.xlsx.load(manualXlsx);
  assert.deepEqual(
    adminWb.worksheets.map((w) => w.name),
    ['All Resumes', 'Shortlisted', 'Rejected', 'Failed - Errors', 'Pending - Processing']
  );
  assert.equal(adminWb.getWorksheet('All Resumes').getCell(4, 1).value, 2);
  assert.equal(adminWb.getWorksheet('All Resumes').rowCount, 8);

  // User 1 Excel export excludes GF, PF, and U2 across all 5 sheets
  const u1Xlsx = await exportCandidatesExcelBuffer(
    'u_user1',
    { source: 'all', scope: 'all', includeGoogleForm: false, includeAllUsers: false },
    db
  );
  const u1Wb = new ExcelJS.Workbook();
  await u1Wb.xlsx.load(u1Xlsx);
  const u1All = u1Wb.getWorksheet('All Resumes');
  assert.equal(u1All.getCell(4, 1).value, 1);
  assert.equal(u1All.rowCount, 7);
  assert.equal(u1All.getRow(7).getCell(1).value, 'U1 Manual');
  assert.equal(u1Wb.getWorksheet('Shortlisted').getCell(3, 1).value, 'DESIGNER — 1 CANDIDATE');
});

test('All Candidates combines Google Form variants, manual PDF, and legacy rows without duplicates or hiding failed rows', async () => {
  const db = createMemoryDb();
  const job = await createShortlistJob('u_main', { title: 'Support', description: 'Customer support' }, db);
  await db.execute(
    `INSERT INTO shortlist_candidates (id, user_id, job_id, full_name, status, source, match_score, created_at, updated_at)
     VALUES
       ('c_gs_sync', 'u_main', ?, 'GS Sync', 'shortlisted', 'google_sheets_sync', 94, '2026-12-21T07:00:00Z', '2026-12-21T07:00:00Z'),
       ('c_gs_alt', 'u_main', ?, 'GS Variant', 'in_review', 'google_sheets_import', 70, '2026-12-21T06:00:00Z', '2026-12-21T06:00:00Z'),
       ('c_gs_fail', 'u_main', ?, 'GS Scanned Failed', 'failed', 'google_sheets_sync', NULL, '2026-12-21T05:00:00Z', '2026-12-21T05:00:00Z'),
       ('c_manual_u1', 'u_user1', ?, 'U1 Manual', 'shortlisted', 'manual_pdf', 86, '2026-12-20T05:00:00Z', '2026-12-20T05:00:00Z'),
       ('c_manual_main', 'u_main', ?, 'Main Manual', 'shortlisted', 'manual_pdf', 92, '2026-12-19T05:00:00Z', '2026-12-19T05:00:00Z'),
       ('c_legacy', 'u_main', ?, 'Legacy Form', 'rejected', 'public_form', 40, '2026-12-18T05:00:00Z', '2026-12-18T05:00:00Z')`,
    [job.id, job.id, job.id, job.id, job.id, job.id]
  );

  // Admin All Candidates (source: 'all', ' ALL ', or omitted) returns all 6 unique candidates incl. failed/unscored
  for (const src of ['all', ' ALL ', undefined, '']) {
    const res = await listShortlistCandidates(
      'u_main',
      { source: src, minScore: 0, includeGoogleForm: true, includeAllUsers: true },
      db
    );
    assert.equal(res.candidates.length, 6);
    assert.equal(new Set(res.candidates.map((c) => c.id)).size, 6);
    assert.equal(res.stats.totalApplicants, 6);
    assert.equal(res.candidates.some((c) => c.id === 'c_gs_fail' && c.matchScore === null), true);
    assert.equal(res.candidates.some((c) => c.id === 'c_manual_u1'), true);
    assert.equal(res.candidates.some((c) => c.id === 'c_gs_sync'), true);
    assert.equal(res.candidates.some((c) => c.id === 'c_gs_alt'), true);
    assert.equal(res.candidates.some((c) => c.id === 'c_legacy'), true);
  }

  // Google Form tab includes only google_sheets* variants (incl. failed Google Form row)
  const gfOnly = await listShortlistCandidates(
    'u_main',
    { source: 'google_sheets', includeGoogleForm: true, includeAllUsers: true },
    db
  );
  assert.deepEqual(
    gfOnly.candidates.map((c) => c.id),
    ['c_gs_sync', 'c_gs_alt', 'c_gs_fail']
  );

  // Manual Uploads tab includes only manual_pdf rows
  const manualOnly = await listShortlistCandidates(
    'u_main',
    { source: 'manual_pdf', includeGoogleForm: true, includeAllUsers: true },
    db
  );
  assert.deepEqual(
    manualOnly.candidates.map((c) => c.id),
    ['c_manual_u1', 'c_manual_main']
  );

  // Normal user passing source: 'all' still sees ONLY their own manual_pdf candidate
  const userScoped = await listShortlistCandidates(
    'u_user1',
    { source: 'all', includeGoogleForm: false, includeAllUsers: false },
    db
  );
  assert.deepEqual(
    userScoped.candidates.map((c) => c.id),
    ['c_manual_u1']
  );
});

test('HTTP RBAC middleware blocks unauthorized roles for admin, viewer, and candidate delete', async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const role = req.headers['x-test-role'] || 'user';
    const email = req.headers['x-test-email'] || (role === 'main_admin' ? 'other-main@gnanesh.local' : `${role}@gnanesh.local`);
    req.user = { id: `id_${role}`, email, role };
    next();
  });
  app.get('/admin/overview', requirePrimaryMainAdmin, getAdminOverviewHandler);
  app.post('/shortlister/google-form/reconnect', requirePrimaryMainAdmin, reconnectCentralizedGoogleFormHandler);
  app.get('/admin-check', requireAdmin, (_req, res) => res.json({ ok: true }));
  app.post('/mutate-check', requireNotViewer, (_req, res) => res.json({ ok: true }));
  app.delete('/shortlister/candidates/:id', requirePrimaryMainAdmin, deleteCandidateHandler);
  app.patch('/shortlister/candidates/:id/decision', requireNotViewer, updateDecisionHandler);
  app.get('/shortlister/candidates', listCandidatesHandler);
  app.get('/shortlister/export.xlsx', exportCandidatesExcelHandler);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Non-primary roles (including OTHER Main Admin!) blocked from Primary Main Admin routes & candidate delete
    assert.equal((await fetch(`${base}/admin/overview`, { headers: { 'x-test-role': 'main_admin', 'x-test-email': 'other-main@gnanesh.local' } })).status, 403);
    assert.equal((await fetch(`${base}/admin/overview`, { headers: { 'x-test-role': 'admin' } })).status, 403);
    assert.equal((await fetch(`${base}/admin/overview`, { headers: { 'x-test-role': 'viewer' } })).status, 403);
    assert.equal((await fetch(`${base}/admin/overview`, { headers: { 'x-test-role': 'user' } })).status, 403);
    assert.equal((await fetch(`${base}/shortlister/google-form/reconnect`, { method: 'POST', headers: { 'x-test-role': 'admin' } })).status, 403);
    assert.equal((await fetch(`${base}/shortlister/google-form/reconnect`, { method: 'POST', headers: { 'x-test-role': 'user' } })).status, 403);
    assert.equal((await fetch(`${base}/shortlister/google-form/reconnect`, { method: 'POST', headers: { 'x-test-role': 'viewer' } })).status, 403);
    assert.equal((await fetch(`${base}/shortlister/candidates/c1`, { method: 'DELETE', headers: { 'x-test-role': 'main_admin', 'x-test-email': 'other-main@gnanesh.local' } })).status, 403);
    assert.equal((await fetch(`${base}/shortlister/candidates/c1`, { method: 'DELETE', headers: { 'x-test-role': 'admin' } })).status, 403);
    assert.equal((await fetch(`${base}/shortlister/candidates/c1`, { method: 'DELETE', headers: { 'x-test-role': 'viewer' } })).status, 403);
    assert.equal((await fetch(`${base}/shortlister/candidates/c1`, { method: 'DELETE', headers: { 'x-test-role': 'user' } })).status, 403);

    // Viewer blocked from ALL mutations AND from Google Form / Legacy Form candidates & exports
    assert.equal((await fetch(`${base}/mutate-check`, { method: 'POST', headers: { 'x-test-role': 'viewer' } })).status, 403);
    assert.equal((await fetch(`${base}/shortlister/candidates/c1/decision`, { method: 'PATCH', headers: { 'x-test-role': 'viewer' } })).status, 403);
    assert.equal((await fetch(`${base}/shortlister/candidates?source=google_sheets`, { headers: { 'x-test-role': 'viewer' } })).status, 403);
    assert.equal((await fetch(`${base}/shortlister/export.xlsx?source=google_sheets`, { headers: { 'x-test-role': 'viewer' } })).status, 403);

    // User blocked from Google Form / Legacy Form exports & lists
    assert.equal((await fetch(`${base}/shortlister/candidates?source=google_sheets`, { headers: { 'x-test-role': 'user' } })).status, 403);
    assert.equal((await fetch(`${base}/shortlister/export.xlsx?source=google_sheets`, { headers: { 'x-test-role': 'user' } })).status, 403);
    assert.equal((await fetch(`${base}/shortlister/export.xlsx?source=public_form`, { headers: { 'x-test-role': 'user' } })).status, 403);

    // Admin allowed admin-check and mutate-check
    assert.equal((await fetch(`${base}/admin-check`, { headers: { 'x-test-role': 'admin' } })).status, 200);
    assert.equal((await fetch(`${base}/mutate-check`, { method: 'POST', headers: { 'x-test-role': 'admin' } })).status, 200);
    assert.equal((await fetch(`${base}/mutate-check`, { method: 'POST', headers: { 'x-test-role': 'user' } })).status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
