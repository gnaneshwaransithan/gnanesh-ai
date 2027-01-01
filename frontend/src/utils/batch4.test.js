import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchWithTimeout } from './fetchWithTimeout.js';
import { computeUniformUpscaleSize } from './imageScaleUtils.js';
import { buildJsRunnerSrcDoc, buildPreviewDocument } from './workspacePreview.js';

test('fetchWithTimeout returns response on normal completion', async () => {
  const res = await fetchWithTimeout(
    'https://example.test/ok',
    {},
    500,
    async () => ({ ok: true, status: 200 })
  );
  assert.equal(res.status, 200);
});

test('fetchWithTimeout distinguishes timeout even when caller supplies AbortSignal', async () => {
  const callerController = new AbortController();
  let seenSignal = null;
  await assert.rejects(
    () =>
      fetchWithTimeout(
        'https://example.test/slow',
        { signal: callerController.signal },
        40,
        (_url, { signal }) => {
          seenSignal = signal;
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason || new DOMException('Aborted', 'AbortError')), { once: true });
          });
        }
      ),
    (err) => err?.name === 'TimeoutError' && err?.code === 'REQUEST_TIMEOUT'
  );
  assert.ok(seenSignal);
  assert.equal(seenSignal.aborted, true);
  assert.equal(callerController.signal.aborted, false);
});

test('fetchWithTimeout preserves AbortError when caller cancels', async () => {
  const callerController = new AbortController();
  const promise = fetchWithTimeout(
    'https://example.test/cancel',
    { signal: callerController.signal },
    5000,
    (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason || new DOMException('Aborted', 'AbortError')), { once: true });
      })
  );
  setTimeout(() => callerController.abort(), 15);
  await assert.rejects(
    () => promise,
    (err) => err?.name === 'AbortError' && err?.code === 'REQUEST_CANCELLED'
  );
});

test('fetchWithTimeout rejects immediately if caller signal is already aborted', async () => {
  const callerController = new AbortController();
  callerController.abort();
  let called = false;
  await assert.rejects(
    () =>
      fetchWithTimeout('https://example.test/never', { signal: callerController.signal }, 5000, async () => {
        called = true;
        return { ok: true };
      }),
    (err) => err?.name === 'AbortError' && err?.code === 'REQUEST_CANCELLED'
  );
  assert.equal(called, false);
});

test('computeUniformUpscaleSize preserves aspect ratio for landscape, portrait, square, and capped images', () => {
  const landscape = computeUniformUpscaleSize(1280, 720, 2048, 2);
  assert.deepEqual(landscape, { width: 2048, height: 1152, scale: 1.6, capped: true });
  assert.equal(Math.round((landscape.width / landscape.height) * 100), Math.round((1280 / 720) * 100));

  const portrait = computeUniformUpscaleSize(720, 1280, 2048, 2);
  assert.deepEqual(portrait, { width: 1152, height: 2048, scale: 1.6, capped: true });
  assert.equal(Math.round((portrait.width / portrait.height) * 100), Math.round((720 / 1280) * 100));

  const square = computeUniformUpscaleSize(1024, 1024, 2048, 2);
  assert.deepEqual(square, { width: 2048, height: 2048, scale: 2, capped: false });

  const alreadyMax = computeUniformUpscaleSize(2048, 2048, 2048, 2);
  assert.deepEqual(alreadyMax, { width: 2048, height: 2048, scale: 1, capped: true });
});

test('buildPreviewDocument injects defense-in-depth meta CSP inside srcDoc', () => {
  const built = buildPreviewDocument([
    { id: '1', name: 'index.html', language: 'html', content: '<html><head></head><body>Hi</body></html>' },
  ]);
  assert.equal(built.ok, true);
  assert.match(built.srcDoc, /http-equiv="Content-Security-Policy"/);
  assert.match(built.srcDoc, /connect-src 'none'/);
  assert.match(built.srcDoc, /form-action 'none'/);
  assert.match(built.srcDoc, /object-src 'none'/);
});

test('H2: buildJsRunnerSrcDoc executes JS without new Function/eval and escapes </script>', () => {
  const malicious = 'console.log("ok"); </script><script>alert(1)</script>';
  const doc = buildJsRunnerSrcDoc(malicious, 'run-123');
  assert.doesNotMatch(doc, /new Function\s*\(/);
  assert.doesNotMatch(doc, /\beval\s*\(/);
  assert.match(doc, /script-src 'unsafe-inline'/);
  assert.match(doc, /connect-src 'none'/);
  assert.match(doc, /<\\\/script><script>alert\(1\)<\\\/script>/i);
  assert.match(doc, /"run-123"/);
});
