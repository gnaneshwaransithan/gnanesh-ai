import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import db, { initDatabase } from '../database/db.js';
await initDatabase();
import { hashPassword } from '../middleware/auth.js';
import { requireCsrf } from '../middleware/csrf.js';
import {
  consumeOAuthHandoff,
  createOAuthHandoff,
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
