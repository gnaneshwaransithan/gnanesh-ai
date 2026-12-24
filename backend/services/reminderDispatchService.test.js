import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  createReminder,
  getAllDueAndMarkNotified,
  getRetryableDueReminders,
  listPushSubscriptionsForUser,
  listReminders,
  removePushSubscription,
  savePushSubscription,
} from './reminderService.js';
import {
  dispatchEmailReminder,
  dispatchWebPushReminder,
  dispatchWhatsAppReminder,
  getActiveEmailProvider,
  isEmailConfigured,
} from './reminderDispatchService.js';
import {
  dispatchReminderChannels,
  runDueReminderCycle,
} from './reminderScheduler.js';

function createTestReminderDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-rem-dispatch-'));
  const sqlite = new Database(path.join(tmpDir, 'test.db'));
  sqlite.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      created_at TEXT NOT NULL
    );
    CREATE TABLE reminders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      raw_input TEXT,
      due_at TEXT NOT NULL,
      timezone TEXT NOT NULL DEFAULT 'UTC',
      recurrence TEXT NOT NULL DEFAULT 'once',
      status TEXT NOT NULL DEFAULT 'pending',
      notify_email TEXT,
      notify_phone TEXT,
      channels_json TEXT,
      delivery_status_json TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      last_notified_at TEXT,
      completed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE push_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX idx_push_sub_user_endpoint ON push_subscriptions(user_id, endpoint);
  `);

  const client = {
    isPostgres: false,
    async query(sql, params = []) {
      return sqlite.prepare(sql).all(...params);
    },
    async queryOne(sql, params = []) {
      return sqlite.prepare(sql).get(...params) || null;
    },
    async execute(sql, params = []) {
      const info = sqlite.prepare(sql).run(...params);
      return { changes: info.changes };
    },
  };

  return {
    client,
    cleanup() {
      sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('createReminder persists email, phone, and channels with strict user isolation', async () => {
  const { client, cleanup } = createTestReminderDb();
  try {
    const pastIso = new Date(Date.now() - 60000).toISOString();
    await createReminder(
      {
        userId: 'user-1',
        title: 'Submit tax form',
        dueAt: pastIso,
        timezone: 'Asia/Kolkata',
        recurrence: 'once',
        notifyEmail: 'user1@example.com',
        notifyPhone: '+919876543210',
        channels: { inApp: true, push: true, email: true, whatsapp: false },
      },
      client
    );
    await createReminder(
      {
        userId: 'user-2',
        title: 'User 2 private reminder',
        dueAt: pastIso,
        timezone: 'UTC',
      },
      client
    );

    const u1List = await listReminders('user-1', client);
    assert.equal(u1List.length, 1);
    assert.equal(u1List[0].notify_email, 'user1@example.com');
    assert.equal(u1List[0].notify_phone, '+919876543210');
    assert.deepEqual(u1List[0].channels, {
      inApp: true,
      push: true,
      email: true,
      whatsapp: false,
    });

    // Atomic duplicate prevention across scheduler runs
    const claimed1 = await getAllDueAndMarkNotified(new Date().toISOString(), client);
    assert.equal(claimed1.length, 2);
    const claimed2 = await getAllDueAndMarkNotified(new Date().toISOString(), client);
    assert.equal(claimed2.length, 0);
  } finally {
    cleanup();
  }
});

test('push subscriptions are isolated per user and expired 410 endpoints are cleaned up', async () => {
  const { client, cleanup } = createTestReminderDb();
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  try {
    process.env.VAPID_PUBLIC_KEY = 'BTestPublicKey123';
    process.env.VAPID_PRIVATE_KEY = 'TestPrivateKey456';

    const mockDnsLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    await savePushSubscription(
      {
        userId: 'user-a',
        endpoint: 'https://push.example/sub-1',
        keys: { p256dh: 'p256dh-1', auth: 'auth-1' },
      },
      client,
      { dnsLookup: mockDnsLookup }
    );
    await savePushSubscription(
      {
        userId: 'user-b',
        endpoint: 'https://push.example/sub-2',
        keys: { p256dh: 'p256dh-2', auth: 'auth-2' },
      },
      client,
      { dnsLookup: mockDnsLookup }
    );

    const subsA = await listPushSubscriptionsForUser('user-a', client);
    assert.equal(subsA.length, 1);
    assert.equal(subsA[0].endpoint, 'https://push.example/sub-1');

    const mockWebpush = {
      setVapidDetails() {},
      async sendNotification() {
        const err = new Error('Gone');
        err.statusCode = 410;
        throw err;
      },
    };

    const res = await dispatchWebPushReminder({
      subscriptions: subsA,
      title: 'Test Push',
      dueAt: new Date().toISOString(),
      timezone: 'UTC',
      reminderId: 'rem-1',
      webpushImpl: mockWebpush,
      dnsLookup: mockDnsLookup,
      onExpiredEndpoint: (ep) => removePushSubscription('user-a', ep, client),
    });

    assert.equal(res.sent, false);
    assert.equal(res.status, 'failed');
    const subsAAfter = await listPushSubscriptionsForUser('user-a', client);
    assert.equal(subsAAfter.length, 0);
    // User B subscription untouched
    const subsBAfter = await listPushSubscriptionsForUser('user-b', client);
    assert.equal(subsBAfter.length, 1);
  } finally {
    if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = prevPub;
    if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = prevPriv;
    cleanup();
  }
});

function isolateEmailEnv(overrides = {}) {
  const keys = [
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_SECURE',
    'SMTP_USER',
    'SMTP_PASS',
    'EMAIL_FROM',
    'EMAIL_WEBHOOK_URL',
    'RESEND_API_KEY',
  ];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
}

test('dispatchEmailReminder handles unconfigured, 429 rate-limit, and transient 500 retry', async () => {
  const restoreEmailEnv = isolateEmailEnv();
  try {
    process.env.RESEND_API_KEY = '';
    const unconf = await dispatchEmailReminder({ to: 'a@b.com', title: 'Test' });
    assert.equal(unconf.sent, false);
    assert.equal(unconf.status, 'unconfigured');

    process.env.RESEND_API_KEY = 're_test_123';
    let calls429 = 0;
    const rateLimited = await dispatchEmailReminder({
      to: 'a@b.com',
      title: 'Test',
      retryDelayMs: 0,
      fetchImpl: async () => {
        calls429 += 1;
        return new Response('Too many requests', { status: 429 });
      },
    });
    assert.equal(rateLimited.sent, false);
    assert.equal(rateLimited.status, 'rate_limited');
    assert.equal(calls429, 1);

    let callsRetry = 0;
    const retried = await dispatchEmailReminder({
      to: 'a@b.com',
      title: 'Test',
      retryDelayMs: 1,
      fetchImpl: async () => {
        callsRetry += 1;
        if (callsRetry === 1) return new Response('Server error', { status: 500 });
        return new Response(JSON.stringify({ id: 'email-1' }), { status: 200 });
      },
    });
    assert.equal(retried.sent, true);
    assert.equal(retried.status, 'sent');
    assert.equal(callsRetry, 2);
  } finally {
    restoreEmailEnv();
  }
});

test('dispatchWhatsAppReminder stays safely disabled without approved template and sends template when configured', async () => {
  const prevTok = process.env.WHATSAPP_TOKEN;
  const prevId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const prevTpl = process.env.WHATSAPP_TEMPLATE_NAME;
  try {
    process.env.WHATSAPP_TOKEN = 'wa-tok';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '12345';
    process.env.WHATSAPP_TEMPLATE_NAME = '';

    const disabled = await dispatchWhatsAppReminder({
      to: '+919876543210',
      title: 'Test WA',
    });
    assert.equal(disabled.sent, false);
    assert.equal(disabled.status, 'disabled');

    process.env.WHATSAPP_TEMPLATE_NAME = 'reminder_alert';
    let sentBody = null;
    const ok = await dispatchWhatsAppReminder({
      to: '+919876543210',
      title: 'Test WA',
      dueAt: '2026-12-15T10:00:00.000Z',
      timezone: 'Asia/Kolkata',
      fetchImpl: async (_url, init) => {
        sentBody = JSON.parse(init.body);
        return new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] }), { status: 200 });
      },
    });
    assert.equal(ok.sent, true);
    assert.equal(sentBody.type, 'template');
    assert.equal(sentBody.template.name, 'reminder_alert');
  } finally {
    if (prevTok === undefined) delete process.env.WHATSAPP_TOKEN;
    else process.env.WHATSAPP_TOKEN = prevTok;
    if (prevId === undefined) delete process.env.WHATSAPP_PHONE_NUMBER_ID;
    else process.env.WHATSAPP_PHONE_NUMBER_ID = prevId;
    if (prevTpl === undefined) delete process.env.WHATSAPP_TEMPLATE_NAME;
    else process.env.WHATSAPP_TEMPLATE_NAME = prevTpl;
  }
});

test('dispatchReminderChannels persists per-channel deliveryStatus in database', async () => {
  const { client, cleanup } = createTestReminderDb();
  try {
    const rem = await createReminder(
      {
        userId: 'user-status',
        title: 'Verify delivery status',
        dueAt: new Date(Date.now() - 1000).toISOString(),
        timezone: 'Asia/Kolkata',
        notifyEmail: 'u@example.com',
        channels: { inApp: true, push: true, email: true, whatsapp: false },
      },
      client
    );

    const status = await dispatchReminderChannels(rem, { dbClient: client });
    assert.equal(status.inApp.status, 'queued');
    assert.equal(status.whatsapp.status, 'disabled');

    const reloaded = await listReminders('user-status', client);
    assert.ok(reloaded[0].deliveryStatus);
    assert.equal(reloaded[0].deliveryStatus.inApp.status, 'queued');
    assert.equal(reloaded[0].deliveryStatus.whatsapp.status, 'disabled');
  } finally {
    cleanup();
  }
});

test('runDueReminderCycle recovers reminders left notified without delivery_status_json after crash', async () => {
  const { client, cleanup } = createTestReminderDb();
  const restoreEmailEnv = isolateEmailEnv({ RESEND_API_KEY: 're_test_crash_recovery' });
  try {
    const rem = await createReminder(
      {
        userId: 'user-crash',
        title: 'Crash recovery test',
        dueAt: new Date(Date.now() - 2000).toISOString(),
        timezone: 'Asia/Kolkata',
        notifyEmail: 'crash@example.com',
        channels: { inApp: true, push: false, email: true, whatsapp: false },
      },
      client
    );

    // Simulate crash right after getAllDueAndMarkNotified marked last_notified_at but before delivery_status_json was saved
    await client.execute(
      'UPDATE reminders SET last_notified_at = ?, delivery_status_json = NULL, retry_count = 0 WHERE id = ?',
      [new Date().toISOString(), rem.id]
    );

    let emailCalls = 0;
    const summary = await runDueReminderCycle({
      dbClient: client,
      fetchImpl: async () => {
        emailCalls += 1;
        return new Response(JSON.stringify({ id: 'resend-crash-ok' }), { status: 200 });
      },
    });

    assert.equal(summary.retried, 1);
    assert.equal(emailCalls, 1);
    const reloaded = await listReminders('user-crash', client);
    assert.equal(reloaded[0].deliveryStatus.email.status, 'sent');
    assert.equal(reloaded[0].retry_count, 1);
  } finally {
    restoreEmailEnv();
    cleanup();
  }
});

test('runDueReminderCycle retries only failed channels and does not resend sent, disabled, or rate_limited channels', async () => {
  const { client, cleanup } = createTestReminderDb();
  const restoreEmailEnv = isolateEmailEnv({ RESEND_API_KEY: 're_test_partial_retry' });
  const prevWaToken = process.env.WHATSAPP_TOKEN;
  const prevWaPhone = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const prevWaTpl = process.env.WHATSAPP_TEMPLATE_NAME;
  process.env.WHATSAPP_TOKEN = 'wa_test_token';
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456789';
  process.env.WHATSAPP_TEMPLATE_NAME = 'reminder_alert';

  try {
    await createReminder(
      {
        userId: 'user-partial',
        title: 'Partial failure retry',
        dueAt: new Date(Date.now() - 2000).toISOString(),
        timezone: 'Asia/Kolkata',
        notifyEmail: 'partial@example.com',
        notifyPhone: '+919876543210',
        channels: { inApp: true, push: false, email: true, whatsapp: true },
      },
      client
    );

    let emailCalls = 0;
    let waCalls = 0;
    let emailShouldSucceed = false;
    const fetchMock = async (url) => {
      if (String(url).includes('resend.com')) {
        emailCalls += 1;
        if (!emailShouldSucceed) {
          return new Response(JSON.stringify({ error: 'temporary outage' }), { status: 500 });
        }
        return new Response(JSON.stringify({ id: 'resend-retry-ok' }), { status: 200 });
      }
      if (String(url).includes('graph.facebook.com')) {
        waCalls += 1;
        return new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const cycle1 = await runDueReminderCycle({ dbClient: client, fetchImpl: fetchMock });
    assert.equal(cycle1.processed, 1);
    assert.equal(cycle1.retried, 0);
    assert.equal(emailCalls, 3); // 1 initial + 2 inner 500 retries
    assert.equal(waCalls, 1);

    const after1 = (await listReminders('user-partial', client))[0];
    assert.equal(after1.deliveryStatus.email.status, 'failed');
    assert.equal(after1.deliveryStatus.whatsapp.status, 'sent');
    assert.equal(after1.deliveryStatus.push.status, 'disabled');

    // Second cycle should retry ONLY email, NOT whatsapp (already sent) or push (disabled)
    emailShouldSucceed = true;
    const cycle2 = await runDueReminderCycle({ dbClient: client, fetchImpl: fetchMock });
    assert.equal(cycle2.processed, 0);
    assert.equal(cycle2.retried, 1);
    assert.equal(emailCalls, 4);
    assert.equal(waCalls, 1);

    const after2 = (await listReminders('user-partial', client))[0];
    assert.equal(after2.deliveryStatus.email.status, 'sent');
    assert.equal(after2.deliveryStatus.whatsapp.status, 'sent');
    assert.equal(after2.retry_count, 1);

    // Third cycle should find nothing to retry since email is now sent
    const cycle3 = await runDueReminderCycle({ dbClient: client, fetchImpl: fetchMock });
    assert.equal(cycle3.retried, 0);
    assert.equal(emailCalls, 4);
    assert.equal(waCalls, 1);
  } finally {
    restoreEmailEnv();
    if (prevWaToken === undefined) delete process.env.WHATSAPP_TOKEN;
    else process.env.WHATSAPP_TOKEN = prevWaToken;
    if (prevWaPhone === undefined) delete process.env.WHATSAPP_PHONE_NUMBER_ID;
    else process.env.WHATSAPP_PHONE_NUMBER_ID = prevWaPhone;
    if (prevWaTpl === undefined) delete process.env.WHATSAPP_TEMPLATE_NAME;
    else process.env.WHATSAPP_TEMPLATE_NAME = prevWaTpl;
    cleanup();
  }
});

test('runDueReminderCycle stops retrying after maximum 3 cross-cycle attempts and prevents concurrent duplicate retry claims', async () => {
  const { client, cleanup } = createTestReminderDb();
  const restoreEmailEnv = isolateEmailEnv({ RESEND_API_KEY: 're_test_max_retries' });
  try {
    await createReminder(
      {
        userId: 'user-cap',
        title: 'Max retries test',
        dueAt: new Date(Date.now() - 2000).toISOString(),
        timezone: 'Asia/Kolkata',
        notifyEmail: 'cap@example.com',
        channels: { inApp: true, push: false, email: true, whatsapp: false },
      },
      client
    );

    let emailCalls = 0;
    const alwaysFailFetch = async () => {
      emailCalls += 1;
      return new Response(JSON.stringify({ error: 'down' }), { status: 500 });
    };

    // Initial due cycle (retryCount stays 0, email fails after 1+2 inner retries)
    const c1 = await runDueReminderCycle({ dbClient: client, fetchImpl: alwaysFailFetch });
    assert.equal(c1.processed, 1);
    assert.equal(c1.retried, 0);
    assert.equal(emailCalls, 3);

    // Concurrent claim check: only 1 of 2 concurrent callers should claim retry #1
    const [claimA, claimB] = await Promise.all([
      getRetryableDueReminders(3, client),
      getRetryableDueReminders(3, client),
    ]);
    assert.equal(claimA.length + claimB.length, 1);

    // Remaining 2 cross-cycle retries (retryCount becomes 2, then 3)
    const c2 = await runDueReminderCycle({ dbClient: client, fetchImpl: alwaysFailFetch });
    assert.equal(c2.retried, 1);
    const c3 = await runDueReminderCycle({ dbClient: client, fetchImpl: alwaysFailFetch });
    assert.equal(c3.retried, 1);
    assert.equal(emailCalls, 9);

    // Fourth attempt must NOT retry (cap of 3 reached)
    const afterCap = await runDueReminderCycle({ dbClient: client, fetchImpl: alwaysFailFetch });
    assert.equal(afterCap.retried, 0);
    assert.equal(emailCalls, 9);
  } finally {
    restoreEmailEnv();
    cleanup();
  }
});

test('dispatchEmailReminder and dispatchWhatsAppReminder abort and record failed status on HTTP timeout', async () => {
  const restoreEmailEnv = isolateEmailEnv({ RESEND_API_KEY: 're_test_timeout' });
  const prevWaToken = process.env.WHATSAPP_TOKEN;
  const prevWaPhone = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const prevWaTpl = process.env.WHATSAPP_TEMPLATE_NAME;
  process.env.WHATSAPP_TOKEN = 'wa_test_timeout';
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456789';
  process.env.WHATSAPP_TEMPLATE_NAME = 'reminder_alert';

  const hangingFetch = (_url, options) =>
    new Promise((_resolve, reject) => {
      const sig = options?.signal;
      if (sig?.aborted) {
        reject(sig.reason || Object.assign(new Error('Aborted'), { name: 'TimeoutError' }));
        return;
      }
      sig?.addEventListener('abort', () => {
        reject(sig.reason || Object.assign(new Error('Aborted'), { name: 'TimeoutError' }));
      });
    });

  try {
    const emailRes = await dispatchEmailReminder({
      to: 'to@example.com',
      title: 'Timeout Email',
      dueAt: new Date().toISOString(),
      fetchImpl: hangingFetch,
      timeoutMs: 15,
      maxRetries: 0,
    });
    assert.equal(emailRes.sent, false);
    assert.equal(emailRes.status, 'failed');
    assert.match(emailRes.reason, /timed out/i);

    const waRes = await dispatchWhatsAppReminder({
      to: '+919876543210',
      title: 'Timeout WA',
      dueAt: new Date().toISOString(),
      fetchImpl: hangingFetch,
      timeoutMs: 15,
    });
    assert.equal(waRes.sent, false);
    assert.equal(waRes.status, 'failed');
    assert.match(waRes.reason, /timed out/i);
  } finally {
    restoreEmailEnv();
    if (prevWaToken === undefined) delete process.env.WHATSAPP_TOKEN;
    else process.env.WHATSAPP_TOKEN = prevWaToken;
    if (prevWaPhone === undefined) delete process.env.WHATSAPP_PHONE_NUMBER_ID;
    else process.env.WHATSAPP_PHONE_NUMBER_ID = prevWaPhone;
    if (prevWaTpl === undefined) delete process.env.WHATSAPP_TEMPLATE_NAME;
    else process.env.WHATSAPP_TEMPLATE_NAME = prevWaTpl;
  }
});

test('SMTP email delivery handles success, auth failure with secret redaction, timeout, missing credentials, and channel isolation', async () => {
  const prevKeys = {
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_PORT: process.env.SMTP_PORT,
    SMTP_SECURE: process.env.SMTP_SECURE,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
    EMAIL_FROM: process.env.EMAIL_FROM,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    EMAIL_WEBHOOK_URL: process.env.EMAIL_WEBHOOK_URL,
  };

  const restoreEnv = () => {
    for (const [k, v] of Object.entries(prevKeys)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  try {
    // 1. Missing credentials
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_WEBHOOK_URL;
    assert.equal(isEmailConfigured(), false);
    assert.equal(getActiveEmailProvider(), null);

    const uncfg = await dispatchEmailReminder({
      to: 'user@example.com',
      title: 'Missing SMTP',
      dueAt: new Date().toISOString(),
    });
    assert.equal(uncfg.sent, false);
    assert.equal(uncfg.status, 'unconfigured');

    // 2. Configured SMTP success (takes precedence over Resend)
    process.env.SMTP_HOST = 'smtp.gmail.com';
    process.env.SMTP_PORT = '465';
    process.env.SMTP_SECURE = 'true';
    process.env.SMTP_USER = 'sender@gmail.com';
    process.env.SMTP_PASS = 'super-secret-app-pass';
    process.env.EMAIL_FROM = 'Gnanesh AI <sender@gmail.com>';
    process.env.RESEND_API_KEY = 're_should_not_be_used';

    assert.equal(isEmailConfigured(), true);
    assert.equal(getActiveEmailProvider(), 'smtp');

    let sentMailPayload = null;
    const okRes = await dispatchEmailReminder({
      to: 'recipient@example.com',
      title: 'SMTP Success Test',
      dueAt: new Date().toISOString(),
      timezone: 'Asia/Kolkata',
      smtpTransportImpl: {
        async sendMail(mail) {
          sentMailPayload = mail;
          return { messageId: 'smtp-msg-1' };
        },
      },
    });
    assert.equal(okRes.sent, true);
    assert.equal(okRes.status, 'sent');
    assert.equal(okRes.provider, 'smtp');
    assert.equal(sentMailPayload.to, 'recipient@example.com');
    assert.equal(sentMailPayload.from, 'Gnanesh AI <sender@gmail.com>');

    // 3. Auth/network failure redacts SMTP_PASS
    const failRes = await dispatchEmailReminder({
      to: 'recipient@example.com',
      title: 'SMTP Auth Fail Test',
      dueAt: new Date().toISOString(),
      smtpTransportImpl: {
        async sendMail() {
          throw new Error('535-5.7.8 Username and Password not accepted: super-secret-app-pass');
        },
      },
    });
    assert.equal(failRes.sent, false);
    assert.equal(failRes.status, 'failed');
    assert.equal(failRes.provider, 'smtp');
    assert.equal(failRes.reason.includes('super-secret-app-pass'), false);
    assert.match(failRes.reason, /\[REDACTED\]/);

    // 4. Timeout
    const timeoutRes = await dispatchEmailReminder({
      to: 'recipient@example.com',
      title: 'SMTP Timeout Test',
      dueAt: new Date().toISOString(),
      timeoutMs: 15,
      smtpTransportImpl: {
        sendMail() {
          return new Promise(() => {});
        },
      },
    });
    assert.equal(timeoutRes.sent, false);
    assert.equal(timeoutRes.status, 'failed');
    assert.equal(timeoutRes.provider, 'smtp');
    assert.match(timeoutRes.reason, /timed out/i);

    // 5. Email failure does not break in-app or WhatsApp channels
    const { client, cleanup } = createTestReminderDb();
    const prevWaToken = process.env.WHATSAPP_TOKEN;
    const prevWaPhone = process.env.WHATSAPP_PHONE_NUMBER_ID;
    const prevWaTpl = process.env.WHATSAPP_TEMPLATE_NAME;
    process.env.WHATSAPP_TOKEN = 'wa_test_tok';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
    process.env.WHATSAPP_TEMPLATE_NAME = 'reminder_alert';
    // Point SMTP to an unreachable closed port/host or invalid port so nodemailer fails fast
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = '1';
    process.env.SMTP_SECURE = 'false';

    try {
      const rem = await createReminder(
        {
          userId: 'user-smtp-isolation',
          title: 'Channel isolation',
          dueAt: new Date(Date.now() - 1000).toISOString(),
          timezone: 'Asia/Kolkata',
          notifyEmail: 'user@example.com',
          notifyPhone: '+919876543210',
          channels: { inApp: true, push: false, email: true, whatsapp: true },
        },
        client
      );
      const status = await dispatchReminderChannels(rem, {
        dbClient: client,
        fetchImpl: async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.iso' }] }), { status: 200 }),
      });
      assert.equal(status.inApp.status, 'queued');
      assert.equal(status.whatsapp.status, 'sent');
      assert.equal(status.email.status, 'failed');
      assert.equal(status.email.provider, 'smtp');
    } finally {
      if (prevWaToken === undefined) delete process.env.WHATSAPP_TOKEN;
      else process.env.WHATSAPP_TOKEN = prevWaToken;
      if (prevWaPhone === undefined) delete process.env.WHATSAPP_PHONE_NUMBER_ID;
      else process.env.WHATSAPP_PHONE_NUMBER_ID = prevWaPhone;
      if (prevWaTpl === undefined) delete process.env.WHATSAPP_TEMPLATE_NAME;
      else process.env.WHATSAPP_TEMPLATE_NAME = prevWaTpl;
      cleanup();
    }
  } finally {
    restoreEnv();
  }
});
