import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import db, { isCentralPostgresConfigured } from '../database/db.js';
import { getUserStorageUsage } from '../services/storageService.js';
import {
  AUTH_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  FRONTEND_URL,
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_REDIRECT_URI,
  GUEST_COOKIE_NAME,
  NODE_ENV,
  OAUTH_STATE_COOKIE_NAME,
} from '../config/constants.js';
import {
  getAuthCookieOptions,
  getEffectiveJwtSecret,
  getGuestCookieOptions,
  getOrCreateGuestSession,
  hashPassword,
  isLocalDevAuthRelaxed,
  signAuthToken,
  verifyPassword,
} from '../middleware/auth.js';
import { getCsrfCookieOptions, issueCsrfToken } from '../middleware/csrf.js';

async function migrateGuestConversationToUser(req, res, userId) {
  const rawGuestCookie = req?.cookies?.[GUEST_COOKIE_NAME];
  if (!rawGuestCookie || !userId) return;

  let guestId = null;
  try {
    const decoded = jwt.verify(rawGuestCookie, getEffectiveJwtSecret());
    if (decoded?.type === 'guest' && decoded?.sub) {
      guestId = String(decoded.sub);
    }
  } catch {
    return;
  }
  if (!guestId) return;

  await db.execute(
    'UPDATE conversations SET user_id = ?, guest_id = NULL WHERE guest_id = ? AND user_id IS NULL',
    [userId, guestId]
  );

  if (res && typeof res.clearCookie === 'function') {
    const guestOpts = getGuestCookieOptions();
    res.clearCookie(GUEST_COOKIE_NAME, { ...guestOpts, maxAge: undefined });
  }
}

function sanitizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

const OAUTH_HANDOFF_TTL_MS = 60 * 1000;
const MAX_OAUTH_HANDOFFS = 1000;
const oauthHandoffStore = new Map(); // sha256(code) -> { userId, expiresAt }

function hashHandoffCode(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}

function pruneExpiredHandoffs(now = Date.now()) {
  for (const [key, entry] of oauthHandoffStore.entries()) {
    if (!entry || entry.expiresAt <= now) {
      oauthHandoffStore.delete(key);
    }
  }
}

export function createOAuthHandoff(userId, ttlMs = OAUTH_HANDOFF_TTL_MS) {
  const now = Date.now();
  pruneExpiredHandoffs(now);
  if (oauthHandoffStore.size >= MAX_OAUTH_HANDOFFS) {
    const oldestKey = oauthHandoffStore.keys().next().value;
    if (oldestKey) oauthHandoffStore.delete(oldestKey);
  }
  const code = crypto.randomBytes(32).toString('base64url');
  const hash = hashHandoffCode(code);
  oauthHandoffStore.set(hash, { userId, expiresAt: now + ttlMs });
  return code;
}

export function consumeOAuthHandoff(code) {
  if (typeof code !== 'string' || code.length < 32 || code.length > 128) {
    return null;
  }
  const now = Date.now();
  const hash = hashHandoffCode(code);
  const entry = oauthHandoffStore.get(hash);
  if (!entry) {
    return null;
  }
  // Atomic single-use delete before checking expiry
  oauthHandoffStore.delete(hash);
  if (entry.expiresAt <= now) {
    return null;
  }
  return entry.userId;
}

export function isGoogleOAuthEnabled() {
  const id = (process.env.GOOGLE_CLIENT_ID || GOOGLE_CLIENT_ID || '').trim();
  const secret = (process.env.GOOGLE_CLIENT_SECRET || GOOGLE_CLIENT_SECRET || '').trim();
  return Boolean(id && secret);
}

export function getCsrf(req, res) {
  const existing = req.cookies?.[CSRF_COOKIE_NAME];
  const csrfToken = existing || issueCsrfToken(res);
  res.json({ csrfToken });
}

export async function getSession(req, res, next) {
  try {
    const existingCsrf = req.cookies?.[CSRF_COOKIE_NAME];
    const csrfToken = existingCsrf || issueCsrfToken(res);
    const googleEnabled = isGoogleOAuthEnabled();

    const token = req.cookies?.[AUTH_COOKIE_NAME];
    if (token && isCentralPostgresConfigured()) {
      try {
        const payload = jwt.verify(token, getEffectiveJwtSecret());
        const user = await db.queryOne(
          'SELECT id, name, email, role, auth_provider, created_at FROM users WHERE id = ?',
          [payload.sub]
        );
        if (user) {
          return res.json({
            authenticated: true,
            user,
            csrfToken,
            googleEnabled,
          });
        }
      } catch {
        // Fall through to guest session
      }
    }

    const guest = await getOrCreateGuestSession(req, res);
    return res.json({
      authenticated: false,
      localDevUnlocked: isLocalDevAuthRelaxed(),
      guest,
      csrfToken,
      googleEnabled,
    });
  } catch (err) {
    return next(err);
  }
}

export async function register(req, res, next) {
  try {
    const name = String(req.body?.name || '').trim();
    const email = sanitizeEmail(req.body?.email);
    const password = String(req.body?.password || '');

    if (!name || name.length < 2) {
      return res.status(400).json({ error: 'Name must be at least 2 characters.' });
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    }

    const existing = await db.queryOne('SELECT id FROM users WHERE email = ?', [email]);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const user = {
      id: crypto.randomUUID(),
      name: name.slice(0, 80),
      email,
      role: 'user',
      auth_provider: 'local',
      created_at: new Date().toISOString(),
    };
    const passwordHash = await hashPassword(password);

    await db.execute(
      `INSERT INTO users (id, name, email, password_hash, role, auth_provider, created_at)
       VALUES (?, ?, ?, ?, ?, 'local', ?)`,
      [user.id, user.name, user.email, passwordHash, user.role, user.created_at]
    );

    await migrateGuestConversationToUser(req, res, user.id);

    const token = signAuthToken(user);
    res.cookie(AUTH_COOKIE_NAME, token, getAuthCookieOptions());
    const csrfToken = issueCsrfToken(res);

    return res.status(201).json({ user, csrfToken });
  } catch (err) {
    return next(err);
  }
}

export async function login(req, res, next) {
  try {
    const email = sanitizeEmail(req.body?.email);
    const password = String(req.body?.password || '');

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const row = await db.queryOne(
      'SELECT id, name, email, password_hash, role, auth_provider, created_at FROM users WHERE email = ?',
      [email]
    );
    if (!row || !row.password_hash || !(await verifyPassword(password, row.password_hash))) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const user = {
      id: row.id,
      name: row.name,
      email: row.email,
      role: row.role,
      auth_provider: row.auth_provider || 'local',
      created_at: row.created_at,
    };

    await migrateGuestConversationToUser(req, res, user.id);

    const token = signAuthToken(user);
    res.cookie(AUTH_COOKIE_NAME, token, getAuthCookieOptions());
    const csrfToken = issueCsrfToken(res);

    return res.json({ user, csrfToken });
  } catch (err) {
    return next(err);
  }
}

export function logout(_req, res) {
  const authOpts = getAuthCookieOptions();
  const csrfOpts = getCsrfCookieOptions();
  res.clearCookie(AUTH_COOKIE_NAME, { ...authOpts, maxAge: undefined });
  res.clearCookie(CSRF_COOKIE_NAME, { ...csrfOpts, maxAge: undefined });
  return res.json({ loggedOut: true });
}

export function me(req, res) {
  const existingCsrf = req.cookies?.[CSRF_COOKIE_NAME];
  const csrfToken = existingCsrf || issueCsrfToken(res);
  return res.json({ user: req.user, csrfToken });
}

export function googleAuthStart(_req, res) {
  if (!isGoogleOAuthEnabled()) {
    return res.status(503).json({
      error:
        'Google Sign-In is not configured yet. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET on the backend.',
    });
  }

  const clientId = (process.env.GOOGLE_CLIENT_ID || GOOGLE_CLIENT_ID).trim();
  const redirectUri = (process.env.GOOGLE_REDIRECT_URI || GOOGLE_REDIRECT_URI).trim();
  const state = crypto.randomBytes(24).toString('hex');
  const isProd = NODE_ENV === 'production';

  res.cookie(OAUTH_STATE_COOKIE_NAME, state, {
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax',
    path: '/',
    maxAge: 10 * 60 * 1000,
  });

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account', // Always show account chooser with explicit user consent
  });

  return res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
}

export async function googleAuthCallback(req, res) {
  const frontendUrl = (process.env.FRONTEND_URL || FRONTEND_URL).replace(/\/+$/, '');
  const redirectWithError = (reason) =>
    res.redirect(`${frontendUrl}/?auth_error=${encodeURIComponent(reason)}`);

  try {
    if (!isGoogleOAuthEnabled()) {
      return redirectWithError('Google OAuth is not configured.');
    }

    const { code, state, error: oauthErr } = req.query || {};
    if (oauthErr) {
      return redirectWithError('Google sign-in was cancelled.');
    }

    const expectedState = req.cookies?.[OAUTH_STATE_COOKIE_NAME];
    res.clearCookie(OAUTH_STATE_COOKIE_NAME, { path: '/' });

    if (!code || !state || !expectedState || state !== expectedState) {
      return redirectWithError('Invalid OAuth state. Please try signing in again.');
    }

    const clientId = (process.env.GOOGLE_CLIENT_ID || GOOGLE_CLIENT_ID).trim();
    const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || GOOGLE_CLIENT_SECRET).trim();
    const redirectUri = (process.env.GOOGLE_REDIRECT_URI || GOOGLE_REDIRECT_URI).trim();

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(code),
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }),
    });

    if (!tokenRes.ok) {
      const errorPayload = await tokenRes.json().catch(() => null);
      const rawError = typeof errorPayload?.error === 'string' ? errorPayload.error : '';
      const rawDescription =
        typeof errorPayload?.error_description === 'string' ? errorPayload.error_description : '';
      const safeError = rawError.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 64) || 'unknown';
      const safeDescription = rawDescription
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/["'`]/g, '')
        .trim()
        .slice(0, 160);

      console.error('[Google OAuth Token Exchange Failed]', {
        status: tokenRes.status,
        error: safeError,
        errorDescription: safeDescription,
      });

      return redirectWithError('Failed to exchange Google authorization code.');
    }
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) {
      return redirectWithError('Google did not return an access token.');
    }

    const profileRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    if (!profileRes.ok) {
      return redirectWithError('Failed to fetch Google profile.');
    }
    const profile = await profileRes.json();
    const email = sanitizeEmail(profile.email);
    if (!email || !profile.email_verified) {
      return redirectWithError('Google account email must be verified.');
    }

    let user = await db.queryOne(
      'SELECT id, name, email, role, auth_provider, created_at FROM users WHERE email = ?',
      [email]
    );

    if (!user) {
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const displayName = String(profile.name || email.split('@')[0]).slice(0, 80);
      await db.execute(
        `INSERT INTO users (id, name, email, password_hash, role, auth_provider, google_sub, created_at)
         VALUES (?, ?, ?, '', 'user', 'google', ?, ?)`,
        [id, displayName, email, String(profile.sub || ''), now]
      );
      user = {
        id,
        name: displayName,
        email,
        role: 'user',
        auth_provider: 'google',
        created_at: now,
      };
    } else if (!user.google_sub && profile.sub) {
      await db.execute('UPDATE users SET google_sub = ? WHERE id = ?', [
        String(profile.sub),
        user.id,
      ]);
    }

    const handoffCode = createOAuthHandoff(user.id);
    return res.redirect(
      `${frontendUrl}/?auth=google_handoff&code=${encodeURIComponent(handoffCode)}`
    );
  } catch {
    return redirectWithError('Google sign-in failed. Please try again.');
  }
}

export async function googleAuthExchange(req, res, next) {
  try {
    const code = req.body?.code;
    const userId = consumeOAuthHandoff(code);
    if (!userId) {
      return res.status(401).json({
        error: 'Invalid or expired Google sign-in code. Please try again.',
      });
    }

    const row = await db.queryOne(
      'SELECT id, name, email, role, auth_provider, created_at FROM users WHERE id = ?',
      [userId]
    );
    if (!row) {
      return res.status(401).json({ error: 'Account not found.' });
    }

    const user = {
      id: row.id,
      name: row.name,
      email: row.email,
      role: row.role,
      auth_provider: row.auth_provider || 'google',
      created_at: row.created_at,
    };

    await migrateGuestConversationToUser(req, res, user.id);

    const token = signAuthToken(user);
    res.cookie(AUTH_COOKIE_NAME, token, getAuthCookieOptions());
    const csrfToken = issueCsrfToken(res);

    return res.json({ authenticated: true, user, csrfToken });
  } catch (err) {
    return next(err);
  }
}

export async function getAuthStorage(req, res, next) {
  try {
    const usage = await getUserStorageUsage(req.user.id);
    return res.json(usage);
  } catch (err) {
    return next(err);
  }
}
