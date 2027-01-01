import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import db, { initDatabase } from '../database/db.js';
await initDatabase();
import { hashPassword, requireAuth } from '../middleware/auth.js';
import { createProject, updateProject } from './projectController.js';
import jwt from 'jsonwebtoken';
import { getEffectiveJwtSecret } from '../middleware/auth.js';
import { requireCsrf } from '../middleware/csrf.js';
import {
  consumeOAuthHandoff,
  createOAuthHandoff,
  getSession,
  googleAuthCallback,
  googleAuthExchange,
  login,
} from './authController.js';

function createMockRes() {
  const cookies = {};
  const res = {
    statusCode: 200,
    body: null,
    redirectUrl: null,
    cookies,
    clearedCookies: [],
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    cookie(name, value, options) {
      this.cookies[name] = { value, options };
      return this;
    },
    clearCookie(name, options) {
      this.clearedCookies.push({ name, options });
      return this;
    },
    redirect(url) {
      this.redirectUrl = url;
      return this;
    },
  };
  return res;
}

test('OAuth handoff enforces single-use atomic consumption, expiry, and invalid code rejection', async () => {
  const code = createOAuthHandoff('user-123', 60_000);
  assert.ok(typeof code === 'string' && code.length >= 32);

  // First consume succeeds
  assert.equal(consumeOAuthHandoff(code), 'user-123');
  // Reuse fails
  assert.equal(consumeOAuthHandoff(code), null);

  // Invalid / malformed codes fail
  assert.equal(consumeOAuthHandoff(''), null);
  assert.equal(consumeOAuthHandoff('short'), null);
  assert.equal(consumeOAuthHandoff('x'.repeat(43)), null);

  // Expired code fails
  const expiredCode = createOAuthHandoff('user-456', -1);
  assert.equal(consumeOAuthHandoff(expiredCode), null);
});

test('googleAuthExchange sets auth & CSRF cookies and rejects reused or invalid codes', async () => {
  const origQueryOne = db.queryOne;
  const userId = crypto.randomUUID();
  const mockUser = {
    id: userId,
    name: 'Test Google User',
    email: 'google-test@example.com',
    role: 'user',
    auth_provider: 'google',
    created_at: new Date().toISOString(),
  };

  db.queryOne = async (sql, params) => {
    if (sql.includes('WHERE id = ?') && params[0] === userId) {
      return mockUser;
    }
    return null;
  };

  try {
    const code = createOAuthHandoff(userId, 60_000);
    const req = { body: { code } };
    const res = createMockRes();
    let nextErr = null;

    await googleAuthExchange(req, res, (e) => {
      nextErr = e;
    });

    assert.equal(nextErr, null);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body?.authenticated, true);
    assert.equal(res.body?.user?.email, 'google-test@example.com');
    assert.ok(res.body?.csrfToken);
    assert.ok(res.cookies.gnanesh_token?.value);
    assert.equal(res.cookies.gnanesh_token.options.httpOnly, true);
    assert.ok(res.cookies.gnanesh_csrf?.value);

    // Reusing the exact same code fails with 401
    const replayRes = createMockRes();
    await googleAuthExchange({ body: { code } }, replayRes, () => {});
    assert.equal(replayRes.statusCode, 401);
    assert.equal(replayRes.cookies.gnanesh_token, undefined);

    // Invalid code fails with 401
    const badRes = createMockRes();
    await googleAuthExchange({ body: { code: 'invalid_code_value_that_does_not_exist_123456' } }, badRes, () => {});
    assert.equal(badRes.statusCode, 401);
  } finally {
    db.queryOne = origQueryOne;
  }
});

test('googleAuthCallback redirects with opaque handoff code and never puts tokens in URL', async () => {
  const origFetch = globalThis.fetch;
  const origQuery = db.query;
  const origQueryOne = db.queryOne;
  const origExecute = db.execute;
  const origClientId = process.env.GOOGLE_CLIENT_ID;
  const origClientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const origFrontend = process.env.FRONTEND_URL;

  process.env.GOOGLE_CLIENT_ID = 'test-client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
  process.env.FRONTEND_URL = 'https://gnanesh-ai.pages.dev';

  const mockUser = {
    id: crypto.randomUUID(),
    name: 'Callback User',
    email: 'callback@example.com',
    role: 'user',
    auth_provider: 'google',
    created_at: new Date().toISOString(),
  };

  db.query = async () => [mockUser];
  db.queryOne = async () => mockUser;
  db.execute = async () => ({ changes: 1 });

  globalThis.fetch = async (url) => {
    if (String(url).includes('oauth2.googleapis.com/token')) {
      return { ok: true, json: async () => ({ access_token: 'SECRET_ACCESS_TOKEN' }) };
    }
    return {
      ok: true,
      json: async () => ({
        sub: 'google-sub-123',
        email: 'callback@example.com',
        email_verified: true,
        name: 'Callback User',
      }),
    };
  };

  try {
    const req = {
      query: { code: 'google-auth-code', state: 'oauth-state-abc' },
      cookies: { gnanesh_oauth_state: 'oauth-state-abc' },
    };
    const res = createMockRes();
    await googleAuthCallback(req, res);

    assert.ok(res.redirectUrl);
    const parsed = new URL(res.redirectUrl);
    assert.equal(parsed.origin, 'https://gnanesh-ai.pages.dev');
    assert.equal(parsed.searchParams.get('auth'), 'google_handoff');
    const handoffCode = parsed.searchParams.get('code');
    assert.ok(handoffCode && handoffCode.length >= 32);
    assert.ok(!res.redirectUrl.includes('SECRET_ACCESS_TOKEN'));
    assert.ok(!res.redirectUrl.includes('google-auth-code'));
    assert.equal(consumeOAuthHandoff(handoffCode), mockUser.id);
  } finally {
    globalThis.fetch = origFetch;
    db.query = origQuery;
    db.queryOne = origQueryOne;
    db.execute = origExecute;
    if (origClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = origClientId;
    if (origClientSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = origClientSecret;
    if (origFrontend === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = origFrontend;
  }
});

test('googleAuthCallback rejects split email and google_sub account conflict (LOW-03)', async () => {
  const origFetch = globalThis.fetch;
  const origQuery = db.query;
  const origExecute = db.execute;
  const origClientId = process.env.GOOGLE_CLIENT_ID;
  const origClientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const origFrontend = process.env.FRONTEND_URL;

  process.env.GOOGLE_CLIENT_ID = 'test-client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
  process.env.FRONTEND_URL = 'https://gnanesh-ai.pages.dev';

  db.query = async () => [
    { id: 'user-a', email: 'split@example.com', google_sub: 'other-sub', role: 'user' },
    { id: 'user-b', email: 'other@example.com', google_sub: 'google-sub-999', role: 'user' },
  ];
  db.execute = async () => ({ changes: 1 });

  globalThis.fetch = async (url) => {
    if (String(url).includes('oauth2.googleapis.com/token')) {
      return { ok: true, json: async () => ({ access_token: 'TOKEN' }) };
    }
    return {
      ok: true,
      json: async () => ({
        sub: 'google-sub-999',
        email: 'split@example.com',
        email_verified: true,
        name: 'Split User',
      }),
    };
  };

  try {
    const req = {
      query: { code: 'google-auth-code', state: 'oauth-state-split' },
      cookies: { gnanesh_oauth_state: 'oauth-state-split' },
    };
    const res = createMockRes();
    await googleAuthCallback(req, res);
    assert.ok(res.redirectUrl);
    const parsed = new URL(res.redirectUrl);
    assert.match(parsed.searchParams.get('auth_error') || '', /identity conflict/i);
  } finally {
    globalThis.fetch = origFetch;
    db.query = origQuery;
    db.execute = origExecute;
    if (origClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = origClientId;
    if (origClientSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = origClientSecret;
    if (origFrontend === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = origFrontend;
  }
});

test('existing email/password login remains intact', async () => {
  const origQueryOne = db.queryOne;
  const passwordHash = await hashPassword('CorrectHorseBatteryStaple!');
  db.queryOne = async () => ({
    id: 'local-user-1',
    name: 'Local User',
    email: 'local@example.com',
    password_hash: passwordHash,
    role: 'user',
    auth_provider: 'local',
    created_at: new Date().toISOString(),
  });

  try {
    const res = createMockRes();
    await login(
      { body: { email: 'local@example.com', password: 'CorrectHorseBatteryStaple!' } },
      res,
      () => {}
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body?.user?.email, 'local@example.com');
    assert.ok(res.cookies.gnanesh_token?.value);
    assert.ok(res.cookies.gnanesh_csrf?.value);
  } finally {
    db.queryOne = origQueryOne;
  }
});

test('requireCsrf allows /auth/google/exchange from allowed origin and blocks unknown origin', () => {
  let calledNext = false;
  const okRes = createMockRes();
  requireCsrf(
    { method: 'POST', path: '/auth/google/exchange', headers: {}, cookies: {} },
    okRes,
    () => {
      calledNext = true;
    }
  );
  assert.equal(calledNext, true);

  let blockedNext = false;
  const badRes = createMockRes();
  requireCsrf(
    {
      method: 'POST',
      path: '/auth/google/exchange',
      headers: { origin: 'https://evil.example' },
      cookies: {},
    },
    badRes,
    () => {
      blockedNext = true;
    }
  );
  assert.equal(blockedNext, false);
  assert.equal(badRes.statusCode, 403);
});

test('wrong password on banned account returns generic 401 without leaking status (LOW-01)', async () => {
  const origQueryOne = db.queryOne;
  const passwordHash = await hashPassword('CorrectPassword123!');
  db.queryOne = async () => ({
    id: 'banned-user-1',
    name: 'Banned User',
    email: 'banned@example.com',
    password_hash: passwordHash,
    role: 'user',
    is_active: 0,
    account_status: 'banned',
    approval_status: 'approved',
    auth_provider: 'local',
    created_at: new Date().toISOString(),
  });

  try {
    const res = createMockRes();
    await login(
      { body: { email: 'banned@example.com', password: 'WrongPassword!' } },
      res,
      () => {}
    );
    assert.equal(res.statusCode, 401);
    assert.equal(res.body?.error, 'Invalid email or password.');
    assert.equal(res.body?.code, undefined);
  } finally {
    db.queryOne = origQueryOne;
  }
});

test('requireAuth forwards DB errors to next(err) instead of masking as 401 (LOW-02)', async () => {
  const origDbUrl = process.env.DATABASE_URL;
  const origQueryOne = db.queryOne;
  process.env.DATABASE_URL = 'postgres://user:pass@127.0.0.1:5432/gnanesh_ai_local';
  const validToken = jwt.sign(
    { sub: 'u-db-err', role: 'user', sv: 1, jti: 'jti-db-err' },
    getEffectiveJwtSecret(),
    { algorithm: 'HS256', expiresIn: '5m' }
  );
  const dbFailure = Object.assign(new Error('Connection terminated'), { code: 'ECONNRESET' });
  db.queryOne = async () => {
    throw dbFailure;
  };

  try {
    let forwarded = null;
    const res = createMockRes();
    await requireAuth({ cookies: { gnanesh_token: validToken } }, res, (err) => {
      forwarded = err;
    });
    assert.equal(forwarded, dbFailure);
    assert.equal(res.statusCode, 200);
  } finally {
    db.queryOne = origQueryOne;
    if (origDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = origDbUrl;
  }
});

test('projectController validates files array and activeFile (LOW-12)', async () => {
  const res1 = createMockRes();
  await createProject(
    { user: { id: 'u-1' }, body: { name: 'Bad', files: 'not-array' } },
    res1,
    () => {}
  );
  assert.equal(res1.statusCode, 400);

  const res2 = createMockRes();
  await createProject(
    { user: { id: 'u-1' }, body: { name: 'Bad', files: [{ name: '', content: 'x' }] } },
    res2,
    () => {}
  );
  assert.equal(res2.statusCode, 400);

  const res3 = createMockRes();
  await updateProject(
    {
      user: { id: 'u-1' },
      params: { id: 'p-1' },
      body: { name: 'Bad', activeFile: { bad: true }, files: [] },
    },
    res3,
    () => {}
  );
  assert.equal(res3.statusCode, 400);
});

test('Batch 5: getSession forwards DB errors without clearing valid auth cookie', async () => {
  const origDbUrl = process.env.DATABASE_URL;
  const origQueryOne = db.queryOne;
  process.env.DATABASE_URL = 'postgres://user:pass@127.0.0.1:5432/gnanesh_ai_local';
  const validToken = jwt.sign(
    { sub: 'u-sess-db-err', role: 'user', sv: 1, jti: 'jti-sess-db-err' },
    getEffectiveJwtSecret(),
    { algorithm: 'HS256', expiresIn: '5m' }
  );
  const dbErr = Object.assign(new Error('DB temporarily unavailable'), { code: 'ECONNRESET' });
  db.queryOne = async () => {
    throw dbErr;
  };
  try {
    let forwarded = null;
    const res = createMockRes();
    await getSession(
      { cookies: { gnanesh_token: validToken, gnanesh_csrf: 'tok' } },
      res,
      (err) => {
        forwarded = err;
      }
    );
    assert.equal(forwarded, dbErr);
    assert.equal(res.clearedCookies.length, 0);
  } finally {
    db.queryOne = origQueryOne;
    if (origDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = origDbUrl;
  }
});

test('Batch 5: requireCsrf returns explicit CSRF_INVALID and ORIGIN_NOT_ALLOWED codes', () => {
  const mismatchRes = createMockRes();
  requireCsrf(
    {
      method: 'POST',
      path: '/notes/items',
      headers: { 'x-csrf-token': 'wrong' },
      cookies: { gnanesh_csrf: 'right' },
    },
    mismatchRes,
    () => {}
  );
  assert.equal(mismatchRes.statusCode, 403);
  assert.equal(mismatchRes.body?.code, 'CSRF_INVALID');

  const originRes = createMockRes();
  requireCsrf(
    {
      method: 'POST',
      path: '/notes/items',
      headers: { origin: 'https://evil.example', 'x-csrf-token': 'right' },
      cookies: { gnanesh_csrf: 'right' },
    },
    originRes,
    () => {}
  );
  assert.equal(originRes.statusCode, 403);
  assert.equal(originRes.body?.code, 'ORIGIN_NOT_ALLOWED');
});
