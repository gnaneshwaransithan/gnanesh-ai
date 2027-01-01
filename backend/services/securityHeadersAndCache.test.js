import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { getCsrfCookieOptions, noStoreApi, requireCsrf } from '../middleware/csrf.js';
import { errorHandler } from '../middleware/errorHandler.js';

function buildTestApp() {
  const app = express();
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
      },
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );
  app.use(cookieParser());
  app.use(express.json());

  const testLimiter = rateLimit({
    windowMs: 60_000,
    limit: 20,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
  });

  app.use('/api', noStoreApi, testLimiter, requireCsrf);

  app.get('/api/json', (_req, res) => res.json({ ok: true }));
  app.get('/api/auth/check', (_req, res) => res.status(401).json({ error: 'Unauthorized' }));
  app.get('/api/admin/check', (_req, res) => res.status(401).json({ error: 'Auth required' }));
  app.post('/api/mutate', (_req, res) => res.json({ mutated: true }));
  app.get('/api/boom', (_req, _res, next) => next(new Error('SECRET_INTERNAL_STACK_DETAIL')));
  app.get('/api/sse', (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.write('event: done\ndata: {"ok":true}\n\n');
    res.end();
  });

  app.use(errorHandler);
  return app;
}

test('API security headers, private no-store caching, CSRF/Origin blocking, SSE override, and sanitized 500s', async () => {
  const app = buildTestApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Normal JSON response
    const rJson = await fetch(`${base}/api/json`);
    assert.equal(rJson.status, 200);
    assert.equal(rJson.headers.get('cache-control'), 'private, no-store');
    assert.equal(rJson.headers.get('x-content-type-options'), 'nosniff');
    assert.match(rJson.headers.get('content-security-policy') || '', /default-src 'none'/);
    assert.match(rJson.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);

    // 401 unauthorized auth & admin responses stay no-store
    const rAuth = await fetch(`${base}/api/auth/check`);
    assert.equal(rAuth.status, 401);
    assert.equal(rAuth.headers.get('cache-control'), 'private, no-store');

    const rAdmin = await fetch(`${base}/api/admin/check`);
    assert.equal(rAdmin.status, 401);
    assert.equal(rAdmin.headers.get('cache-control'), 'private, no-store');

    // Missing CSRF rejected 403 CSRF_INVALID with no-store
    const rCsrf = await fetch(`${base}/api/mutate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(rCsrf.status, 403);
    assert.equal(rCsrf.headers.get('cache-control'), 'private, no-store');
    const csrfBody = await rCsrf.json();
    assert.equal(csrfBody.code, 'CSRF_INVALID');

    // Disallowed Origin rejected 403 ORIGIN_NOT_ALLOWED with no-store
    const rOrigin = await fetch(`${base}/api/mutate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: '{}',
    });
    assert.equal(rOrigin.status, 403);
    assert.equal(rOrigin.headers.get('cache-control'), 'private, no-store');
    const originBody = await rOrigin.json();
    assert.equal(originBody.code, 'ORIGIN_NOT_ALLOWED');

    // 500 error sanitized and stays no-store
    const origErr = console.error;
    console.error = () => {};
    let rBoom;
    try {
      rBoom = await fetch(`${base}/api/boom`);
    } finally {
      console.error = origErr;
    }
    assert.equal(rBoom.status, 500);
    assert.equal(rBoom.headers.get('cache-control'), 'private, no-store');
    const boomBody = await rBoom.json();
    assert.equal(boomBody.error, 'Internal server error');
    assert.ok(!JSON.stringify(boomBody).includes('SECRET_INTERNAL_STACK_DETAIL'));

    // SSE cleanly overrides Cache-Control to no-cache, no-transform
    const rSse = await fetch(`${base}/api/sse`);
    assert.equal(rSse.status, 200);
    assert.equal(rSse.headers.get('cache-control'), 'no-cache, no-transform');
    assert.match(rSse.headers.get('content-type') || '', /text\/event-stream/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('CSRF cookie options preserve double-submit accessibility and safe path', () => {
  const opts = getCsrfCookieOptions();
  assert.equal(opts.httpOnly, false);
  assert.equal(opts.path, '/');
  assert.ok(opts.maxAge > 0);
});
