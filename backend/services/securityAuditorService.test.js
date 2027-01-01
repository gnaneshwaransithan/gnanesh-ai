import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import express from 'express';
import cookieParser from 'cookie-parser';
import apiRoutes from '../routes/api.js';
import db, { initDatabase, runMigration018SecurityAuditor } from '../database/db.js';
import { errorHandler } from '../middleware/errorHandler.js';
import { securityScanRateLimiter } from '../middleware/auth.js';
import {
  compareSecurityScansHandler,
  deleteSecurityScanHandler,
  downloadSecurityReportPdfHandler,
  getSecurityScanHandler,
  listSecurityScansHandler,
} from '../controllers/securityAuditorController.js';
import {
  buildSanitizedAiEvidence,
  compareSecurityScans,
  computeSecurityScore,
  deleteSecurityScan,
  getSecurityScanById,
  listSecurityScans,
  parseCookieAttributes,
  runDnsSecurityChecks,
  runSecurityAudit,
  saveSecurityScan,
  validateSecurityTargetUrl,
} from './securityAuditorService.js';
import {
  generateSecurityReportPdfBuffer,
  sanitizeSecurityReportFilename,
} from './securityReportPdfService.js';

const require = createRequire(import.meta.url);
const { PDFParse } = require('pdf-parse');

function makePublicDns(ip = '93.184.216.34') {
  return async () => [{ address: ip, family: 4 }];
}

function makeMockDnsResolver(overrides = {}) {
  return {
    resolve4: async () => ['93.184.216.34'],
    resolve6: async () => [],
    resolveMx: async () => [{ exchange: 'mail.example.com', priority: 10 }],
    resolveNs: async () => ['ns1.example.com'],
    resolveTxt: async (host) => {
      if (host.startsWith('_dmarc.')) return [['v=DMARC1; p=reject; rua=mailto:dmarc@example.com']];
      if (host.startsWith('selector1._domainkey.')) return [['v=DKIM1; k=rsa; p=MIIBIjAN']];
      return [['v=spf1 include:_spf.example.com -all']];
    },
    ...overrides,
  };
}

function makeHealthyTls() {
  const future = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
  return async () => ({
    reachable: true,
    authorized: true,
    authorizationError: null,
    protocol: 'TLSv1.3',
    validFrom: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(),
    validTo: future,
    daysUntilExpiry: 90,
    hostnameMatch: true,
    issuer: "Let's Encrypt",
    subject: 'example.com',
    error: null,
  });
}

test('URL validation accepts valid public HTTPS URL and rejects invalid schemes/credentials/custom ports', async () => {
  const ok = await validateSecurityTargetUrl('https://example.com', { dnsLookup: makePublicDns() });
  assert.equal(ok.hostname, 'example.com');
  assert.equal(ok.pinnedIp.address, '93.184.216.34');

  const autoHttps = await validateSecurityTargetUrl('example.com', { dnsLookup: makePublicDns() });
  assert.equal(autoHttps.parsed.protocol, 'https:');

  await assert.rejects(() => validateSecurityTargetUrl('', { dnsLookup: makePublicDns() }), /valid website URL/i);
  await assert.rejects(() => validateSecurityTargetUrl('javascript:alert(1)', { dnsLookup: makePublicDns() }), /Only http/i);
  await assert.rejects(() => validateSecurityTargetUrl('file:///etc/passwd', { dnsLookup: makePublicDns() }), /Only http/i);
  await assert.rejects(() => validateSecurityTargetUrl('ftp://example.com', { dnsLookup: makePublicDns() }), /Only http/i);
  await assert.rejects(() => validateSecurityTargetUrl('https://user:pass@example.com', { dnsLookup: makePublicDns() }), /credentials/i);
  await assert.rejects(() => validateSecurityTargetUrl('https://example.com:8443', { dnsLookup: makePublicDns() }), /ports/i);
  await assert.rejects(() => validateSecurityTargetUrl('http://example.com:22', { dnsLookup: makePublicDns() }), /ports/i);
  await assert.rejects(() => validateSecurityTargetUrl('https://example.com:6379', { dnsLookup: makePublicDns() }), /ports/i);
});

test('SSRF protection blocks localhost, private IPs, metadata endpoints, IPv6 private, and DNS rebinding multi-record', async () => {
  await assert.rejects(() => validateSecurityTargetUrl('http://localhost/'), /Blocked/i);
  await assert.rejects(() => validateSecurityTargetUrl('http://127.0.0.1/'), /Blocked/i);
  await assert.rejects(() => validateSecurityTargetUrl('http://169.254.169.254/latest/meta-data/'), /Blocked/i);
  await assert.rejects(() => validateSecurityTargetUrl('http://metadata.google.internal/'), /Blocked/i);
  await assert.rejects(() => validateSecurityTargetUrl('http://10.0.0.5/'), /Blocked/i);
  await assert.rejects(() => validateSecurityTargetUrl('http://192.168.1.1/'), /Blocked/i);
  await assert.rejects(() => validateSecurityTargetUrl('http://[::1]/'), /Blocked/i);
  await assert.rejects(() => validateSecurityTargetUrl('http://[::ffff:127.0.0.1]/'), /Blocked/i);

  // Domain resolves to one public + one private record -> MUST block
  await assert.rejects(
    () =>
      validateSecurityTargetUrl('https://rebind.example.com', {
        dnsLookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.1', family: 4 },
        ],
      }),
    /private or internal/i
  );
});

test('Redirect-based SSRF to private IP or custom port is blocked before connecting', async () => {
  let calledCount = 0;
  await assert.rejects(
    () =>
      runSecurityAudit('https://safe.example.com', {
        validateFn: async (u) => validateSecurityTargetUrl(u, { dnsLookup: makePublicDns() }),
        requestFn: async () => {
          calledCount += 1;
          return { statusCode: 302, redirectLocation: 'http://127.0.0.1/secret', headers: {} };
        },
        inspectTlsFn: makeHealthyTls(),
        dnsResolver: makeMockDnsResolver(),
      }),
    /Blocked/i
  );
  assert.equal(calledCount, 1);
});

test('Security headers, TLS parsing, cookie attribute privacy, mixed content, and WordPress checks work accurately', async () => {
  const secretToken = 'SUPER_SECRET_SESSION_VALUE_DO_NOT_LEAK';
  const scan = await runSecurityAudit('https://wp.example.com', {
    dkimSelector: null,
    validateFn: async (u) => validateSecurityTargetUrl(u, { dnsLookup: makePublicDns() }),
    requestFn: async () => ({
      statusCode: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'strict-transport-security': 'max-age=60', // weak
        'content-security-policy': "default-src *; script-src 'unsafe-inline'",
        'x-powered-by': 'PHP/8.1.2',
        server: 'nginx/1.20.1',
        'set-cookie': [`PHPSESSID=${secretToken}; Path=/; SameSite=None`],
      },
      body: `
        <html>
          <head>
            <meta name="generator" content="WordPress 6.4.1" />
            <script src="http://cdn.example.com/insecure.js"></script>
          </head>
          <body>
            <img src="http://cdn.example.com/photo.jpg" />
            <link href="/wp-content/plugins/contact-form-7/style.css" rel="stylesheet" />
            <link href="/wp-content/themes/astra/style.css" rel="stylesheet" />
          </body>
        </html>
      `,
    }),
    inspectTlsFn: async () => ({
      reachable: true,
      authorized: false,
      authorizationError: 'CERT_HAS_EXPIRED',
      protocol: 'TLSv1.1',
      validFrom: '2024-01-01T00:00:00.000Z',
      validTo: '2025-01-01T00:00:00.000Z',
      daysUntilExpiry: -30,
      hostnameMatch: false,
      issuer: 'Self-Signed',
      subject: 'wrong.example.com',
      error: null,
    }),
    dnsResolver: makeMockDnsResolver(),
  });

  // Never store or forward cookie values anywhere!
  const serialized = JSON.stringify(scan);
  assert.doesNotMatch(serialized, new RegExp(secretToken));
  assert.doesNotMatch(JSON.stringify(buildSanitizedAiEvidence(scan)), new RegExp(secretToken));

  // Verify specific findings detected
  const keys = new Set(scan.findings.filter((f) => f.status === 'failed').map((f) => f.checkKey));
  assert.ok(keys.has('tls_expiry'));
  assert.ok(keys.has('tls_hostname_match'));
  assert.ok(keys.has('tls_validity'));
  assert.ok(keys.has('tls_protocol'));
  assert.ok(keys.has('header_hsts'));
  assert.ok(keys.has('header_csp'));
  assert.ok(keys.has('header_xcto'));
  assert.ok(keys.has('header_xfo'));
  assert.ok(keys.has('header_referrer'));
  assert.ok(keys.has('header_permissions'));
  assert.ok(keys.has('cookie_secure'));
  assert.ok(keys.has('cookie_httponly'));
  assert.ok(keys.has('mixed_content_active'));
  assert.ok(keys.has('mixed_content_passive'));
  assert.ok(keys.has('config_version_headers'));
  assert.ok(keys.has('wp_version_exposed'));

  // DKIM must be not_checked when no selector supplied (never failed!)
  const dkimFinding = scan.findings.find((f) => f.checkKey === 'dns_dkim');
  assert.equal(dkimFinding.status, 'not_checked');
  assert.equal(scan.wordpressDetected, true);
  assert.equal(scan.riskLevel, 'critical');
});

test('Cookie attribute parser captures flags only and discards cookie values', () => {
  const parsed = parseCookieAttributes([
    'sid=topsecret123; Secure; HttpOnly; SameSite=Strict',
    'prefs=abc456; SameSite=Lax',
  ]);
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0], { name: 'sid', secure: true, httpOnly: true, sameSite: 'Strict' });
  assert.deepEqual(parsed[1], { name: 'prefs', secure: false, httpOnly: false, sameSite: 'Lax' });
  assert.doesNotMatch(JSON.stringify(parsed), /topsecret123|abc456/);
});

test('DNS checks handle SPF, DMARC, optional DKIM selector, and never treat failures as passed', async () => {
  const resWithDkim = await runDnsSecurityChecks('example.com', {
    dkimSelector: 'selector1',
    dnsResolver: makeMockDnsResolver(),
  });
  assert.equal(resWithDkim.records.dkim.status, 'passed');
  assert.equal(resWithDkim.records.domain, 'example.com');

  const resInconclusive = await runDnsSecurityChecks('example.com', {
    dkimSelector: 'missing',
    dnsResolver: makeMockDnsResolver({
      resolveTxt: async () => {
        const err = new Error('timeout');
        err.code = 'ETIMEOUT';
        throw err;
      },
    }),
  });
  assert.equal(resInconclusive.status, 'inconclusive');
  assert.ok(resInconclusive.findings.every((f) => f.status !== 'passed'));
});

test('Scoring methodology never counts not_checked or inconclusive as passed and returns null if 0 evaluated', () => {
  const score = computeSecurityScore([
    { status: 'not_checked', severity: 'info' },
    { status: 'inconclusive', severity: 'info' },
  ]);
  assert.equal(score.securityScore, null);
  assert.equal(score.riskLevel, 'inconclusive');
  assert.equal(score.counts.passed, 0);
  assert.equal(score.counts.not_checked, 1);
  assert.equal(score.counts.inconclusive, 1);
});

test('Migration 018 is idempotent, enforces strict user ownership, scan history, comparison, PDF export, and auth/RBAC', async () => {
  await initDatabase();
  const m1 = await runMigration018SecurityAuditor(db);
  assert.equal(m1.alreadyApplied, true);

  const suffix = crypto.randomUUID().slice(0, 8);
  const userA = `sec_a_${suffix}`;
  const userB = `sec_b_${suffix}`;
  const now = new Date().toISOString();

  await db.execute(
    `INSERT INTO users (id, name, email, password_hash, role, created_at) VALUES (?, ?, ?, 'hash', 'user', ?)`,
    [userA, 'User A', `seca-${suffix}@example.com`, now]
  );
  await db.execute(
    `INSERT INTO users (id, name, email, password_hash, role, created_at) VALUES (?, ?, ?, 'hash', 'user', ?)`,
    [userB, 'User B', `secb-${suffix}@example.com`, now]
  );

  const scan1 = await runSecurityAudit('https://example.com', {
    validateFn: async (u) => validateSecurityTargetUrl(u, { dnsLookup: makePublicDns() }),
    requestFn: async () => ({ statusCode: 200, headers: { 'content-type': 'text/html' }, body: '<html></html>' }),
    inspectTlsFn: makeHealthyTls(),
    dnsResolver: makeMockDnsResolver(),
  });
  const scan2 = await runSecurityAudit('https://example.com', {
    validateFn: async (u) => validateSecurityTargetUrl(u, { dnsLookup: makePublicDns() }),
    requestFn: async () => ({
      statusCode: 200,
      headers: {
        'content-type': 'text/html',
        'strict-transport-security': 'max-age=31536000; includeSubDomains',
        'content-security-policy': "default-src 'self'",
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'strict-origin-when-cross-origin',
        'permissions-policy': 'camera=()',
      },
      body: '<html></html>',
    }),
    inspectTlsFn: makeHealthyTls(),
    dnsResolver: makeMockDnsResolver(),
  });

  await saveSecurityScan(userA, scan1, {
    provider: 'local_deterministic',
    executiveSummary: 'Baseline scan summary.',
    priorityFixes: ['Add HSTS'],
  });
  await saveSecurityScan(userA, scan2, {
    provider: 'local_deterministic',
    executiveSummary: 'Improved scan summary.',
    priorityFixes: [],
  });

  // Ownership isolation
  assert.equal((await listSecurityScans(userA)).length, 2);
  assert.equal((await listSecurityScans(userB)).length, 0);
  assert.equal(await getSecurityScanById(userB, scan1.id), null);
  assert.equal(await compareSecurityScans(userB, scan1.id, scan2.id), null);
  assert.equal(await deleteSecurityScan(userB, scan1.id), false);

  const cmp = await compareSecurityScans(userA, scan1.id, scan2.id);
  assert.ok(cmp.scoreDelta > 0);
  assert.ok(cmp.resolved.length >= 4);

  // PDF generation
  assert.equal(sanitizeSecurityReportFilename('Example.com!!'), 'example.com-security-audit-report.pdf');
  const fullScan = await getSecurityScanById(userA, scan1.id);
  const pdfBuf = await generateSecurityReportPdfBuffer(fullScan);
  assert.equal(pdfBuf.subarray(0, 5).toString('ascii'), '%PDF-');
  const parser = new PDFParse({ data: pdfBuf });
  try {
    const parsed = await parser.getText();
    assert.match(parsed.text, /AI SECURITY AUDIT REPORT/i);
    assert.match(parsed.text, /example\.com/i);
    assert.match(parsed.text, /Scoring Methodology/i);
    assert.match(parsed.text, /Scan Limitations/i);
  } finally {
    await parser.destroy().catch(() => {});
  }

  // HTTP auth, ownership & rate limiter mounted
  assert.equal(typeof securityScanRateLimiter, 'function');

  const prodApp = express();
  prodApp.use(cookieParser());
  prodApp.use('/api', apiRoutes);
  prodApp.use(errorHandler);

  const ctrlApp = express();
  ctrlApp.use((req, _res, next) => {
    const uid = req.headers['x-test-user'];
    if (uid) req.user = { id: uid, role: 'user' };
    next();
  });
  ctrlApp.get('/api/security-auditor/scans', listSecurityScansHandler);
  ctrlApp.get('/api/security-auditor/scans/compare', compareSecurityScansHandler);
  ctrlApp.get('/api/security-auditor/scans/:id', getSecurityScanHandler);
  ctrlApp.get('/api/security-auditor/scans/:id/report.pdf', downloadSecurityReportPdfHandler);
  ctrlApp.delete('/api/security-auditor/scans/:id', deleteSecurityScanHandler);
  ctrlApp.use(errorHandler);

  const prodServer = await new Promise((resolve) => { const s = prodApp.listen(0, '127.0.0.1', () => resolve(s)); });
  const ctrlServer = await new Promise((resolve) => { const s = ctrlApp.listen(0, '127.0.0.1', () => resolve(s)); });

  try {
    const pBase = `http://127.0.0.1:${prodServer.address().port}/api`;
    const cBase = `http://127.0.0.1:${ctrlServer.address().port}/api`;

    assert.equal((await fetch(`${pBase}/security-auditor/scans`)).status, 401);
    assert.equal((await fetch(`${pBase}/security-auditor/scan`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${cBase}/security-auditor/scans/${scan1.id}`, { headers: { 'x-test-user': userB } })).status, 404);
    assert.equal((await fetch(`${cBase}/security-auditor/scans/${scan1.id}`, { headers: { 'x-test-user': userA } })).status, 200);

    const pdfRes = await fetch(`${cBase}/security-auditor/scans/${scan1.id}/report.pdf`, { headers: { 'x-test-user': userA } });
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
    assert.equal(pdfRes.headers.get('x-content-type-options'), 'nosniff');

    const delRes = await fetch(`${cBase}/security-auditor/scans/${scan1.id}`, { method: 'DELETE', headers: { 'x-test-user': userA } });
    assert.equal(delRes.status, 200);
  } finally {
    prodServer.closeAllConnections?.();
    ctrlServer.closeAllConnections?.();
    prodServer.close();
    ctrlServer.close();
    await db.execute('DELETE FROM security_findings WHERE user_id IN (?, ?)', [userA, userB]);
    await db.execute('DELETE FROM security_scans WHERE user_id IN (?, ?)', [userA, userB]);
    await db.execute('DELETE FROM users WHERE id IN (?, ?)', [userA, userB]);
  }
});

test('Batch 1 HIGH-01: Expired/untrusted TLS error, unreachable host, and malformed redirect return inconclusive scan instead of crashing 500', async () => {
  // 1. Expired/self-signed TLS error on HTTP fetch -> still runs TLS probe & reports critical TLS finding
  const tlsFailScan = await runSecurityAudit('https://expired.example.com', {
    validateFn: async (u) => validateSecurityTargetUrl(u, { dnsLookup: makePublicDns() }),
    requestFn: async () => {
      const err = new Error('certificate has expired');
      err.code = 'CERT_HAS_EXPIRED';
      throw err;
    },
    inspectTlsFn: async () => ({
      reachable: true,
      authorized: false,
      authorizationError: 'CERT_HAS_EXPIRED',
      protocol: 'TLSv1.3',
      validFrom: '2024-01-01T00:00:00.000Z',
      validTo: '2025-01-01T00:00:00.000Z',
      daysUntilExpiry: -100,
      hostnameMatch: true,
      issuer: 'Expired CA',
      subject: 'expired.example.com',
      error: null,
    }),
    dnsResolver: makeMockDnsResolver(),
  });
  assert.equal(tlsFailScan.status, 'completed');
  assert.equal(tlsFailScan.findings.find((f) => f.checkKey === 'http_reachability')?.status, 'inconclusive');
  assert.equal(tlsFailScan.findings.find((f) => f.checkKey === 'tls_expiry')?.status, 'failed');
  assert.equal(tlsFailScan.riskLevel, 'critical');

  // 2. Malformed Location header -> inconclusive finding, no throw
  const badRedirectScan = await runSecurityAudit('https://badredir.example.com', {
    validateFn: async (u) => validateSecurityTargetUrl(u, { dnsLookup: makePublicDns() }),
    requestFn: async () => ({
      statusCode: 302,
      redirectLocation: 'http://[::invalid',
      headers: {},
    }),
    inspectTlsFn: makeHealthyTls(),
    dnsResolver: makeMockDnsResolver(),
  });
  assert.equal(badRedirectScan.status, 'completed');
  assert.equal(badRedirectScan.findings.find((f) => f.checkKey === 'malformed_redirect')?.status, 'inconclusive');
});

test('Batch 4: frame-ancestors wildcards/schemes fail, Referrer-Policy uses last valid token, default-src unsafe-inline caught', async () => {
  const baseValidate = async (u) => {
    const parsed = new URL(u);
    return { parsed, hostname: parsed.hostname, pinnedIp: '93.184.216.34' };
  };

  // 1) Permissive frame-ancestors * and https: must FAIL; Referrer-Policy last token unsafe-url must FAIL; default-src 'unsafe-inline' must FAIL
  const badScan = await runSecurityAudit('https://example.com', {
    validateFn: baseValidate,
    requestFn: async () => ({
      statusCode: 200,
      headers: {
        'strict-transport-security': 'max-age=31536000; includeSubDomains',
        'content-security-policy': "default-src 'self' 'unsafe-inline'; frame-ancestors https: *",
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'strict-origin, unsafe-url',
      },
      body: '<html><head><title>Test</title></head><body>ok</body></html>',
    }),
    inspectTlsFn: makeHealthyTls(),
    dnsResolver: makeMockDnsResolver(),
  });
  assert.equal(badScan.findings.find((f) => f.checkKey === 'header_xfo')?.status, 'failed');
  assert.equal(badScan.findings.find((f) => f.checkKey === 'header_referrer')?.status, 'failed');
  assert.equal(badScan.findings.find((f) => f.checkKey === 'header_csp')?.status, 'failed');

  // 2) Restrictive frame-ancestors 'self', Referrer-Policy ending in strong token, script-src overriding default-src unsafe-inline must PASS
  const goodScan = await runSecurityAudit('https://example.com', {
    validateFn: baseValidate,
    requestFn: async () => ({
      statusCode: 200,
      headers: {
        'strict-transport-security': 'max-age=31536000; includeSubDomains',
        'content-security-policy': "default-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'self'",
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'unsafe-url, strict-origin-when-cross-origin',
      },
      body: '<html><head><title>Test</title></head><body>ok</body></html>',
    }),
    inspectTlsFn: makeHealthyTls(),
    dnsResolver: makeMockDnsResolver(),
  });
  assert.equal(goodScan.findings.find((f) => f.checkKey === 'header_xfo')?.status, 'passed');
  assert.equal(goodScan.findings.find((f) => f.checkKey === 'header_referrer')?.status, 'passed');
  assert.equal(goodScan.findings.find((f) => f.checkKey === 'header_csp')?.status, 'passed');
});

test('Batch 4: global scan timeout triggers SCAN_TIMEOUT and AbortSignal cancels DNS checks immediately', async () => {
  const baseValidate = async (u) => {
    const parsed = new URL(u);
    return { parsed, hostname: parsed.hostname, pinnedIp: '93.184.216.34' };
  };

  await assert.rejects(
    () =>
      runSecurityAudit('https://example.com', {
        scanTimeoutMs: 50,
        validateFn: baseValidate,
        requestFn: async ({ signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
          }),
        inspectTlsFn: makeHealthyTls(),
        dnsResolver: makeMockDnsResolver(),
      }),
    (err) => err?.name === 'TimeoutError' && err?.code === 'SCAN_TIMEOUT'
  );

  const ac = new AbortController();
  const hangingDns = {
    resolve4: () => new Promise(() => {}),
    resolve6: () => new Promise(() => {}),
    resolveMx: () => new Promise(() => {}),
    resolveNs: () => new Promise(() => {}),
    resolveTxt: () => new Promise(() => {}),
  };
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(
    () =>
      runDnsSecurityChecks('example.com', {
        dnsResolver: hangingDns,
        signal: ac.signal,
      }),
    (err) => err?.name === 'AbortError'
  );
});

test('H1 & M1: pre-aborted signal, stalled validateFn DNS, and cancelled IP-literal TLS fail cleanly with AbortError/SCAN_TIMEOUT', async () => {
  // 1) Pre-aborted signal before runSecurityAudit
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () =>
      runSecurityAudit('https://example.com', {
        signal: preAborted.signal,
        validateFn: async (u) => {
          const parsed = new URL(u);
          return { parsed, hostname: parsed.hostname, pinnedIp: '93.184.216.34' };
        },
        requestFn: async () => {
          throw new Error('Should not execute HTTP request when pre-aborted');
        },
      }),
    (err) => err?.name === 'AbortError'
  );

  // 2) Stalled validateFn DNS hits global SCAN_TIMEOUT
  await assert.rejects(
    () =>
      runSecurityAudit('https://slow-dns.example.com', {
        scanTimeoutMs: 50,
        validateFn: () => new Promise(() => {}),
      }),
    (err) => err?.name === 'TimeoutError' && err?.code === 'SCAN_TIMEOUT'
  );

  // 3) Cancelled TLS check on IP literal must NOT return completed HTTP 201 scan
  await assert.rejects(
    () =>
      runSecurityAudit('https://93.184.216.34', {
        scanTimeoutMs: 50,
        validateFn: async (u) => {
          const parsed = new URL(u);
          return { parsed, hostname: parsed.hostname, pinnedIp: '93.184.216.34' };
        },
        requestFn: async () => ({ statusCode: 200, headers: {}, body: '<html></html>' }),
        inspectTlsFn: async ({ signal }) =>
          new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve({ reachable: false, error: 'TLS check cancelled.' }), { once: true });
          }),
      }),
    (err) => err?.name === 'TimeoutError' && err?.code === 'SCAN_TIMEOUT'
  );
});
