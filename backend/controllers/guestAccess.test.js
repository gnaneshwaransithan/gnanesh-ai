import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import db, { closeDatabase, initDatabase } from '../database/db.js';
await initDatabase();
import {
  consumeGuestQuota,
  getOrCreateGuestSession,
  hashPassword,
  refundGuestQuota,
  requireAuth,
  signGuestToken,
} from '../middleware/auth.js';
import { getConversation, listConversations, safeParseAttachments, sendChatMessage } from './chatController.js';
import { createOAuthHandoff, googleAuthExchange, login, logout } from './authController.js';
import { getHealth } from './healthController.js';

function createMockRes() {
  const cookies = {};
  const clearedCookies = [];
  return {
    statusCode: 200,
    body: null,
    cookies,
    clearedCookies,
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
  };
}

test('persistent guest quota enforces 15-message limit across refreshes and parallel races', async () => {
  const res = createMockRes();
  const session = await getOrCreateGuestSession({ cookies: {} }, res);
  assert.equal(session.dailyLimit, 15);
  assert.equal(session.usedToday, 0);
  assert.equal(session.remainingToday, 15);
  assert.ok(res.cookies.gnanesh_guest?.value);

  const guestCookie = res.cookies.gnanesh_guest.value;

  // Send 14 prompts
  for (let i = 1; i <= 14; i += 1) {
    const q = await consumeGuestQuota(session.id);
    assert.equal(q.allowed, true);
    assert.equal(q.usedToday, i);
    assert.equal(q.remainingToday, 15 - i);
  }

  // Simulate page refresh before 15th prompt
  const refreshed = await getOrCreateGuestSession(
    { cookies: { gnanesh_guest: guestCookie } },
    createMockRes()
  );
  assert.equal(refreshed.id, session.id);
  assert.equal(refreshed.usedToday, 14);
  assert.equal(refreshed.remainingToday, 1);

  // Parallel race on the 15th slot: only one succeeds, the other is rejected
  const [r1, r2] = await Promise.all([
    consumeGuestQuota(session.id),
    consumeGuestQuota(session.id),
  ]);
  const allowedCount = [r1, r2].filter((r) => r.allowed).length;
  const blockedCount = [r1, r2].filter((r) => !r.allowed).length;
  assert.equal(allowedCount, 1);
  assert.equal(blockedCount, 1);

  // 16th+ attempt stays rejected
  const sixteenth = await consumeGuestQuota(session.id);
  assert.equal(sixteenth.allowed, false);
  assert.equal(sixteenth.remainingToday, 0);
  assert.equal(sixteenth.limitReached, true);

  // Refresh after exhaustion still shows 0 remaining
  const afterExhaust = await getOrCreateGuestSession(
    { cookies: { gnanesh_guest: guestCookie } },
    createMockRes()
  );
  assert.equal(afterExhaust.remainingToday, 0);
  assert.equal(afterExhaust.limitReached, true);
});

test('guest can access 1 conversation, cannot create a 2nd, and gets 429 on 16th prompt', async () => {
  const guestId = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.execute(
    'INSERT INTO guest_sessions (id, daily_count, quota_date, created_at, updated_at) VALUES (?, 15, ?, ?, ?)',
    [guestId, now.slice(0, 10), now, now]
  );

  const convId = crypto.randomUUID();
  await db.execute(
    `INSERT INTO conversations (id, user_id, guest_id, title, mode, language_hint, model, created_at, updated_at)
     VALUES (?, NULL, ?, 'Guest Chat', 'chat', 'auto', 'gemini-3.5-flash', ?, ?)`,
    [convId, guestId, now, now]
  );
  await db.execute(
    `INSERT INTO messages (id, conversation_id, role, content, attachments_json, created_at)
     VALUES (?, ?, 'user', 'Hello guest', NULL, ?)`,
    [crypto.randomUUID(), convId, now]
  );

  // List returns the 1 guest conversation
  const listRes = createMockRes();
  await listConversations({ isGuest: true, guest: { id: guestId } }, listRes, () => {});
  assert.equal(listRes.body.conversations.length, 1);
  assert.equal(listRes.body.conversations[0].id, convId);

  // Get returns its messages
  const getRes = createMockRes();
  await getConversation(
    { isGuest: true, guest: { id: guestId }, params: { id: convId } },
    getRes,
    () => {}
  );
  assert.equal(getRes.statusCode, 200);
  assert.equal(getRes.body.messages.length, 1);

  // Attempting to use a different conversationId is rejected with 403
  const secondConvRes = createMockRes();
  await sendChatMessage(
    {
      isGuest: true,
      guest: { id: guestId },
      body: { conversationId: crypto.randomUUID(), message: 'Second chat attempt' },
    },
    secondConvRes,
    () => {}
  );
  assert.equal(secondConvRes.statusCode, 403);
  assert.equal(secondConvRes.body.code, 'GUEST_ONE_CONVERSATION');

  // Sending 16th prompt on existing conversation is rejected with 429
  const limitRes = createMockRes();
  await sendChatMessage(
    {
      isGuest: true,
      guest: { id: guestId },
      body: { conversationId: convId, message: '16th message' },
    },
    limitRes,
    () => {}
  );
  assert.equal(limitRes.statusCode, 429);
  assert.equal(limitRes.body.code, 'GUEST_LIMIT_REACHED');
});

test('requireAuth rejects unauthenticated requests for protected sections even in local dev', async () => {
  const res = createMockRes();
  let nextCalled = false;
  await requireAuth({ cookies: {} }, res, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
});

test('login and Google OAuth exchange migrate guest conversation without overwriting existing account history', async () => {
  const userId = crypto.randomUUID();
  const email = `migrate-${userId.slice(0, 8)}@example.com`;
  const now = new Date().toISOString();
  const pwHash = await hashPassword('StrongPassword123!');

  await db.execute(
    `INSERT INTO users (id, name, email, password_hash, role, auth_provider, created_at)
     VALUES (?, 'Migrate User', ?, ?, 'user', 'local', ?)`,
    [userId, email, pwHash, now]
  );

  // Existing authenticated conversation
  const existingUserConvId = crypto.randomUUID();
  await db.execute(
    `INSERT INTO conversations (id, user_id, guest_id, title, mode, language_hint, model, created_at, updated_at)
     VALUES (?, ?, NULL, 'Existing Account Chat', 'chat', 'auto', 'gemini-3.5-flash', ?, ?)`,
    [existingUserConvId, userId, now, now]
  );

  // Guest conversation created before login
  const guestId = crypto.randomUUID();
  const guestConvId = crypto.randomUUID();
  await db.execute(
    `INSERT INTO conversations (id, user_id, guest_id, title, mode, language_hint, model, created_at, updated_at)
     VALUES (?, NULL, ?, 'Guest Pre-Login Chat', 'chat', 'auto', 'gemini-3.5-flash', ?, ?)`,
    [guestConvId, guestId, now, now]
  );

  const guestCookie = signGuestToken(guestId);
  const loginRes = createMockRes();
  await login(
    {
      cookies: { gnanesh_guest: guestCookie },
      body: { email, password: 'StrongPassword123!' },
    },
    loginRes,
    () => {}
  );
  assert.equal(loginRes.statusCode, 200);
  assert.ok(loginRes.clearedCookies.some((c) => c.name === 'gnanesh_guest'));

  // Both conversations now belong to userId
  const userConvs = await db.query(
    'SELECT id, guest_id FROM conversations WHERE user_id = ?',
    [userId]
  );
  assert.equal(userConvs.length, 2);
  assert.ok(userConvs.some((c) => c.id === existingUserConvId));
  assert.ok(userConvs.some((c) => c.id === guestConvId && c.guest_id === null));

  // Google OAuth exchange also migrates guest conversation
  const guestId2 = crypto.randomUUID();
  const guestConvId2 = crypto.randomUUID();
  await db.execute(
    `INSERT INTO conversations (id, user_id, guest_id, title, mode, language_hint, model, created_at, updated_at)
     VALUES (?, NULL, ?, 'Guest Google Chat', 'chat', 'auto', 'gemini-3.5-flash', ?, ?)`,
    [guestConvId2, guestId2, now, now]
  );
  const handoffCode = createOAuthHandoff(userId, 60_000);
  const exRes = createMockRes();
  await googleAuthExchange(
    { cookies: { gnanesh_guest: signGuestToken(guestId2) }, body: { code: handoffCode } },
    exRes,
    () => {}
  );
  assert.equal(exRes.statusCode, 200);
  assert.equal(exRes.body.authenticated, true);

  const allConvs = await db.query('SELECT id FROM conversations WHERE user_id = ?', [userId]);
  assert.equal(allConvs.length, 3);

  // Logout clears auth and CSRF cookies
  const logoutRes = createMockRes();
  logout({}, logoutRes);
  assert.equal(logoutRes.body.loggedOut, true);
  assert.ok(logoutRes.clearedCookies.some((c) => c.name === 'gnanesh_token'));
  assert.ok(logoutRes.clearedCookies.some((c) => c.name === 'gnanesh_csrf'));
});

test('safeParseAttachments handles malformed JSON, null, and non-array payloads safely', () => {
  assert.deepEqual(safeParseAttachments(null), []);
  assert.deepEqual(safeParseAttachments(''), []);
  assert.deepEqual(safeParseAttachments('{bad json'), []);
  assert.deepEqual(safeParseAttachments('{"not":"an array"}'), []);
  assert.deepEqual(safeParseAttachments('[{"name":"a.js"}]'), [{ name: 'a.js' }]);
});

test('guest quota is refunded on upstream 503 before tokens and not refunded after tokens or on 400', async () => {
  const origFetch = globalThis.fetch;
  const origKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';

  const guestId = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.execute(
    'INSERT INTO guest_sessions (id, daily_count, quota_date, created_at, updated_at) VALUES (?, 5, ?, ?, ?)',
    [guestId, now.slice(0, 10), now, now]
  );

  // 1) Non-streaming 503 -> refunds quota back to 5
  globalThis.fetch = async () => ({
    ok: false,
    status: 503,
    statusText: 'Service Unavailable',
    body: { cancel: async () => {} },
    json: async () => ({ error: { message: 'High demand' } }),
  });

  try {
    const res503 = createMockRes();
    await sendChatMessage(
      {
        isGuest: true,
        guest: { id: guestId },
        body: { message: 'Hello during 503', stream: false },
      },
      res503,
      () => {}
    );
    assert.equal(res503.statusCode, 503);
    assert.equal(res503.body.guest.usedToday, 5);
    assert.equal(res503.body.guest.remainingToday, 10);

    // 2) Non-streaming 400 -> NOT refunded (count becomes 6)
    globalThis.fetch = async () => ({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      json: async () => ({ error: { message: 'Bad payload' } }),
    });
    let err400 = null;
    await sendChatMessage(
      {
        isGuest: true,
        guest: { id: guestId },
        body: { message: 'Hello during 400', stream: false },
      },
      createMockRes(),
      (e) => {
        err400 = e;
      }
    );
    assert.equal(err400?.status, 400);
    const rowAfter400 = await db.queryOne('SELECT daily_count FROM guest_sessions WHERE id = ?', [guestId]);
    assert.equal(rowAfter400.daily_count, 6);

    // 3) SSE stream delivers a token then fails -> NOT refunded (count becomes 7)
    const encoder = new TextEncoder();
    let chunkNum = 0;
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      body: new ReadableStream({
        pull(controller) {
          chunkNum += 1;
          if (chunkNum === 1) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Partial' }] } }] })}\n\n`
              )
            );
          } else {
            controller.error(Object.assign(new Error('Late failure'), { status: 503 }));
          }
        },
      }),
    });

    const sseEvents = [];
    const sseRes = {
      setHeader() {},
      flushHeaders() {},
      on() {},
      write(chunk) {
        sseEvents.push(chunk);
      },
      end() {},
    };
    await sendChatMessage(
      {
        isGuest: true,
        guest: { id: guestId },
        socket: {},
        body: { message: 'Stream partial then fail', stream: true },
      },
      sseRes,
      () => {}
    );
    const rowAfterPartial = await db.queryOne('SELECT daily_count FROM guest_sessions WHERE id = ?', [guestId]);
    assert.equal(rowAfterPartial.daily_count, 7);
    assert.ok(sseEvents.some((e) => e.includes('event: error')));
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
  }
});

test('concurrent refundGuestQuota calls stay bounded at 0 and remain consistent', async () => {
  const guestId = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.execute(
    'INSERT INTO guest_sessions (id, daily_count, quota_date, created_at, updated_at) VALUES (?, 2, ?, ?, ?)',
    [guestId, now.slice(0, 10), now, now]
  );

  await Promise.all([
    refundGuestQuota(guestId),
    refundGuestQuota(guestId),
    refundGuestQuota(guestId),
    refundGuestQuota(guestId),
  ]);

  const row = await db.queryOne('SELECT daily_count FROM guest_sessions WHERE id = ?', [guestId]);
  assert.equal(row.daily_count, 0);
});

test('503 after retry removes only the failed guest user message, preserves prior history, and keeps message if tokens delivered', async () => {
  const origFetch = globalThis.fetch;
  const origKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';

  const guestId = crypto.randomUUID();
  const convId = crypto.randomUUID();
  const prevMsgId = crypto.randomUUID();
  const now = new Date().toISOString();

  await db.execute(
    'INSERT INTO guest_sessions (id, daily_count, quota_date, created_at, updated_at) VALUES (?, 1, ?, ?, ?)',
    [guestId, now.slice(0, 10), now, now]
  );
  await db.execute(
    `INSERT INTO conversations (id, user_id, guest_id, title, mode, language_hint, model, created_at, updated_at)
     VALUES (?, NULL, ?, 'Existing Guest Chat', 'chat', 'auto', 'gemini-3.5-flash', ?, ?)`,
    [convId, guestId, now, now]
  );
  await db.execute(
    `INSERT INTO messages (id, conversation_id, role, content, attachments_json, created_at)
     VALUES (?, ?, 'user', 'Previous prompt', NULL, ?)`,
    [prevMsgId, convId, now]
  );

  try {
    // 1) SSE 503 before any tokens -> refunds quota & deletes ONLY the failed prompt, keeping prevMsgId
    globalThis.fetch = async () => ({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      body: { cancel: async () => {} },
      json: async () => ({ error: { message: 'High demand' } }),
    });

    const sseEvents = [];
    await sendChatMessage(
      {
        isGuest: true,
        guest: { id: guestId },
        socket: {},
        body: { conversationId: convId, message: 'Failed 503 prompt', stream: true },
      },
      {
        setHeader() {},
        flushHeaders() {},
        on() {},
        write(c) { sseEvents.push(c); },
        end() {},
      },
      () => {}
    );

    const quotaAfter503 = await db.queryOne('SELECT daily_count FROM guest_sessions WHERE id = ?', [guestId]);
    assert.equal(quotaAfter503.daily_count, 1);
    const msgsAfter503 = await db.query(
      'SELECT id, content FROM messages WHERE conversation_id = ?',
      [convId]
    );
    assert.equal(msgsAfter503.length, 1);
    assert.equal(msgsAfter503[0].id, prevMsgId);
    assert.ok(sseEvents.some((e) => e.includes('event: error') && e.includes('"remainingToday":14')));

    // 2) SSE delivers token then fails 503 -> does NOT delete user message and does NOT refund
    const encoder = new TextEncoder();
    let chunkNum = 0;
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      body: new ReadableStream({
        pull(controller) {
          chunkNum += 1;
          if (chunkNum === 1) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Partial token' }] } }] })}\n\n`
              )
            );
          } else {
            controller.error(Object.assign(new Error('Late error'), { status: 503 }));
          }
        },
      }),
    });

    await sendChatMessage(
      {
        isGuest: true,
        guest: { id: guestId },
        socket: {},
        body: { conversationId: convId, message: 'Partial delivered prompt', stream: true },
      },
      {
        setHeader() {},
        flushHeaders() {},
        on() {},
        write() {},
        end() {},
      },
      () => {}
    );

    const quotaAfterPartial = await db.queryOne('SELECT daily_count FROM guest_sessions WHERE id = ?', [guestId]);
    assert.equal(quotaAfterPartial.daily_count, 2);
    const msgsAfterPartial = await db.query(
      'SELECT content FROM messages WHERE conversation_id = ? ORDER BY created_at ASC',
      [convId]
    );
    assert.equal(msgsAfterPartial.length, 2);
    assert.equal(msgsAfterPartial[1].content, 'Partial delivered prompt');
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
  }
});

test('10+ concurrent first-message requests for a new guest create only 1 conversation and respect 15-msg limit', async () => {
  const origFetch = globalThis.fetch;
  const origKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: 'Concurrent ok' }] } }],
    }),
  });

  const guestId = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.execute(
    'INSERT INTO guest_sessions (id, daily_count, quota_date, created_at, updated_at) VALUES (?, 0, ?, ?, ?)',
    [guestId, now.slice(0, 10), now, now]
  );

  try {
    // 10 concurrent first-message requests (none pass conversationId)
    const firstBatch = await Promise.all(
      Array.from({ length: 10 }, (_, idx) => {
        const res = createMockRes();
        return sendChatMessage(
          {
            isGuest: true,
            guest: { id: guestId },
            body: { message: `Concurrent prompt ${idx + 1}`, stream: false },
          },
          res,
          (err) => {
            if (err) throw err;
          }
        ).then(() => res);
      })
    );

    assert.ok(firstBatch.every((r) => r.statusCode === 200));
    const convIds = new Set(firstBatch.map((r) => r.body?.conversationId));
    assert.equal(convIds.size, 1);

    const dbConvs = await db.query(
      'SELECT id FROM conversations WHERE guest_id = ? AND user_id IS NULL',
      [guestId]
    );
    assert.equal(dbConvs.length, 1);
    const winningConvId = dbConvs[0].id;
    assert.equal([...convIds][0], winningConvId);

    const userMsgs = await db.query(
      "SELECT id FROM messages WHERE conversation_id = ? AND role = 'user'",
      [winningConvId]
    );
    assert.equal(userMsgs.length, 10);

    // 7 more concurrent requests -> only 5 succeed (total 15), 2 rejected with 429
    const secondBatch = await Promise.all(
      Array.from({ length: 7 }, (_, idx) => {
        const res = createMockRes();
        return sendChatMessage(
          {
            isGuest: true,
            guest: { id: guestId },
            body: { conversationId: winningConvId, message: `Overflow prompt ${idx + 1}`, stream: false },
          },
          res,
          (err) => {
            if (err) throw err;
          }
        ).then(() => res);
      })
    );
    assert.equal(secondBatch.filter((r) => r.statusCode === 200).length, 5);
    assert.equal(secondBatch.filter((r) => r.statusCode === 429).length, 2);

    const quotaRow = await db.queryOne('SELECT daily_count FROM guest_sessions WHERE id = ?', [guestId]);
    assert.equal(quotaRow.daily_count, 15);
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
  }
});

test('guest quota is refunded and failed user message removed on Gemini 429 (MED-08)', async () => {
  const origFetch = globalThis.fetch;
  const origKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';

  const guestId = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.execute(
    'INSERT INTO guest_sessions (id, daily_count, quota_date, created_at, updated_at) VALUES (?, 0, ?, ?, ?)',
    [guestId, now.slice(0, 10), now, now]
  );

  globalThis.fetch = async () => ({
    ok: false,
    status: 429,
    statusText: 'Too Many Requests',
    headers: new Headers({ 'retry-after': '12' }),
    json: async () => ({ error: { message: 'Quota exceeded' } }),
  });

  try {
    const res = createMockRes();
    await sendChatMessage(
      {
        isGuest: true,
        guest: { id: guestId },
        body: { message: 'Trigger 429 refund', stream: false },
      },
      res,
      (err) => {
        if (err) throw err;
      }
    );
    assert.equal(res.statusCode, 429);
    const quotaRow = await db.queryOne('SELECT daily_count FROM guest_sessions WHERE id = ?', [guestId]);
    assert.equal(quotaRow.daily_count, 0);

    const msgs = await db.query(
      "SELECT id FROM messages WHERE content = 'Trigger 429 refund'"
    );
    assert.equal(msgs.length, 0);
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
  }
});

test('getHealth never places Gemini model inside ollama.models (MED-05)', async () => {
  const origEnv = process.env.NODE_ENV;
  const origProvider = process.env.AI_PROVIDER;
  const origKey = process.env.GEMINI_API_KEY;
  process.env.NODE_ENV = 'production';
  process.env.AI_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'test-key';

  try {
    const res = createMockRes();
    await getHealth({}, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.provider, 'gemini');
    assert.equal(res.body.ollama.connected, false);
    assert.deepEqual(res.body.ollama.models, []);
    assert.equal(
      res.body.ollama.models.some((m) => String(m?.name || '').toLowerCase().includes('gemini')),
      false
    );
  } finally {
    if (origEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origEnv;
    if (origProvider === undefined) delete process.env.AI_PROVIDER;
    else process.env.AI_PROVIDER = origProvider;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
  }
});

test('Batch 4: sendChatMessage regenerate=true replaces trailing turn without duplicates', async () => {
  const origFetch = globalThis.fetch;
  const origKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  const userId = crypto.randomUUID();
  const convId = crypto.randomUUID();
  const now = new Date().toISOString();
  const msg1Id = crypto.randomUUID();
  const msg2Id = crypto.randomUUID();
  const msg3Id = crypto.randomUUID();
  const msg4Id = crypto.randomUUID();

  await db.execute(
    `INSERT INTO users (id, name, email, password_hash, role, auth_provider, created_at)
     VALUES (?, 'Regen User', ?, 'hash', 'user', 'local', ?)`,
    [userId, `regen-${userId.slice(0, 8)}@example.com`, now]
  );
  await db.execute(
    `INSERT INTO conversations (id, user_id, guest_id, title, mode, language_hint, model, created_at, updated_at)
     VALUES (?, ?, NULL, 'Regen Test', 'chat', 'auto', 'gemini-3.5-flash', ?, ?)`,
    [convId, userId, now, now]
  );
  await db.execute(
    `INSERT INTO messages (id, conversation_id, role, content, attachments_json, created_at) VALUES (?, ?, 'user', 'First Q', NULL, ?)`,
    [msg1Id, convId, new Date(Date.now() - 4000).toISOString()]
  );
  await db.execute(
    `INSERT INTO messages (id, conversation_id, role, content, attachments_json, created_at) VALUES (?, ?, 'assistant', 'First A', NULL, ?)`,
    [msg2Id, convId, new Date(Date.now() - 3000).toISOString()]
  );
  await db.execute(
    `INSERT INTO messages (id, conversation_id, role, content, attachments_json, created_at) VALUES (?, ?, 'user', 'Second Q', NULL, ?)`,
    [msg3Id, convId, new Date(Date.now() - 2000).toISOString()]
  );
  await db.execute(
    `INSERT INTO messages (id, conversation_id, role, content, attachments_json, created_at) VALUES (?, ?, 'assistant', 'Old Second A', NULL, ?)`,
    [msg4Id, convId, new Date(Date.now() - 1000).toISOString()]
  );

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: 'Fresh Second A' }] } }],
    }),
  });

  try {
    const res = createMockRes();
    await sendChatMessage(
      {
        isGuest: false,
        user: { id: userId },
        body: { conversationId: convId, message: 'Second Q', stream: false, regenerate: true },
      },
      res,
      (err) => {
        if (err) throw err;
      }
    );
    assert.equal(res.statusCode, 200);
    const rows = await db.query(
      'SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY created_at ASC',
      [convId]
    );
    assert.equal(rows.length, 4);
    assert.deepEqual(rows.map((r) => r.content), ['First Q', 'First A', 'Second Q', 'Fresh Second A']);
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
  }
});

test('Batch 4: initDatabase -> closeDatabase -> initDatabase cycle works cleanly on local test DB', async () => {
  await initDatabase();
  const r1 = await db.queryOne('SELECT 1 AS ok');
  assert.equal(r1.ok, 1);

  await closeDatabase();
  await initDatabase();

  const r2 = await db.queryOne('SELECT 1 AS ok');
  assert.equal(r2.ok, 1);
});

test('Batch 5: Gemini 429 followed by Ollama fallback failure still refunds guest quota and removes failed prompt', async () => {
  const origFetch = globalThis.fetch;
  const origKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  const guestId = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.execute(
    'INSERT INTO guest_sessions (id, daily_count, quota_date, created_at, updated_at) VALUES (?, 0, ?, ?, ?)',
    [guestId, now.slice(0, 10), now, now]
  );
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/tags')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ models: [{ name: 'qwen2.5-coder:3b' }] }),
      };
    }
    if (u.includes('/api/chat')) {
      return {
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        text: async () => 'Ollama crashed',
      };
    }
    return {
      ok: false,
      status: 429,
      statusText: 'Too Many Requests',
      headers: new Headers(),
      json: async () => ({ error: { message: 'Quota exceeded' } }),
    };
  };

  try {
    const res = createMockRes();
    await sendChatMessage(
      {
        isGuest: true,
        guest: { id: guestId },
        body: { message: 'Fallback failure refund test', stream: false },
      },
      res,
      (err) => {
        if (err) throw err;
      }
    );
    assert.ok(res.statusCode === 502 || res.statusCode === 503 || res.statusCode === 429);
    const quotaRow = await db.queryOne('SELECT daily_count FROM guest_sessions WHERE id = ?', [guestId]);
    assert.equal(quotaRow.daily_count, 0);
    const msgs = await db.query("SELECT id FROM messages WHERE content = 'Fallback failure refund test'");
    assert.equal(msgs.length, 0);
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
  }
});

test('Item #12: regenerate=true preserves original DB turn when AI generation fails', async () => {
  const origFetch = globalThis.fetch;
  const origKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  const guestId = crypto.randomUUID();
  const convId = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.execute(
    'INSERT INTO guest_sessions (id, daily_count, quota_date, created_at, updated_at) VALUES (?, 1, ?, ?, ?)',
    [guestId, now.slice(0, 10), now, now]
  );
  await db.execute(
    "INSERT INTO conversations (id, user_id, guest_id, title, mode, language_hint, model, created_at, updated_at) VALUES (?, NULL, ?, 'Regen Safe', 'chat', 'auto', 'gemini-2.5-flash', ?, ?)",
    [convId, guestId, now, now]
  );
  await db.execute(
    "INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, 'user', 'Keep My Q', ?)",
    [crypto.randomUUID(), convId, '2026-01-01T00:00:01.000Z']
  );
  await db.execute(
    "INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, 'assistant', 'Keep My A', ?)",
    [crypto.randomUUID(), convId, '2026-01-01T00:00:02.000Z']
  );

  globalThis.fetch = async (url) => {
    if (String(url).includes('/api/tags')) {
      return { ok: false, status: 503, text: async () => 'no ollama' };
    }
    return {
      ok: false,
      status: 429,
      statusText: 'Too Many Requests',
      headers: new Headers(),
      json: async () => ({ error: { message: 'Quota exceeded' } }),
    };
  };

  try {
    const res = createMockRes();
    await sendChatMessage(
      {
        isGuest: true,
        guest: { id: guestId },
        body: { conversationId: convId, message: 'Keep My Q', regenerate: true, stream: false },
      },
      res,
      (err) => {
        if (err) throw err;
      }
    );
    assert.ok(res.statusCode >= 400);
    const rows = await db.query(
      'SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, id ASC',
      [convId]
    );
    assert.deepEqual(
      rows.map((r) => r.content),
      ['Keep My Q', 'Keep My A']
    );
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
  }
});
