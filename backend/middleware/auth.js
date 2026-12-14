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
    },
    getEffectiveJwtSecret(),
    { expiresIn: '7d' }
  );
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
      const decoded = jwt.verify(rawGuestCookie, getEffectiveJwtSecret());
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
        const payload = jwt.verify(token, getEffectiveJwtSecret());
        const user = await db.queryOne(
          'SELECT id, name, email, role, created_at FROM users WHERE id = ?',
          [payload.sub]
        );
        if (user) {
          req.user = user;
          req.isGuest = false;
          return next();
        }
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

    const payload = jwt.verify(token, getEffectiveJwtSecret());
    const user = await db.queryOne(
      'SELECT id, name, email, role, created_at FROM users WHERE id = ?',
      [payload.sub]
    );
    if (!user) {
      return res.status(401).json({ error: 'Session is no longer valid.' });
    }

    req.user = user;
    return next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired authentication session.' });
  }
}

export function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Administrator privileges required.' });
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

export const aiRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id || req.guest?.id || ipKeyGenerator(req.ip),
  message: { error: 'AI rate limit exceeded (25 requests/minute). Please slow down.' },
});

export const apiRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many API requests. Please try again shortly.' },
});
