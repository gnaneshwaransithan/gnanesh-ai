import crypto from 'node:crypto';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import db, { isCentralPostgresConfigured } from '../database/db.js';
import {
  AUTH_COOKIE_NAME,
  GUEST_COOKIE_NAME,
  GUEST_DAILY_LIMIT,
  JWT_SECRET,
  NODE_ENV,
} from '../config/constants.js';
import { recordAuditLog } from '../services/auditLogService.js';

export const USER_SAFE_COLUMNS =
  'id, name, email, role, is_active, auth_provider, created_at, account_status, approval_status, approved_by, approved_at, rejected_by, rejected_at, status_reason, suspended_at, suspended_until, banned_at, banned_by, deleted_at, deleted_by, last_login_at, last_activity_at, session_version';

export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
export const ACCOUNT_ROLES = Object.freeze(['main_admin', 'admin', 'user', 'viewer']);

const scryptAsync = promisify(crypto.scrypt);

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, 64);
  return `${salt}:${derived.toString('hex')}`;
}

export async function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derived = await scryptAsync(password, salt, 64);
  if (keyBuf.length !== derived.length) return false;
  return crypto.timingSafeEqual(keyBuf, derived);
}

export function getEffectiveJwtSecret() {
  if (NODE_ENV === 'production' && (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 24)) {
    throw new Error('JWT_SECRET must be set to a strong random string (24+ chars) in production.');
  }
  return process.env.JWT_SECRET || JWT_SECRET;
}

export function signAuthToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      role: user.role,
      sv: Number(user.session_version ?? 1),
      jti: crypto.randomUUID(),
      type: 'access',
    },
    getEffectiveJwtSecret(),
    { expiresIn: '7d' }
  );
}

/**
 * Record a JWT ID (jti) in the revocation denylist without mutating the users table.
 * Allows immediate logout revocation even for the trigger-protected primary Main Admin.
 */
export async function revokeJwtToken({ jti, userId = null, exp = null }, dbClient = db) {
  const cleanJti = String(jti || '').trim();
  if (!cleanJti) return false;
  const nowIso = new Date().toISOString();
  const expiresAtIso =
    typeof exp === 'number' && Number.isFinite(exp)
      ? new Date(exp * 1000).toISOString()
      : new Date(Date.now() + SEVEN_DAYS_MS).toISOString();

  await dbClient.execute(
    `INSERT INTO revoked_jwt_tokens (jti, user_id, expires_at, revoked_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (jti) DO NOTHING`,
    [cleanJti, userId || null, expiresAtIso, nowIso]
  );
  // Best-effort opportunistic pruning of expired denylist rows
  dbClient
    .execute('DELETE FROM revoked_jwt_tokens WHERE expires_at < ?', [nowIso])
    .catch(() => {});
  return true;
}

export async function isJwtTokenRevoked(jti, dbClient = db) {
  const cleanJti = String(jti || '').trim();
  if (!cleanJti) return false;
  try {
    const row = await dbClient.queryOne(
      'SELECT jti FROM revoked_jwt_tokens WHERE jti = ?',
      [cleanJti]
    );
    return Boolean(row?.jti);
  } catch (err) {
    const msg = String(err?.message || '').toLowerCase();
    // Allow legacy test DBs created without Migration 015 to continue working safely
    if (msg.includes('no such table') || msg.includes('does not exist')) {
      return false;
    }
    throw err;
  }
}

export function formatRemainingDuration(ms) {
  const safeMs = Math.max(0, Number(ms) || 0);
  const totalMinutes = Math.ceil(safeMs / 60000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${Math.max(1, minutes)}m`;
}

/**
 * Single authoritative account access check used across login, Google OAuth,
 * session restoration, and protected API routes.
 * Automatically transitions expired 7-day suspensions to `pending_approval`
 * (NEVER auto-reactivating login access).
 */
export async function evaluateAccountAccess(userRow, { dbClient = db, nowMs = Date.now() } = {}) {
  if (!userRow) {
    return {
      allowed: false,
      code: 'ACCOUNT_NOT_FOUND',
      status: 401,
      message: 'Session is no longer valid.',
    };
  }

  // Permanent owner account can never be blocked by stale status flags
  if (isProtectedMainAdminEmail(userRow.email)) {
    return { allowed: true, code: 'OK', status: 200 };
  }

  const rawStatus = String(userRow.account_status || '').trim().toLowerCase();
  const isActiveFlag = Number(userRow.is_active ?? 1) !== 0;
  const effectiveStatus = rawStatus || (isActiveFlag ? 'active' : 'suspended');

  if (effectiveStatus === 'deleted') {
    return {
      allowed: false,
      code: 'ACCOUNT_DELETED',
      status: 403,
      message: 'This account has been deleted. Contact the Main Admin if you need assistance.',
    };
  }

  if (effectiveStatus === 'banned') {
    return {
      allowed: false,
      code: 'ACCOUNT_BANNED',
      status: 403,
      message:
        'Your account has been permanently banned. Contact the Main Admin if you believe this is an error.',
    };
  }

  if (effectiveStatus === 'pending_approval') {
    return {
      allowed: false,
      code: 'PENDING_APPROVAL',
      status: 403,
      message: 'Your account is awaiting administrator approval before you can sign in.',
    };
  }

  if (effectiveStatus === 'rejected') {
    return {
      allowed: false,
      code: 'ACCOUNT_REJECTED',
      status: 403,
      message:
        'Your account registration was rejected by an administrator. Contact support or the Main Admin.',
    };
  }

  if (effectiveStatus === 'suspended') {
    const untilMs = userRow.suspended_until ? new Date(userRow.suspended_until).getTime() : NaN;
    if (Number.isFinite(untilMs) && untilMs <= nowMs) {
      // 7-day suspension has elapsed: transition to pending_approval (still blocked!)
      const nextVersion = Number(userRow.session_version ?? 1) + 1;
      await dbClient.execute(
        `UPDATE users
         SET account_status = 'pending_approval',
             approval_status = 'pending',
             is_active = 0,
             suspended_until = NULL,
             session_version = ?
         WHERE id = ?`,
        [nextVersion, userRow.id]
      );
      await recordAuditLog(
        {
          actor: { id: null, email: 'system', role: 'system' },
          targetType: 'user',
          targetId: userRow.id,
          targetLabel: userRow.email || userRow.name,
          action: 'suspension_expired',
          reason: 'Seven-day suspension elapsed; moved to Pending Approval.',
          metadata: { previousSuspendedUntil: userRow.suspended_until },
        },
        dbClient
      ).catch(() => {});
      return {
        allowed: false,
        code: 'PENDING_APPROVAL',
        status: 403,
        transitionedToPending: true,
        message:
          'Your 7-day suspension has ended. Your account now requires Main Admin reapproval before you can sign in.',
      };
    }

    const remainingText = Number.isFinite(untilMs)
      ? ` Remaining time: ${formatRemainingDuration(untilMs - nowMs)}.`
      : '';
    return {
      allowed: false,
      code: 'ACCOUNT_SUSPENDED',
      status: 403,
      suspendedUntil: userRow.suspended_until || null,
      message: `Your account is temporarily suspended.${remainingText} Contact the Main Admin for assistance.`,
    };
  }

  if (!isActiveFlag) {
    return {
      allowed: false,
      code: 'ACCOUNT_INACTIVE',
      status: 403,
      message: 'Your account has been deactivated. Contact the Main Admin.',
    };
  }

  return { allowed: true, code: 'OK', status: 200 };
}

export function isSessionVersionValid(payload, userRow) {
  const tokenVersion = Number(payload?.sv ?? 1);
  const currentVersion = Number(userRow?.session_version ?? 1);
  return tokenVersion === currentVersion;
}

export function clearStaleAuthCookie(res) {
  if (!res || typeof res.clearCookie !== 'function') return;
  const authOpts = getAuthCookieOptions();
  res.clearCookie(AUTH_COOKIE_NAME, { ...authOpts, maxAge: undefined });
}

export function getAuthCookieOptions() {
  const isProd = NODE_ENV === 'production';
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    ...(isProd ? { partitioned: true } : {}),
    path: '/',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  };
}

export function signGuestToken(guestId) {
  return jwt.sign({ sub: guestId, type: 'guest' }, getEffectiveJwtSecret(), { expiresIn: '30d' });
}

export function getGuestCookieOptions() {
  const isProd = NODE_ENV === 'production';
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    ...(isProd ? { partitioned: true } : {}),
    path: '/',
    maxAge: 30 * 24 * 60 * 60 * 1000,
  };
}

export function getTodayUtcDate() {
  return new Date().toISOString().slice(0, 10);
}

export function getEffectiveGuestDailyLimit() {
  return Number(process.env.GUEST_DAILY_LIMIT) || GUEST_DAILY_LIMIT || 15;
}

export async function getOrCreateGuestSession(req, res) {
  const today = getTodayUtcDate();
  const now = new Date().toISOString();
  let guestId = null;

  const rawGuestCookie = req.cookies?.[GUEST_COOKIE_NAME];
  if (rawGuestCookie) {
    try {
      const decoded = jwt.verify(rawGuestCookie, getEffectiveJwtSecret(), { algorithms: ['HS256'] });
      if (decoded?.type === 'guest' && decoded?.sub) {
        guestId = String(decoded.sub);
      }
    } catch {
      guestId = null;
    }
  }

  let entry = guestId
    ? await db.queryOne(
        'SELECT id, daily_count, quota_date, created_at, updated_at FROM guest_sessions WHERE id = ?',
        [guestId]
      )
    : null;

  if (!entry) {
    guestId = guestId || crypto.randomUUID();
    await db.execute(
      `INSERT INTO guest_sessions (id, daily_count, quota_date, created_at, updated_at)
       VALUES (?, 0, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      [guestId, today, now, now]
    );
    entry = (await db.queryOne(
      'SELECT id, daily_count, quota_date, created_at, updated_at FROM guest_sessions WHERE id = ?',
      [guestId]
    )) || { id: guestId, daily_count: 0, quota_date: today, created_at: now, updated_at: now };

    if (res && typeof res.cookie === 'function') {
      res.cookie(GUEST_COOKIE_NAME, signGuestToken(guestId), getGuestCookieOptions());
    }
  }

  // Reset quota automatically on a new UTC day so the limit is truly daily (not lifetime)
  if (entry.quota_date && entry.quota_date < today) {
    await db.execute(
      `UPDATE guest_sessions
       SET daily_count = 0, quota_date = ?, updated_at = ?
       WHERE id = ? AND quota_date < ?`,
      [today, now, guestId, today]
    );
    entry = { ...entry, daily_count: 0, quota_date: today };
  }

  const dailyLimit = getEffectiveGuestDailyLimit();
  const usedCount = Math.max(0, Number(entry.daily_count) || 0);
  const remaining = Math.max(0, dailyLimit - usedCount);
  return {
    id: guestId,
    dailyLimit,
    usedToday: usedCount,
    remainingToday: remaining,
    remaining,
    limitReached: usedCount >= dailyLimit,
  };
}

export async function consumeGuestQuota(guestId) {
  const today = getTodayUtcDate();
  const now = new Date().toISOString();
  const dailyLimit = getEffectiveGuestDailyLimit();

  await db.execute(
    `INSERT INTO guest_sessions (id, daily_count, quota_date, created_at, updated_at)
     VALUES (?, 0, ?, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    [guestId, today, now, now]
  );

  await db.execute(
    `UPDATE guest_sessions
     SET daily_count = 0, quota_date = ?, updated_at = ?
     WHERE id = ? AND quota_date < ?`,
    [today, now, guestId, today]
  );

  // Atomic conditional increment prevents parallel/duplicate request bypasses
  const updated = await db.execute(
    `UPDATE guest_sessions
     SET daily_count = daily_count + 1, updated_at = ?
     WHERE id = ? AND daily_count < ?`,
    [now, guestId, dailyLimit]
  );

  if (!updated || updated.changes === 0) {
    return {
      allowed: false,
      usedToday: dailyLimit,
      dailyLimit,
      remainingToday: 0,
      remaining: 0,
      limitReached: true,
    };
  }

  const row = await db.queryOne('SELECT daily_count FROM guest_sessions WHERE id = ?', [guestId]);
  const usedCount = Math.max(0, Number(row?.daily_count) || 0);
  const remaining = Math.max(0, dailyLimit - usedCount);
  return {
    allowed: true,
    usedToday: usedCount,
    dailyLimit,
    remainingToday: remaining,
    remaining,
    limitReached: usedCount >= dailyLimit,
  };
}

export async function refundGuestQuota(guestId) {
  if (!guestId) return null;
  const now = new Date().toISOString();
  const dailyLimit = getEffectiveGuestDailyLimit();

  await db.execute(
    `UPDATE guest_sessions
     SET daily_count = CASE WHEN daily_count > 0 THEN daily_count - 1 ELSE 0 END,
         updated_at = ?
     WHERE id = ? AND daily_count > 0`,
    [now, guestId]
  );

  const row = await db.queryOne('SELECT daily_count FROM guest_sessions WHERE id = ?', [guestId]);
  const usedCount = Math.max(0, Number(row?.daily_count) || 0);
  const remaining = Math.max(0, dailyLimit - usedCount);
  return {
    id: guestId,
    dailyLimit,
    usedToday: usedCount,
    remainingToday: remaining,
    remaining,
    limitReached: usedCount >= dailyLimit,
  };
}

export function requireCentralPostgres(_req, res, next) {
  if (!isCentralPostgresConfigured()) {
    return res.status(503).json({
      error:
        'PostgreSQL DATABASE_URL is required for authenticated accounts. Local SQLite is disabled for persistent account storage.',
    });
  }
  return next();
}

export async function requireAuthOrGuest(req, res, next) {
  try {
    const token = req.cookies?.[AUTH_COOKIE_NAME];
    if (token && isCentralPostgresConfigured()) {
      try {
        const payload = jwt.verify(token, getEffectiveJwtSecret(), { algorithms: ['HS256'] });
        if (payload?.type === 'guest') {
          throw new Error('Guest token not valid as auth token');
        }
        const user = await db.queryOne(
          `SELECT ${USER_SAFE_COLUMNS} FROM users WHERE id = ?`,
          [payload.sub]
        );
        if (user && isSessionVersionValid(payload, user) && !(await isJwtTokenRevoked(payload.jti))) {
          const access = await evaluateAccountAccess(user);
          if (access.allowed) {
            req.user = { ...user, is_active: 1 };
            req.isGuest = false;
            return next();
          }
        }
        clearStaleAuthCookie(res);
      } catch {
        // Fall through to guest session if auth cookie is invalid/expired
      }
    }

    req.user = null;
    req.isGuest = true;
    req.isLocalDevGuest = isLocalDevAuthRelaxed();
    req.guest = await getOrCreateGuestSession(req, res);
    return next();
  } catch (err) {
    return next(err);
  }
}

export function isLocalDevAuthRelaxed() {
  return false;
}

export async function requireAuth(req, res, next) {
  try {
    const token = req.cookies?.[AUTH_COOKIE_NAME];
    if (!token) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    if (!isCentralPostgresConfigured()) {
      return res.status(503).json({
        error:
          'PostgreSQL DATABASE_URL is required for authenticated accounts. Local SQLite is disabled for persistent account storage.',
      });
    }

    const payload = jwt.verify(token, getEffectiveJwtSecret(), { algorithms: ['HS256'] });
    if (payload?.type === 'guest' || !payload?.sub) {
      clearStaleAuthCookie(res);
      return res.status(401).json({ error: 'Invalid authentication token.' });
    }
    const user = await db.queryOne(
      `SELECT ${USER_SAFE_COLUMNS} FROM users WHERE id = ?`,
      [payload.sub]
    );
    if (!user) {
      clearStaleAuthCookie(res);
      return res.status(401).json({ error: 'Session is no longer valid.' });
    }
    if (!isSessionVersionValid(payload, user) || (await isJwtTokenRevoked(payload.jti))) {
      clearStaleAuthCookie(res);
      return res.status(401).json({
        error: 'Your session has been revoked. Please sign in again.',
        code: 'SESSION_REVOKED',
      });
    }
    const access = await evaluateAccountAccess(user);
    if (!access.allowed) {
      clearStaleAuthCookie(res);
      return res.status(access.status).json({ error: access.message, code: access.code });
    }

    // Throttled best-effort last_activity_at update (at most once every 5 minutes)
    const nowMs = Date.now();
    const lastMs = user.last_activity_at ? new Date(user.last_activity_at).getTime() : 0;
    if (!lastMs || nowMs - lastMs > 5 * 60 * 1000) {
      const nowIso = new Date(nowMs).toISOString();
      db.execute('UPDATE users SET last_activity_at = ? WHERE id = ?', [nowIso, user.id]).catch(() => {});
      user.last_activity_at = nowIso;
    }

    req.user = { ...user, is_active: 1 };
    return next();
  } catch (err) {
    const jwtErrorNames = new Set(['JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError']);
    if (jwtErrorNames.has(err?.name)) {
      clearStaleAuthCookie(res);
      return res.status(401).json({ error: 'Invalid or expired authentication session.' });
    }
    return next(err);
  }
}

export const MAIN_ADMIN_EMAIL = 'thalagnanesh101@gmail.com';
export const PROTECTED_MAIN_ADMIN_EMAIL = MAIN_ADMIN_EMAIL;

export function isProtectedMainAdminEmail(email) {
  return String(email || '').trim().toLowerCase() === PROTECTED_MAIN_ADMIN_EMAIL;
}

export function isProtectedMainAdminUser(userOrRow) {
  if (!userOrRow) return false;
  return isProtectedMainAdminEmail(userOrRow.email);
}

export function isMainAdminRole(role) {
  return role === 'main_admin';
}

export function isAdminOrMainAdminRole(role) {
  return role === 'admin' || role === 'main_admin';
}

export function isViewerRole(role) {
  return role === 'viewer';
}

/**
 * Only Main Admin and Admin may view centralized Google Form & Legacy Form candidates.
 * User and Viewer are strictly blocked.
 */
export function isRecruitmentReadRole(role) {
  return role === 'main_admin' || role === 'admin';
}

export function requireAdmin(req, res, next) {
  if (!req.user || !isAdminOrMainAdminRole(req.user.role)) {
    return res.status(403).json({ error: 'Administrator privileges required.' });
  }
  return next();
}

export function requireMainAdmin(req, res, next) {
  if (!req.user || !isMainAdminRole(req.user.role)) {
    return res.status(403).json({ error: 'Main Admin privileges required.' });
  }
  return next();
}

export async function requirePrimaryMainAdmin(req, res, next) {
  if (!req.user || !isMainAdminRole(req.user.role) || !isProtectedMainAdminEmail(req.user.email)) {
    if (req.user) {
      await recordAuditLog({
        actor: req.user,
        targetType: 'security',
        targetId: req.params?.id || null,
        targetLabel: req.originalUrl || req.path,
        action: 'primary_main_admin_required_blocked',
        reason: 'Only the protected primary Main Admin may perform this operation.',
        metadata: { method: req.method, path: req.path },
      }).catch(() => {});
    }
    return res.status(403).json({
      error: 'Only the protected primary Main Admin can perform this action.',
      code: 'PRIMARY_MAIN_ADMIN_REQUIRED',
    });
  }
  return next();
}

export function requireNotViewer(req, res, next) {
  if (req.user && isViewerRole(req.user.role)) {
    return res.status(403).json({
      error: 'Viewer accounts have read-only access and cannot modify data.',
      code: 'VIEWER_READ_ONLY',
    });
  }
  return next();
}

export const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts. Please wait 15 minutes and try again.' },
});

export const registerRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many registration attempts from this network. Please try again later.' },
});

export const oauthStartRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many Google sign-in attempts. Please wait a few minutes and try again.' },
});

export const uploadRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id || ipKeyGenerator(req.ip),
  message: { error: 'Upload rate limit exceeded (15 uploads/minute). Please slow down.' },
});

export const aiRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  // Key guests strictly by IP so clearing cookies cannot bypass AI rate limits
  keyGenerator: (req) => req.user?.id || ipKeyGenerator(req.ip),
  message: { error: 'AI rate limit exceeded (25 requests/minute). Please slow down.' },
});

export const apiRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many API requests. Please try again shortly.' },
});

export const securityScanRateLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id || ipKeyGenerator(req.ip),
  message: { error: 'Security scan rate limit exceeded (10 scans per 5 minutes). Please try again shortly.' },
});
