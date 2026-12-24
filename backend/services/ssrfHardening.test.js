import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPinnedRequestOptions,
  checkLinkStatusSecure,
  fetchAndAnalyzeUrl,
  fetchRawHtmlSecure,
  isPrivateOrReservedIp,
  normalizeHostnameForValidation,
  validateAndResolveUrl,
} from './webFetchService.js';
import { initDatabase } from '../database/db.js';
import {
  canEditCustomServiceUrls,
  saveSettings,
  testOllamaConnection,
  validateServiceUrl,
} from '../controllers/settingsController.js';
import { fetchAllowedWikiResource } from './documentHtmlRenderer.js';
import { validatePushEndpoint } from './reminderService.js';
import { dispatchWebPushReminder } from './reminderDispatchService.js';
import { isBrowserRenderEnabled, renderPageHtmlWithBrowser } from './browserRenderService.js';

test('isPrivateOrReservedIp blocks all non-public IPv4, IPv6, mapped, compatible, 6to4, Teredo, NAT64, discard, doc, and site-local ranges', () => {
  const blockedIps = [
    // IPv4
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '172.16.0.1',
    '192.0.0.1',
    '192.0.2.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    // IPv6 core
    '::',
    '::1',
    '[::1]',
    '0000:0000:0000:0000:0000:0000:0000:0001',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fe80::1%eth0',
    'fec0::1',
    'ff02::1',
    '100::1',
    '2001:2::1',
    '2001:10::1',
    '2001:20::1',
    '2001:db8::1',
    '3fff::1',
    // IPv4-mapped IPv6
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '::ffff:0:0',
    '0:0:0:0:0:ffff:7f00:0001',
    '0000:0000:0000:0000:0000:FFFF:7F00:0001',
    // IPv4-compatible IPv6
    '::127.0.0.1',
    '::7f00:1',
    '::a9fe:a9fe',
    // 6to4 & Teredo
    '2002:7f00:0001::',
    '2002:a9fe:a9fe::',
    '2001:0000:4136:e378:8000:63bf:3fff:fdd2',
    // NAT64 well-known & local-use
    '64:ff9b::7f00:1',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b:1::7f00:1',
    // Invalid / empty
    '',
    null,
    'not-an-ip',
  ];

  for (const ip of blockedIps) {
    assert.equal(isPrivateOrReservedIp(ip), true, `Expected ${String(ip)} to be blocked`);
  }

  // Legitimate public addresses remain allowed
  const publicIps = ['93.184.216.34', '142.250.190.14', '2606:2800:220:1:248:1893:25c8:1946'];
  for (const ip of publicIps) {
    assert.equal(isPrivateOrReservedIp(ip), false, `Expected public IP ${ip} to be allowed`);
  }
});

test('normalizeHostnameForValidation and validateAndResolveUrl block trailing dots, bracketed IPv6, multi-record DNS, and alternate IP encodings', async () => {
  assert.equal(normalizeHostnameForValidation('LOCALHOST.'), 'localhost');
  assert.equal(normalizeHostnameForValidation('[::FFFF:7F00:1].'), '::ffff:7f00:1');
  assert.equal(normalizeHostnameForValidation('[::1]'), '::1');

  const directBlocked = [
    'http://localhost./admin',
    'http://foo.localhost./',
    'http://metadata.internal./',
    'http://2130706433/',
    'http://0x7f000001/',
    'http://0177.0.0.1/',
    'http://127.1/',
    'http://169.254.169.254./',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[64:ff9b::169.254.169.254]/',
    'http://[2002:a9fe:a9fe::]/',
    'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/',
  ];
  for (const url of directBlocked) {
    await assert.rejects(
      () =>
        validateAndResolveUrl(url, {
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        }),
      /Blocked/i,
      `Expected ${url} to be blocked`
    );
  }

  // Multi-record DNS: 1 public IPv4 + 1 mapped IPv6 AAAA must reject
  await assert.rejects(
    () =>
      validateAndResolveUrl('https://dualstack.example/', {
        dnsLookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '::ffff:a9fe:a9fe', family: 6 },
        ],
      }),
    /private or internal IP/i
  );

  // Public DNS succeeds and pins first address
  const ok = await validateAndResolveUrl('https://public.example/page', {
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.deepEqual(ok.pinnedIp, { address: '93.184.216.34', family: 4 });
});

test('fetchRawHtmlSecure, checkLinkStatusSecure, and fetchAndAnalyzeUrl validate every redirect hop', async () => {
  const validateMock = (url) =>
    validateAndResolveUrl(url, {
      dnsLookup: async (host) => {
        if (host === 'safe.example') return [{ address: '93.184.216.34', family: 4 }];
        if (host === 'evil-aaaa.example') return [{ address: '64:ff9b::a9fe:a9fe', family: 6 }];
        throw new Error(`Unexpected host ${host}`);
      },
    });
  const redirectRequest = async () => ({
    statusCode: 302,
    redirectLocation: 'http://evil-aaaa.example/latest/meta-data/',
  });

  await assert.rejects(
    () => fetchRawHtmlSecure('https://safe.example/', undefined, { validateFn: validateMock, requestFn: redirectRequest }),
    /private or internal IP/i
  );
  await assert.rejects(
    () => checkLinkStatusSecure('https://safe.example/', undefined, { validateFn: validateMock, requestFn: redirectRequest }),
    /private or internal IP/i
  );
  await assert.rejects(
    () => fetchAndAnalyzeUrl('https://safe.example/', undefined, { validateFn: validateMock, requestFn: redirectRequest }),
    /private or internal IP/i
  );
});

test('validateServiceUrl enforces strict SSRF in production while preserving local dev loopback', async () => {
  // Dev preserves local Ollama / SD
  assert.equal(
    await validateServiceUrl('http://127.0.0.1:11434/', 'Ollama URL', { env: { NODE_ENV: 'development' } }),
    'http://127.0.0.1:11434'
  );
  // Dev still blocks cloud metadata
  await assert.rejects(
    () => validateServiceUrl('http://169.254.169.254/latest', 'Ollama URL', { env: { NODE_ENV: 'development' } }),
    /internal metadata/i
  );
  // Production blocks loopback and DNS-resolved private IPs
  await assert.rejects(
    () => validateServiceUrl('http://127.0.0.1:11434', 'Ollama URL', { env: { NODE_ENV: 'production' } }),
    /rejected/i
  );
  await assert.rejects(
    () =>
      validateServiceUrl('https://ollama-alias.example', 'Ollama URL', {
        env: { NODE_ENV: 'production' },
        dnsLookup: async () => [{ address: '::ffff:7f00:1', family: 6 }],
      }),
    /rejected/i
  );
});

test('validatePushEndpoint and dispatchWebPushReminder enforce HTTPS, DNS resolution, pinned agent, and timeout', async () => {
  await assert.rejects(
    () =>
      validatePushEndpoint('http://push.example/sub', {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
    /public HTTPS/i
  );
  await assert.rejects(
    () =>
      validatePushEndpoint('https://evil-push.example/sub', {
        dnsLookup: async () => [{ address: '::ffff:a9fe:a9fe', family: 6 }],
      }),
    /public HTTPS/i
  );

  // Legitimate non-hardcoded browser push host passes with public DNS
  const valid = await validatePushEndpoint('https://custom-browser-push.example/send/abc', {
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.deepEqual(valid.pinnedIp, { address: '93.184.216.34', family: 4 });

  // Dispatch-time rebinding blocks sendNotification before connecting
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  try {
    process.env.VAPID_PUBLIC_KEY = 'BTestKey';
    process.env.VAPID_PRIVATE_KEY = 'TestPriv';
    let sendCalled = false;
    const blockedRes = await dispatchWebPushReminder({
      subscriptions: [{ endpoint: 'https://rebinding.example/sub', p256dh: 'p', auth: 'a' }],
      title: 'Test',
      dueAt: new Date().toISOString(),
      webpushImpl: {
        setVapidDetails() {},
        async sendNotification() {
          sendCalled = true;
        },
      },
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    assert.equal(sendCalled, false);
    assert.equal(blockedRes.sent, false);

    // Valid dispatch passes pinned https.Agent and timeout
    let capturedOpts = null;
    const okRes = await dispatchWebPushReminder({
      subscriptions: [{ endpoint: 'https://fcm.googleapis.com/fcm/send/ok', p256dh: 'p', auth: 'a' }],
      title: 'Test',
      dueAt: new Date().toISOString(),
      webpushImpl: {
        setVapidDetails() {},
        async sendNotification(_sub, _payload, opts) {
          capturedOpts = opts;
        },
      },
      dnsLookup: async () => [{ address: '142.250.190.14', family: 4 }],
    });
    assert.equal(okRes.sent, true);
    assert.ok(capturedOpts?.agent, 'Expected pinned https.Agent at dispatch time');
    assert.ok(capturedOpts?.timeout > 0, 'Expected explicit dispatch timeout');
  } finally {
    if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = prevPub;
    if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = prevPriv;
  }
});

test('browserRenderService disables headless Chromium by default in production (Render Free)', async () => {
  assert.equal(isBrowserRenderEnabled({ NODE_ENV: 'production' }), false);
  assert.equal(isBrowserRenderEnabled({ NODE_ENV: 'production', ENABLE_BROWSER_RENDER: 'true' }), true);
  assert.equal(isBrowserRenderEnabled({ NODE_ENV: 'development' }), true);

  const res = await renderPageHtmlWithBrowser('https://example.com', undefined, {
    env: { NODE_ENV: 'production' },
  });
  assert.equal(res.available, false);
  assert.equal(res.html, null);
  assert.match(res.reason, /disabled/i);
});

test('buildPinnedRequestOptions strips IPv6 brackets, omits SNI for IP literals, and pinned lookup serves all:true and all:false', async () => {
  const v6Opts = buildPinnedRequestOptions(
    new URL('https://[2606:2800:220:1:248:1893:25c8:1946]/path'),
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    'GET'
  );
  assert.equal(v6Opts.hostname, '2606:2800:220:1:248:1893:25c8:1946');
  assert.equal(v6Opts.servername, undefined);

  const hostOpts = buildPinnedRequestOptions(
    new URL('https://example.com/path'),
    { address: '93.184.216.34', family: 4 },
    'GET'
  );
  assert.equal(hostOpts.hostname, 'example.com');
  assert.equal(hostOpts.servername, 'example.com');

  await new Promise((resolve, reject) => {
    hostOpts.lookup('ignored.example', { all: true }, (err, list) => {
      if (err) return reject(err);
      assert.deepEqual(list, [{ address: '93.184.216.34', family: 4 }]);
      resolve();
    });
  });
  await new Promise((resolve, reject) => {
    hostOpts.lookup('ignored.example', { all: false }, (err, addr, fam) => {
      if (err) return reject(err);
      assert.equal(addr, '93.184.216.34');
      assert.equal(fam, 4);
      resolve();
    });
  });

  // Verify Web Push pinnedAgent.options.lookup handles both all:true and all:false
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  try {
    process.env.VAPID_PUBLIC_KEY = 'BTestKey';
    process.env.VAPID_PRIVATE_KEY = 'TestPriv';
    let capturedAgent = null;
    await dispatchWebPushReminder({
      subscriptions: [{ endpoint: 'https://fcm.googleapis.com/fcm/send/ok', p256dh: 'p', auth: 'a' }],
      title: 'Test',
      dueAt: new Date().toISOString(),
      webpushImpl: {
        setVapidDetails() {},
        async sendNotification(_sub, _payload, opts) {
          capturedAgent = opts.agent;
        },
      },
      dnsLookup: async () => [{ address: '142.250.190.14', family: 4 }],
    });
    assert.ok(capturedAgent?.options?.lookup);
    await new Promise((resolve, reject) => {
      capturedAgent.options.lookup('ignored', { all: true }, (err, list) => {
        if (err) return reject(err);
        assert.deepEqual(list, [{ address: '142.250.190.14', family: 4 }]);
        resolve();
      });
    });
    await new Promise((resolve, reject) => {
      capturedAgent.options.lookup('ignored', { all: false }, (err, addr, fam) => {
        if (err) return reject(err);
        assert.equal(addr, '142.250.190.14');
        assert.equal(fam, 4);
        resolve();
      });
    });
  } finally {
    if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = prevPub;
    if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = prevPriv;
  }
});

test('fetchAllowedWikiResource allows Wikimedia redirects and rejects external/http/excessive redirects', async () => {
  // Legitimate redirect from en.wikipedia.org -> upload.wikimedia.org
  const calls = [];
  const okRes = await fetchAllowedWikiResource(
    'https://en.wikipedia.org/api/rest_v1/page/summary/Test',
    undefined,
    {},
    async (url, opts) => {
      calls.push({ url, redirect: opts.redirect });
      if (calls.length === 1) {
        return { status: 302, headers: new Headers({ location: 'https://upload.wikimedia.org/thumb.png' }) };
      }
      return { status: 200, ok: true };
    }
  );
  assert.equal(okRes?.status, 200);
  assert.equal(calls[0].redirect, 'manual');
  assert.equal(calls[1].url, 'https://upload.wikimedia.org/thumb.png');

  // External redirect rejected
  const extBlocked = await fetchAllowedWikiResource(
    'https://en.wikipedia.org/api/rest_v1/page/summary/Test',
    undefined,
    {},
    async () => ({ status: 302, headers: new Headers({ location: 'https://evil.example/secret' }) })
  );
  assert.equal(extBlocked, null);

  // HTTP downgrade redirect rejected
  const httpBlocked = await fetchAllowedWikiResource(
    'https://en.wikipedia.org/api/rest_v1/page/summary/Test',
    undefined,
    {},
    async () => ({ status: 301, headers: new Headers({ location: 'http://en.wikipedia.org/page' }) })
  );
  assert.equal(httpBlocked, null);

  // >2 redirect hops rejected
  const loopBlocked = await fetchAllowedWikiResource(
    'https://en.wikipedia.org/hop0',
    undefined,
    {},
    async (url) => ({ status: 302, headers: new Headers({ location: `${url}-next` }) })
  );
  assert.equal(loopBlocked, null);
});

test('canEditCustomServiceUrls, saveSettings, and testOllamaConnection enforce role+owner in production and revalidate DB URL', async () => {
  const prodEnv = { NODE_ENV: 'production' };
  const devEnv = { NODE_ENV: 'development' };

  assert.equal(canEditCustomServiceUrls({ role: 'admin', email: 'other@example.com' }, prodEnv), false);
  assert.equal(canEditCustomServiceUrls({ role: 'main_admin', email: 'other@example.com' }, prodEnv), false);
  assert.equal(canEditCustomServiceUrls({ role: 'admin', email: 'thalagnanesh101@gmail.com' }, prodEnv), false);
  assert.equal(canEditCustomServiceUrls({ role: 'main_admin', email: 'thalagnanesh101@gmail.com' }, prodEnv), true);
  assert.equal(canEditCustomServiceUrls({ role: 'admin', email: 'other@example.com' }, devEnv), true);

  const prevEnv = process.env.NODE_ENV;
  const makeRes = () => {
    const out = { status: 200, body: null };
    return {
      out,
      status(code) {
        out.status = code;
        return this;
      },
      json(body) {
        out.body = body;
        return this;
      },
    };
  };

  try {
    await initDatabase();
    process.env.NODE_ENV = 'production';
    // Non-primary admin blocked with 403 on saveSettings
    const r1 = makeRes();
    await saveSettings(
      { user: { id: 'u-adm', role: 'admin', email: 'other@example.com' }, body: { ollamaUrl: 'https://public.example' } },
      r1,
      (err) => { throw err; }
    );
    assert.equal(r1.out.status, 403);

    // Secondary main_admin (non-primary email) blocked with 403 on saveSettings & testOllamaConnection
    const r2 = makeRes();
    await testOllamaConnection(
      { user: { id: 'u-adm2', role: 'main_admin', email: 'second@example.com' }, body: { ollamaUrl: 'https://public.example' } },
      r2,
      (err) => { throw err; }
    );
    assert.equal(r2.out.status, 403);

    // testOllamaConnection without body revalidates DB-stored loopback default and rejects with 400
    let caughtErr = null;
    await testOllamaConnection(
      { user: { id: 'nonexistent-audit-user', role: 'user', email: 'u@example.com' }, body: {} },
      makeRes(),
      (err) => { caughtErr = err; }
    );
    assert.equal(caughtErr?.status, 400);
    assert.match(caughtErr?.message || '', /Ollama URL rejected/i);
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
  }
});
