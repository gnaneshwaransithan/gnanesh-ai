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
  USER_SAFE_COLUMNS,
  clearStaleAuthCookie,
  evaluateAccountAccess,
  getAuthCookieOptions,
  getEffectiveJwtSecret,
  getGuestCookieOptions,
  getOrCreateGuestSession,
  hashPassword,
  isLocalDevAuthRelaxed,
  isProtectedMainAdminEmail,
  isJwtTokenRevoked,
  isSessionVersionValid,
  revokeJwtToken,
  signAuthToken,
  verifyPassword,
} from '../middleware/auth.js';
import { getCsrfCookieOptions, issueCsrfToken } from '../middleware/csrf.js';
import { recordAuditLog } from '../services/auditLogService.js';

async function migrateGuestConversationToUser(req, res, userId) {
  const rawGuestCookie = req?.cookies?.[GUEST_COOKIE_NAME];
  if (!rawGuestCookie || !userId) return;

  let guestId = null;
  try {
    const decoded = jwt.verify(rawGuestCookie, getEffectiveJwtSecret(), { algorithms: ['HS256'] });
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
        const payload = jwt.verify(token, getEffectiveJwtSecret(), { algorithms: ['HS256'] });
        if (payload?.type === 'guest' || !payload?.sub) {
          clearStaleAuthCookie(res);
          const guest = await getOrCreateGuestSession(req, res);
          return res.json({
            authenticated: false,
            localDevUnlocked: isLocalDevAuthRelaxed(),
            guest,
            csrfToken,
            googleEnabled,
          });
        }
        const user = await db.queryOne(
          `SELECT ${USER_SAFE_COLUMNS} FROM users WHERE id = ?`,
          [payload.sub]
        );
        if (!user || !isSessionVersionValid(payload, user) || (await isJwtTokenRevoked(payload.jti))) {
          clearStaleAuthCookie(res);
          const guest = await getOrCreateGuestSession(req, res);
          return res.json({
            authenticated: false,
            authStatus: 'SESSION_REVOKED',
            authMessage: 'Your session is no longer valid. Please sign in again.',
            localDevUnlocked: isLocalDevAuthRelaxed(),
            guest,
            csrfToken,
            googleEnabled,
          });
        }
        const access = await evaluateAccountAccess(user);
        if (!access.allowed) {
          clearStaleAuthCookie(res);
          const guest = await getOrCreateGuestSession(req, res);
          return res.json({
            authenticated: false,
            authStatus: access.code,
            authMessage: access.message,
            localDevUnlocked: isLocalDevAuthRelaxed(),
            guest,
            csrfToken,
            googleEnabled,
          });
        }
        return res.json({
          authenticated: true,
          user: { ...user, is_active: 1 },
          csrfToken,
          googleEnabled,
        });
      } catch (err) {
        const jwtErrorNames = new Set(['JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError']);
        if (jwtErrorNames.has(err?.name)) {
          clearStaleAuthCookie(res);
        } else {
          return next(err);
        }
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
    if (password.length < 8 || password.length > 256) {
      return res.status(400).json({ error: 'Password must be between 8 and 256 characters.' });
    }

    if (isProtectedMainAdminEmail(email)) {
      return res.status(403).json({
        error: 'This email address is reserved for the protected primary Main Admin account.',
        code: 'PROTECTED_MAIN_ADMIN',
      });
    }
    const existing = await db.queryOne(
      'SELECT id, account_status FROM users WHERE LOWER(email) = ?',
      [email]
    );
    if (existing) {
      const existingStatus = String(existing.account_status || '').toLowerCase();
      if (existingStatus === 'banned') {
        return res.status(403).json({
          error: 'This email address is associated with a permanently banned account.',
          code: 'ACCOUNT_BANNED',
        });
      }
      if (existingStatus === 'suspended') {
        return res.status(403).json({
          error: 'This email address is associated with a suspended account.',
          code: 'ACCOUNT_SUSPENDED',
        });
      }
      if (existingStatus === 'pending_approval') {
        return res.status(409).json({
          error: 'An account with this email is already registered and awaiting administrator approval.',
          code: 'PENDING_APPROVAL',
        });
      }
      if (existingStatus === 'rejected') {
        return res.status(403).json({
          error: 'Registration for this email was previously rejected by an administrator.',
          code: 'ACCOUNT_REJECTED',
        });
      }
      if (existingStatus === 'deleted') {
        return res.status(403).json({
          error: 'This email address cannot be re-registered without administrator review.',
          code: 'ACCOUNT_DELETED',
        });
      }
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const now = new Date().toISOString();
    const user = {
      id: crypto.randomUUID(),
      name: name.slice(0, 80),
      email,
      role: 'user',
      auth_provider: 'local',
      account_status: 'pending_approval',
      approval_status: 'pending',
      created_at: now,
    };
    const passwordHash = await hashPassword(password);

    try {
      await db.execute(
        `INSERT INTO users
          (id, name, email, password_hash, role, is_active, auth_provider, created_at,
           account_status, approval_status, session_version)
         VALUES (?, ?, ?, ?, 'user', 0, 'local', ?, 'pending_approval', 'pending', 1)`,
        [user.id, user.name, user.email, passwordHash, user.created_at]
      );
    } catch (insertErr) {
      if (
        insertErr?.code === '23505' ||
        insertErr?.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
        /UNIQUE constraint failed/i.test(insertErr?.message || '')
      ) {
        return res.status(409).json({ error: 'An account with this email already exists.' });
      }
      throw insertErr;
    }

    await recordAuditLog({
      actor: { id: user.id, email: user.email, role: 'user' },
      targetType: 'user',
      targetId: user.id,
      targetLabel: user.email,
      action: 'account_registered',
      metadata: { authProvider: 'local', approvalStatus: 'pending' },
    }).catch(() => {});

    // Do NOT issue an auth cookie until Main Admin approves the account.
    return res.status(201).json({
      pendingApproval: true,
      code: 'PENDING_APPROVAL',
      message:
        'Your account has been created and is awaiting administrator approval. You will be able to sign in once approved.',
    });
  } catch (err) {
    return next(err);
  }
}

export async function login(req, res, next) {
  try {
    const email = sanitizeEmail(req.body?.email);
    const password = String(req.body?.password || '');

    if (!email || !password || password.length > 256) {
      return res.status(400).json({ error: 'Valid email and password are required.' });
    }

    const row = await db.queryOne(
      `SELECT ${USER_SAFE_COLUMNS}, password_hash FROM users WHERE LOWER(email) = ?`,
      [email]
    );
    if (!row) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }
    if (!row.password_hash || !(await verifyPassword(password, row.password_hash))) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }
    const access = await evaluateAccountAccess(row);
    if (!access.allowed) {
      await recordAuditLog({
        actor: { id: row.id, email: row.email, role: row.role },
        targetType: 'auth',
        targetId: row.id,
        targetLabel: row.email,
        action: 'login_blocked',
        reason: access.code,
        metadata: { method: 'local' },
      }).catch(() => {});
      return res.status(access.status).json({
        error: access.message,
        code: access.code,
        ...(access.suspendedUntil ? { suspendedUntil: access.suspendedUntil } : {}),
      });
    }

    const now = new Date().toISOString();
    await db.execute('UPDATE users SET last_login_at = ?, last_activity_at = ? WHERE id = ?', [
      now,
      now,
      row.id,
    ]);

    const user = {
      id: row.id,
      name: row.name,
      email: row.email,
      role: row.role,
      is_active: 1,
      account_status: 'active',
      approval_status: 'approved',
      auth_provider: row.auth_provider || 'local',
      last_login_at: now,
      last_activity_at: now,
      session_version: Number(row.session_version ?? 1),
      created_at: row.created_at,
    };

    await migrateGuestConversationToUser(req, res, user.id);

    const token = signAuthToken(user);
    res.cookie(AUTH_COOKIE_NAME, token, getAuthCookieOptions());
    const csrfToken = issueCsrfToken(res);

    await recordAuditLog({
      actor: { id: user.id, email: user.email, role: user.role },
      targetType: 'auth',
      targetId: user.id,
      targetLabel: user.email,
      action: 'login_success',
      metadata: { method: 'local' },
    }).catch(() => {});

    return res.json({ user, csrfToken });
  } catch (err) {
    return next(err);
  }
}

export async function logout(req, res) {
  const token = req?.cookies?.[AUTH_COOKIE_NAME];
  if (token) {
    try {
      const payload = jwt.verify(token, getEffectiveJwtSecret(), { algorithms: ['HS256'] });
      if (payload?.sub && payload?.type !== 'guest') {
        // Always record the jti in the revocation denylist — revokes Main Admin sessions
        // immediately without mutating the trigger-protected users row!
        if (payload.jti) {
          await revokeJwtToken({ jti: payload.jti, userId: payload.sub, exp: payload.exp }).catch(
            () => {}
          );
        }
        // For non-protected accounts, also bump session_version to revoke all other devices.
        if (!isProtectedMainAdminEmail(payload.email)) {
          await db.execute(
            'UPDATE users SET session_version = COALESCE(session_version, 1) + 1 WHERE id = ?',
            [payload.sub]
          );
        }
      }
    } catch {
      // Invalid/expired cookie — still clear cookies below
    }
  }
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

    const stateBuf = typeof state === 'string' ? Buffer.from(state, 'utf8') : null;
    const expectedBuf = typeof expectedState === 'string' ? Buffer.from(expectedState, 'utf8') : null;
    const validState =
      Boolean(stateBuf && expectedBuf) &&
      stateBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(stateBuf, expectedBuf);
    if (!code || !validState) {
      return redirectWithError('Invalid OAuth state. Please try signing in again.');
    }

    const clientId = (process.env.GOOGLE_CLIENT_ID || GOOGLE_CLIENT_ID).trim();
    const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || GOOGLE_CLIENT_SECRET).trim();
    const redirectUri = (process.env.GOOGLE_REDIRECT_URI || GOOGLE_REDIRECT_URI).trim();

    const oauthTimeout = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(10000)
      : undefined;
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      ...(oauthTimeout ? { signal: oauthTimeout } : {}),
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

    const profileTimeout = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(10000)
      : undefined;
    const profileRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
      ...(profileTimeout ? { signal: profileTimeout } : {}),
    });
    if (!profileRes.ok) {
      return redirectWithError('Failed to fetch Google profile.');
    }
    const profile = await profileRes.json();
    const email = sanitizeEmail(profile.email);
    const googleSub = String(profile.sub || '').trim();
    if (!email || !profile.email_verified || !googleSub) {
      return redirectWithError('Google account email must be verified.');
    }

    const matchedUsers = await db.query(
      `SELECT ${USER_SAFE_COLUMNS}, google_sub FROM users WHERE LOWER(email) = ? OR (google_sub IS NOT NULL AND google_sub != '' AND google_sub = ?)`,
      [email, googleSub]
    );
    const uniqueUsers = [];
    const seenUserIds = new Set();
    for (const row of matchedUsers || []) {
      if (row && !seenUserIds.has(row.id)) {
        seenUserIds.add(row.id);
        uniqueUsers.push(row);
      }
    }
    if (uniqueUsers.length > 1) {
      await recordAuditLog({
        actor: { id: null, email, role: 'unknown' },
        targetType: 'auth',
        targetId: null,
        targetLabel: email,
        action: 'oauth_identity_conflict',
        reason: 'Google email and Google subject matched different existing user accounts.',
        metadata: { method: 'google', matchCount: uniqueUsers.length },
      }).catch(() => {});
      return redirectWithError(
        'Account identity conflict detected for this Google sign-in. Please contact support.'
      );
    }
    let user = uniqueUsers[0] || null;

    if (user) {
      // Prevent OAuth identity substitution for any account already linked to a different Google sub
      if (user.google_sub && profile.sub && String(user.google_sub) !== String(profile.sub)) {
        await recordAuditLog({
          actor: { id: null, email, role: 'unknown' },
          targetType: 'auth',
          targetId: user.id,
          targetLabel: user.email,
          action: 'oauth_replacement_blocked',
          reason: isProtectedMainAdminEmail(user.email)
            ? 'Attempted to link a different Google identity to the protected primary Main Admin.'
            : 'Attempted to sign in with a mismatched Google identity for an existing linked email.',
          metadata: { method: 'google' },
        }).catch(() => {});
        return redirectWithError(
          isProtectedMainAdminEmail(user.email)
            ? 'Google identity mismatch for the protected primary Main Admin account.'
            : 'Google identity mismatch for this account. Please use the linked Google account.'
        );
      }
      const access = await evaluateAccountAccess(user);
      if (!access.allowed) {
        await recordAuditLog({
          actor: { id: user.id, email: user.email, role: user.role },
          targetType: 'auth',
          targetId: user.id,
          targetLabel: user.email,
          action: 'login_blocked',
          reason: access.code,
          metadata: { method: 'google' },
        }).catch(() => {});
        return redirectWithError(access.message);
      }
      if (!user.google_sub && profile.sub) {
        await db.execute('UPDATE users SET google_sub = ? WHERE id = ?', [
          String(profile.sub),
          user.id,
        ]);
      }
    } else {
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const displayName = String(profile.name || email.split('@')[0]).slice(0, 80);
      try {
        await db.execute(
          `INSERT INTO users
            (id, name, email, password_hash, role, is_active, auth_provider, google_sub, created_at,
             account_status, approval_status, session_version)
           VALUES (?, ?, ?, '', 'user', 0, 'google', ?, ?, 'pending_approval', 'pending', 1)`,
          [id, displayName, email, String(profile.sub || ''), now]
        );
      } catch (insErr) {
        if (insErr?.code === '23505' || insErr?.code === 'SQLITE_CONSTRAINT_UNIQUE' || insErr?.code === 'SQLITE_CONSTRAINT') {
          return redirectWithError('An account with this email already exists. Please sign in again.');
        }
        throw insErr;
      }
      await recordAuditLog({
        actor: { id, email, role: 'user' },
        targetType: 'user',
        targetId: id,
        targetLabel: email,
        action: 'account_registered_google',
        metadata: { authProvider: 'google', approvalStatus: 'pending' },
      }).catch(() => {});
      return redirectWithError(
        'Your account has been created and is awaiting administrator approval before you can sign in.'
      );
    }

    const handoffCode = createOAuthHandoff(user.id);
    return res.redirect(
      `${frontendUrl}/?auth=google_handoff&code=${encodeURIComponent(handoffCode)}`
    );
  } catch (oauthErr) {
    console.warn('[Google OAuth Callback Error]', {
      name: oauthErr?.name || 'Error',
      code: oauthErr?.code || null,
    });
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
      `SELECT ${USER_SAFE_COLUMNS} FROM users WHERE id = ?`,
      [userId]
    );
    if (!row) {
      return res.status(401).json({ error: 'Account not found.' });
    }
    const access = await evaluateAccountAccess(row);
    if (!access.allowed) {
      return res.status(access.status).json({ error: access.message, code: access.code });
    }

    const now = new Date().toISOString();
    await db.execute('UPDATE users SET last_login_at = ?, last_activity_at = ? WHERE id = ?', [
      now,
      now,
      row.id,
    ]);

    const user = {
      id: row.id,
      name: row.name,
      email: row.email,
      role: row.role,
      is_active: 1,
      account_status: 'active',
      approval_status: 'approved',
      auth_provider: row.auth_provider || 'google',
      last_login_at: now,
      last_activity_at: now,
      session_version: Number(row.session_version ?? 1),
      created_at: row.created_at,
    };

    await migrateGuestConversationToUser(req, res, user.id);

    const token = signAuthToken(user);
    res.cookie(AUTH_COOKIE_NAME, token, getAuthCookieOptions());
    const csrfToken = issueCsrfToken(res);

    await recordAuditLog({
      actor: { id: user.id, email: user.email, role: user.role },
      targetType: 'auth',
      targetId: user.id,
      targetLabel: user.email,
      action: 'login_success',
      metadata: { method: 'google' },
    }).catch(() => {});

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
