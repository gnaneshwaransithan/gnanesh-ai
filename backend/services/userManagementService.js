import crypto from 'node:crypto';
import db from '../database/db.js';
import {
  ACCOUNT_ROLES,
  PROTECTED_MAIN_ADMIN_EMAIL,
  SEVEN_DAYS_MS,
  USER_SAFE_COLUMNS,
  evaluateAccountAccess,
  formatRemainingDuration,
  hashPassword,
  isProtectedMainAdminEmail,
  isProtectedMainAdminUser,
} from '../middleware/auth.js';
import { recordAuditLog } from './auditLogService.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const VALID_ROLE_SET = new Set(ACCOUNT_ROLES);
const ADMIN_CREATABLE_ROLES = new Set(['user', 'viewer']);
const VALID_INITIAL_STATUSES = new Set(['active', 'pending_approval']);

function sanitizeEmail(val) {
  return String(val || '').trim().toLowerCase();
}

function getEffectiveStatus(row) {
  const raw = String(row?.account_status || '').trim().toLowerCase();
  if (raw) return raw;
  return Number(row?.is_active ?? 1) === 0 ? 'suspended' : 'active';
}

function mapUserRow(row, nowMs = Date.now()) {
  if (!row) return null;
  const role = VALID_ROLE_SET.has(row.role) ? row.role : 'user';
  const accountStatus = getEffectiveStatus(row);
  const approvalStatus =
    row.approval_status ||
    (accountStatus === 'pending_approval'
      ? 'pending'
      : accountStatus === 'rejected'
        ? 'rejected'
        : 'approved');
  const untilMs = row.suspended_until ? new Date(row.suspended_until).getTime() : NaN;
  const suspensionRemaining =
    accountStatus === 'suspended' && Number.isFinite(untilMs) && untilMs > nowMs
      ? formatRemainingDuration(untilMs - nowMs)
      : null;

  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role,
    isActive: accountStatus === 'active' && Number(row.is_active ?? 1) !== 0,
    accountStatus,
    approvalStatus,
    approvedBy: row.approved_by || null,
    approvedAt: row.approved_at || null,
    rejectedBy: row.rejected_by || null,
    rejectedAt: row.rejected_at || null,
    statusReason: row.status_reason || null,
    suspendedAt: row.suspended_at || null,
    suspendedUntil: row.suspended_until || null,
    suspensionRemaining,
    bannedAt: row.banned_at || null,
    bannedBy: row.banned_by || null,
    deletedAt: row.deleted_at || null,
    deletedBy: row.deleted_by || null,
    lastLoginAt: row.last_login_at || null,
    lastActivityAt: row.last_activity_at || null,
    authProvider: row.auth_provider || 'local',
    isMainAdmin: role === 'main_admin',
    isProtectedOwner: isProtectedMainAdminEmail(row.email),
    createdAt: row.created_at,
  };
}

async function countActiveMainAdmins(dbClient = db) {
  const rows = await dbClient.query(
    `SELECT id FROM users
     WHERE role = 'main_admin'
       AND COALESCE(account_status, CASE WHEN COALESCE(is_active, 1) = 0 THEN 'suspended' ELSE 'active' END) = 'active'
       AND COALESCE(is_active, 1) != 0`
  );
  return (rows || []).length;
}

async function assertNotProtectedMainAdmin(target, actionVerb, actor = null, dbClient = db) {
  if (!isProtectedMainAdminUser(target)) return;
  await recordAuditLog(
    {
      actor: actor || { id: null, email: 'unknown', role: 'unknown' },
      targetType: 'user',
      targetId: target.id,
      targetLabel: target.email,
      action: 'protected_main_admin_blocked',
      reason: `Blocked attempt to ${actionVerb} the permanent primary Main Admin account.`,
      metadata: { attemptedAction: actionVerb },
    },
    dbClient
  ).catch(() => {});
  const err = new Error(
    `Cannot ${actionVerb} the permanent protected primary Main Admin account.`
  );
  err.status = 403;
  err.code = 'PROTECTED_MAIN_ADMIN';
  throw err;
}

async function assertNotLastActiveMainAdmin(target, actionVerb, dbClient = db) {
  const targetStatus = getEffectiveStatus(target);
  if (target.role !== 'main_admin' || targetStatus !== 'active') return;
  const remaining = await countActiveMainAdmins(dbClient);
  if (remaining <= 1) {
    const err = new Error(`Cannot ${actionVerb} the last active Main Admin account.`);
    err.status = 409;
    err.code = 'LAST_MAIN_ADMIN';
    throw err;
  }
}

async function loadUserById(targetUserId, dbClient = db) {
  const cleanId = String(targetUserId || '').trim();
  if (!cleanId) return null;
  return dbClient.queryOne(`SELECT ${USER_SAFE_COLUMNS} FROM users WHERE id = ?`, [cleanId]);
}

function buildSummaryCounts(mappedUsers = []) {
  const summary = {
    total: mappedUsers.length,
    mainAdmins: 0,
    admins: 0,
    users: 0,
    viewers: 0,
    pendingApproval: 0,
    active: 0,
    suspended: 0,
    banned: 0,
    rejected: 0,
    deleted: 0,
  };
  for (const u of mappedUsers) {
    if (u.role === 'main_admin') summary.mainAdmins += 1;
    else if (u.role === 'admin') summary.admins += 1;
    else if (u.role === 'viewer') summary.viewers += 1;
    else summary.users += 1;

    if (u.accountStatus === 'pending_approval') summary.pendingApproval += 1;
    else if (u.accountStatus === 'active') summary.active += 1;
    else if (u.accountStatus === 'suspended') summary.suspended += 1;
    else if (u.accountStatus === 'banned') summary.banned += 1;
    else if (u.accountStatus === 'rejected') summary.rejected += 1;
    else if (u.accountStatus === 'deleted') summary.deleted += 1;
  }
  return summary;
}

function parseTimestampMs(value) {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

const DEFAULT_USERS_ORDER_SQL = `
  SELECT ${USER_SAFE_COLUMNS} FROM users
  ORDER BY
    CASE WHEN LOWER(email) = ? THEN 0 ELSE 1 END ASC,
    created_at DESC,
    LOWER(email) ASC,
    id ASC
`;

export async function listManagedUsers(
  {
    search = '',
    role = 'all',
    status = 'all',
    provider = 'all',
    sortBy = 'created_at',
    sortDir = 'desc',
    includeDeleted = false,
    page = 1,
    limit = 50,
    dbClient = db,
    nowMs = Date.now(),
  } = {}
) {
  // Support legacy call signature listManagedUsers(dbClient)
  if (typeof arguments[0]?.query === 'function') {
    const legacyDb = arguments[0];
    const rows = await legacyDb.query(DEFAULT_USERS_ORDER_SQL, [PROTECTED_MAIN_ADMIN_EMAIL]);
    return (rows || []).map((r) => mapUserRow(r));
  }

  let rows = await dbClient.query(DEFAULT_USERS_ORDER_SQL, [PROTECTED_MAIN_ADMIN_EMAIL]);

  // Auto-transition any expired 7-day suspensions to pending_approval (never auto-activating!)
  let expiredAny = false;
  for (const r of rows || []) {
    if (getEffectiveStatus(r) === 'suspended' && r.suspended_until) {
      const check = await evaluateAccountAccess(r, { dbClient, nowMs });
      if (check.transitionedToPending) expiredAny = true;
    }
  }
  if (expiredAny) {
    rows = await dbClient.query(DEFAULT_USERS_ORDER_SQL, [PROTECTED_MAIN_ADMIN_EMAIL]);
  }

  const allMapped = (rows || []).map((r) => mapUserRow(r, nowMs));
  const summary = buildSummaryCounts(allMapped);

  const q = String(search || '').trim().toLowerCase();
  const rFilter = String(role || 'all').trim().toLowerCase();
  const sFilter = String(status || 'all').trim().toLowerCase();
  const pFilter = String(provider || 'all').trim().toLowerCase();

  const filtered = allMapped.filter((u) => {
    // Exclude deleted accounts from default views unless explicitly viewing Deleted
    if (sFilter !== 'deleted' && !includeDeleted && u.accountStatus === 'deleted') {
      return false;
    }
    if (rFilter && rFilter !== 'all' && u.role !== rFilter) return false;
    if (sFilter && sFilter !== 'all') {
      if (sFilter === 'approved') {
        if (u.approvalStatus !== 'approved' || u.accountStatus === 'deleted') return false;
      } else if (u.accountStatus !== sFilter) {
        return false;
      }
    }
    if (pFilter && pFilter !== 'all' && String(u.authProvider || 'local').toLowerCase() !== pFilter) {
      return false;
    }
    if (q) {
      const hay = [u.name, u.email, u.role, u.accountStatus, u.authProvider].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const dir = String(sortDir || 'desc').toLowerCase() === 'asc' ? 1 : -1;
  const sortKey = String(sortBy || 'created_at').toLowerCase();
  filtered.sort((a, b) => {
    // Always pin the protected primary Main Admin account first regardless of filters or sorting
    const aOwner = isProtectedMainAdminEmail(a.email) ? 0 : 1;
    const bOwner = isProtectedMainAdminEmail(b.email) ? 0 : 1;
    if (aOwner !== bOwner) return aOwner - bOwner;

    if (sortKey === 'last_login_at') {
      const ta = a.lastLoginAt ? new Date(a.lastLoginAt).getTime() : 0;
      const tb = b.lastLoginAt ? new Date(b.lastLoginAt).getTime() : 0;
      if (ta !== tb) return (ta - tb) * dir;
    } else if (sortKey === 'name') {
      const cmp = String(a.name || '').localeCompare(String(b.name || ''));
      if (cmp !== 0) return cmp * dir;
    } else {
      const ta = parseTimestampMs(a.createdAt);
      const tb = parseTimestampMs(b.createdAt);
      if (ta !== tb) {
        if (ta === null) return 1;
        if (tb === null) return -1;
        return (ta - tb) * dir;
      }
    }
    const emailCmp = String(a.email || '').toLowerCase().localeCompare(String(b.email || '').toLowerCase());
    if (emailCmp !== 0) return emailCmp;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });

  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const start = (safePage - 1) * safeLimit;

  return {
    users: filtered.slice(start, start + safeLimit),
    total: filtered.length,
    page: safePage,
    limit: safeLimit,
    summary,
  };
}

export async function createManagedUser(
  { name, email, password, role = 'user', status = 'active' } = {},
  { actor = null, dbClient = db, hashPasswordImpl = hashPassword } = {}
) {
  const cleanName = String(name || '').trim().slice(0, 80);
  const cleanEmail = sanitizeEmail(email);
  const rawPassword = String(password ?? '');
  const cleanRole = String(role || 'user').trim().toLowerCase();
  const cleanStatus = String(status || 'active').trim().toLowerCase();

  if (!cleanName || cleanName.length < 2) {
    const err = new Error('Name must be at least 2 characters.');
    err.status = 400;
    throw err;
  }
  if (!cleanEmail || !EMAIL_RE.test(cleanEmail)) {
    const err = new Error('Please enter a valid email address.');
    err.status = 400;
    throw err;
  }
  if (rawPassword && rawPassword.length < 8) {
    const err = new Error('Password must be at least 8 characters.');
    err.status = 400;
    throw err;
  }
  if (!VALID_ROLE_SET.has(cleanRole)) {
    const err = new Error('Invalid role. Choose main_admin, admin, user, or viewer.');
    err.status = 400;
    throw err;
  }
  if (!VALID_INITIAL_STATUSES.has(cleanStatus)) {
    const err = new Error('Initial account status must be active or pending_approval.');
    err.status = 400;
    throw err;
  }

  // Enforce actor role privileges server-side
  if (actor?.role === 'admin' && !ADMIN_CREATABLE_ROLES.has(cleanRole)) {
    const err = new Error('Admins can only create User or Viewer accounts.');
    err.status = 403;
    throw err;
  }

  if (isProtectedMainAdminEmail(cleanEmail)) {
    const err = new Error('The permanent primary Main Admin email cannot be recreated or replaced.');
    err.status = 403;
    err.code = 'PROTECTED_MAIN_ADMIN';
    throw err;
  }
  const existing = await dbClient.queryOne(
    'SELECT id, account_status FROM users WHERE LOWER(email) = ?',
    [cleanEmail]
  );
  if (existing) {
    const err = new Error(
      existing.account_status === 'banned'
        ? 'An account with this email is permanently banned.'
        : existing.account_status === 'suspended'
          ? 'An account with this email is currently suspended.'
          : existing.account_status === 'deleted'
            ? 'An account with this email was previously deleted.'
            : 'An account with this email already exists.'
    );
    err.status = 409;
    throw err;
  }

  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  // Password optional for Google OAuth / invite-style setup; never store or return plaintext passwords.
  const passwordHash = rawPassword ? await hashPasswordImpl(rawPassword) : '';
  const authProvider = rawPassword ? 'local' : 'google';
  const isActive = cleanStatus === 'active' ? 1 : 0;
  const approvalStatus = cleanStatus === 'active' ? 'approved' : 'pending';

  await dbClient.execute(
    `INSERT INTO users
      (id, name, email, password_hash, role, is_active, auth_provider, created_at,
       account_status, approval_status, approved_by, approved_at, session_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    [
      id,
      cleanName,
      cleanEmail,
      passwordHash,
      cleanRole,
      isActive,
      authProvider,
      createdAt,
      cleanStatus,
      approvalStatus,
      isActive ? actor?.id || null : null,
      isActive ? createdAt : null,
    ]
  );

  await recordAuditLog(
    {
      actor,
      targetType: 'user',
      targetId: id,
      targetLabel: cleanEmail,
      action: cleanRole === 'main_admin' ? 'main_admin_created' : 'account_created',
      metadata: { role: cleanRole, initialStatus: cleanStatus, authProvider },
    },
    dbClient
  );

  return mapUserRow(await loadUserById(id, dbClient));
}

export async function approveManagedUser(
  targetUserId,
  { role = null } = {},
  { actor = null, dbClient = db } = {}
) {
  const target = await loadUserById(targetUserId, dbClient);
  if (!target) {
    const err = new Error('User account not found.');
    err.status = 404;
    throw err;
  }
  await assertNotProtectedMainAdmin(target, 'modify approval of', actor, dbClient);
  const currentStatus = getEffectiveStatus(target);
  if (currentStatus === 'deleted') {
    const err = new Error('Deleted accounts cannot be approved.');
    err.status = 409;
    throw err;
  }

  let nextRole = target.role || 'user';
  if (role !== null && role !== undefined && String(role).trim()) {
    const cleanRole = String(role).trim().toLowerCase();
    if (!VALID_ROLE_SET.has(cleanRole)) {
      const err = new Error('Invalid role.');
      err.status = 400;
      throw err;
    }
    nextRole = cleanRole;
  }

  const now = new Date().toISOString();
  const nextVersion = Number(target.session_version ?? 1) + 1;
  await dbClient.execute(
    `UPDATE users
     SET role = ?,
         is_active = 1,
         account_status = 'active',
         approval_status = 'approved',
         approved_by = ?,
         approved_at = ?,
         suspended_at = NULL,
         suspended_until = NULL,
         status_reason = NULL,
         session_version = ?
     WHERE id = ?`,
    [nextRole, actor?.id || null, now, nextVersion, target.id]
  );

  await recordAuditLog(
    {
      actor,
      targetType: 'user',
      targetId: target.id,
      targetLabel: target.email,
      action: currentStatus === 'suspended' ? 'account_reapproved' : 'account_approved',
      metadata: { previousStatus: currentStatus, role: nextRole },
    },
    dbClient
  );

  return mapUserRow(await loadUserById(target.id, dbClient));
}

export async function rejectManagedUser(
  targetUserId,
  { reason = '' } = {},
  { actor = null, dbClient = db } = {}
) {
  const target = await loadUserById(targetUserId, dbClient);
  if (!target) {
    const err = new Error('User account not found.');
    err.status = 404;
    throw err;
  }
  await assertNotProtectedMainAdmin(target, 'reject', actor, dbClient);
  await assertNotLastActiveMainAdmin(target, 'reject', dbClient);

  const now = new Date().toISOString();
  const cleanReason = String(reason || '').trim().slice(0, 400) || null;
  const nextVersion = Number(target.session_version ?? 1) + 1;
  await dbClient.execute(
    `UPDATE users
     SET is_active = 0,
         account_status = 'rejected',
         approval_status = 'rejected',
         rejected_by = ?,
         rejected_at = ?,
         status_reason = ?,
         session_version = ?
     WHERE id = ?`,
    [actor?.id || null, now, cleanReason, nextVersion, target.id]
  );

  await recordAuditLog(
    {
      actor,
      targetType: 'user',
      targetId: target.id,
      targetLabel: target.email,
      action: 'account_rejected',
      reason: cleanReason,
      metadata: { previousStatus: getEffectiveStatus(target) },
    },
    dbClient
  );

  return mapUserRow(await loadUserById(target.id, dbClient));
}

export async function updateManagedUserRole(
  targetUserId,
  nextRole,
  { actor = null, dbClient = db } = {}
) {
  const cleanRole = String(nextRole || '').trim().toLowerCase();
  if (!VALID_ROLE_SET.has(cleanRole)) {
    const err = new Error('Role must be main_admin, admin, user, or viewer.');
    err.status = 400;
    throw err;
  }

  const target = await loadUserById(targetUserId, dbClient);
  if (!target) {
    const err = new Error('User account not found.');
    err.status = 404;
    throw err;
  }
  await assertNotProtectedMainAdmin(target, 'change the role of', actor, dbClient);
  if (getEffectiveStatus(target) === 'deleted') {
    const err = new Error('Cannot change the role of a deleted account.');
    err.status = 409;
    throw err;
  }

  const previousRole = target.role;
  if (previousRole === 'main_admin' && cleanRole !== 'main_admin') {
    await assertNotLastActiveMainAdmin(target, 'demote', dbClient);
  }

  const nextVersion = Number(target.session_version ?? 1) + 1;
  await dbClient.execute(
    'UPDATE users SET role = ?, session_version = ? WHERE id = ?',
    [cleanRole, nextVersion, target.id]
  );

  const action =
    cleanRole === 'main_admin' && previousRole !== 'main_admin'
      ? 'main_admin_granted'
      : previousRole === 'main_admin' && cleanRole !== 'main_admin'
        ? 'main_admin_revoked'
        : 'role_changed';

  await recordAuditLog(
    {
      actor,
      targetType: 'user',
      targetId: target.id,
      targetLabel: target.email,
      action,
      metadata: { previousRole, nextRole: cleanRole },
    },
    dbClient
  );

  return mapUserRow(await loadUserById(target.id, dbClient));
}

export async function updateManagedUserEmail(
  targetUserId,
  nextEmail,
  { actor = null, dbClient = db } = {}
) {
  const target = await loadUserById(targetUserId, dbClient);
  if (!target) {
    const err = new Error('User account not found.');
    err.status = 404;
    throw err;
  }
  await assertNotProtectedMainAdmin(target, 'change the email of', actor, dbClient);
  const cleanEmail = sanitizeEmail(nextEmail);
  if (!cleanEmail || !EMAIL_RE.test(cleanEmail)) {
    const err = new Error('Please enter a valid email address.');
    err.status = 400;
    throw err;
  }
  if (isProtectedMainAdminEmail(cleanEmail)) {
    const err = new Error('Cannot assign the protected primary Main Admin email to another account.');
    err.status = 403;
    err.code = 'PROTECTED_MAIN_ADMIN';
    throw err;
  }
  const conflict = await dbClient.queryOne(
    'SELECT id FROM users WHERE LOWER(email) = ? AND id != ?',
    [cleanEmail, target.id]
  );
  if (conflict) {
    const err = new Error('An account with this email already exists.');
    err.status = 409;
    throw err;
  }
  await dbClient.execute('UPDATE users SET email = ? WHERE id = ?', [cleanEmail, target.id]);
  await recordAuditLog(
    {
      actor,
      targetType: 'user',
      targetId: target.id,
      targetLabel: cleanEmail,
      action: 'email_changed',
      metadata: { previousEmail: target.email, nextEmail: cleanEmail },
    },
    dbClient
  );
  return mapUserRow(await loadUserById(target.id, dbClient));
}

export async function suspendManagedUser(
  targetUserId,
  { reason = '' } = {},
  { actor = null, dbClient = db, nowMs = Date.now() } = {}
) {
  const target = await loadUserById(targetUserId, dbClient);
  if (!target) {
    const err = new Error('User account not found.');
    err.status = 404;
    throw err;
  }
  await assertNotProtectedMainAdmin(target, 'suspend', actor, dbClient);
  if (getEffectiveStatus(target) === 'deleted') {
    const err = new Error('Deleted accounts cannot be suspended.');
    err.status = 409;
    throw err;
  }
  await assertNotLastActiveMainAdmin(target, 'suspend', dbClient);

  const suspendedAt = new Date(nowMs).toISOString();
  const suspendedUntil = new Date(nowMs + SEVEN_DAYS_MS).toISOString();
  const cleanReason = String(reason || '').trim().slice(0, 400) || null;
  const nextVersion = Number(target.session_version ?? 1) + 1;

  await dbClient.execute(
    `UPDATE users
     SET is_active = 0,
         account_status = 'suspended',
         suspended_at = ?,
         suspended_until = ?,
         status_reason = ?,
         session_version = ?
     WHERE id = ?`,
    [suspendedAt, suspendedUntil, cleanReason, nextVersion, target.id]
  );

  await recordAuditLog(
    {
      actor,
      targetType: 'user',
      targetId: target.id,
      targetLabel: target.email,
      action: 'account_suspended',
      reason: cleanReason,
      metadata: { suspendedAt, suspendedUntil, durationDays: 7 },
    },
    dbClient
  );

  return mapUserRow(await loadUserById(target.id, dbClient), nowMs);
}

export async function banManagedUser(
  targetUserId,
  { reason = '' } = {},
  { actor = null, dbClient = db } = {}
) {
  const target = await loadUserById(targetUserId, dbClient);
  if (!target) {
    const err = new Error('User account not found.');
    err.status = 404;
    throw err;
  }
  await assertNotProtectedMainAdmin(target, 'permanently ban', actor, dbClient);
  if (getEffectiveStatus(target) === 'deleted') {
    const err = new Error('Deleted accounts cannot be banned.');
    err.status = 409;
    throw err;
  }
  await assertNotLastActiveMainAdmin(target, 'permanently ban', dbClient);

  const now = new Date().toISOString();
  const cleanReason = String(reason || '').trim().slice(0, 400) || null;
  const nextVersion = Number(target.session_version ?? 1) + 1;

  await dbClient.execute(
    `UPDATE users
     SET is_active = 0,
         account_status = 'banned',
         banned_at = ?,
         banned_by = ?,
         suspended_at = NULL,
         suspended_until = NULL,
         status_reason = ?,
         session_version = ?
     WHERE id = ?`,
    [now, actor?.id || null, cleanReason, nextVersion, target.id]
  );

  await recordAuditLog(
    {
      actor,
      targetType: 'user',
      targetId: target.id,
      targetLabel: target.email,
      action: 'account_banned',
      reason: cleanReason,
      metadata: { previousStatus: getEffectiveStatus(target) },
    },
    dbClient
  );

  return mapUserRow(await loadUserById(target.id, dbClient));
}

export async function restoreManagedUser(
  targetUserId,
  { reason = '' } = {},
  { actor = null, dbClient = db } = {}
) {
  const target = await loadUserById(targetUserId, dbClient);
  if (!target) {
    const err = new Error('User account not found.');
    err.status = 404;
    throw err;
  }
  await assertNotProtectedMainAdmin(target, 'modify status or revoke sessions of', actor, dbClient);
  const previousStatus = getEffectiveStatus(target);
  if (previousStatus === 'deleted') {
    const err = new Error('Deleted accounts cannot be restored.');
    err.status = 409;
    throw err;
  }

  const now = new Date().toISOString();
  const cleanReason = String(reason || '').trim().slice(0, 400) || null;
  const nextVersion = Number(target.session_version ?? 1) + 1;

  await dbClient.execute(
    `UPDATE users
     SET is_active = 1,
         account_status = 'active',
         approval_status = 'approved',
         approved_by = ?,
         approved_at = ?,
         suspended_at = NULL,
         suspended_until = NULL,
         banned_at = NULL,
         banned_by = NULL,
         status_reason = NULL,
         session_version = ?
     WHERE id = ?`,
    [actor?.id || null, now, nextVersion, target.id]
  );

  await recordAuditLog(
    {
      actor,
      targetType: 'user',
      targetId: target.id,
      targetLabel: target.email,
      action: previousStatus === 'banned' ? 'ban_restored' : 'account_restored',
      reason: cleanReason,
      metadata: { previousStatus },
    },
    dbClient
  );

  return mapUserRow(await loadUserById(target.id, dbClient));
}

export async function deleteManagedUser(
  targetUserId,
  { reason = '' } = {},
  { actor = null, dbClient = db } = {}
) {
  const target = await loadUserById(targetUserId, dbClient);
  if (!target) {
    const err = new Error('User account not found.');
    err.status = 404;
    throw err;
  }
  await assertNotProtectedMainAdmin(target, 'delete', actor, dbClient);
  if (getEffectiveStatus(target) === 'deleted') {
    return { deleted: true, alreadyDeleted: true, user: mapUserRow(target) };
  }
  await assertNotLastActiveMainAdmin(target, 'delete', dbClient);

  const now = new Date().toISOString();
  const cleanReason = String(reason || '').trim().slice(0, 400) || null;
  const nextVersion = Number(target.session_version ?? 1) + 1;

  // Safe retention/anonymization: revokes all credentials, Google identity, and active sessions
  // while preserving audit integrity, unrelated candidates, and shared Google integration settings.
  await dbClient.execute(
    `UPDATE users
     SET is_active = 0,
         account_status = 'deleted',
         password_hash = '',
         google_sub = NULL,
         deleted_at = ?,
         deleted_by = ?,
         status_reason = ?,
         session_version = ?
     WHERE id = ?`,
    [now, actor?.id || null, cleanReason, nextVersion, target.id]
  );

  await recordAuditLog(
    {
      actor,
      targetType: 'user',
      targetId: target.id,
      targetLabel: target.email,
      action: 'account_deleted',
      reason: cleanReason,
      metadata: { previousRole: target.role, previousStatus: getEffectiveStatus(target) },
    },
    dbClient
  );

  return { deleted: true, alreadyDeleted: false, user: mapUserRow(await loadUserById(target.id, dbClient)) };
}

export async function updateManagedUserStatus(targetUserId, isActive, { actor = null, dbClient = db } = {}) {
  if (typeof isActive !== 'boolean') {
    const err = new Error('isActive must be a boolean value.');
    err.status = 400;
    throw err;
  }
  if (isActive) {
    return restoreManagedUser(targetUserId, { reason: 'Reactivated by Main Admin' }, { actor, dbClient });
  }
  return suspendManagedUser(targetUserId, { reason: 'Suspended by Main Admin' }, { actor, dbClient });
}
