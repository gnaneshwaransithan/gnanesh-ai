import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateBrowserRequestSafety,
  getActiveBrowserRenderCount,
  isBrowserRenderEnabled,
  releaseBrowserSlot,
  renderPageHtmlWithBrowser,
  resolveMaxConcurrentBrowsers,
  tryAcquireBrowserSlot,
} from './browserRenderService.js';

test('resolveMaxConcurrentBrowsers defaults to 1 and caps at 2', () => {
  assert.equal(resolveMaxConcurrentBrowsers({}), 1);
  assert.equal(resolveMaxConcurrentBrowsers({ MAX_CONCURRENT_BROWSERS: '0' }), 1);
  assert.equal(resolveMaxConcurrentBrowsers({ MAX_CONCURRENT_BROWSERS: '2' }), 2);
  assert.equal(resolveMaxConcurrentBrowsers({ MAX_CONCURRENT_BROWSERS: '10' }), 2);
});

test('browser concurrency semaphore limits active slots and releases cleanly', () => {
  const before = getActiveBrowserRenderCount();
  assert.equal(tryAcquireBrowserSlot(1), true);
  assert.equal(getActiveBrowserRenderCount(), before + 1);
  assert.equal(tryAcquireBrowserSlot(1), false);
  releaseBrowserSlot();
  assert.equal(getActiveBrowserRenderCount(), before);
  // Extra release never goes negative
  releaseBrowserSlot();
  assert.equal(getActiveBrowserRenderCount(), 0);
});

test('isBrowserRenderEnabled defaults to false in production', () => {
  assert.equal(isBrowserRenderEnabled({ NODE_ENV: 'production' }), false);
  assert.equal(isBrowserRenderEnabled({ NODE_ENV: 'production', ENABLE_BROWSER_RENDER: 'true' }), true);
  assert.equal(isBrowserRenderEnabled({ NODE_ENV: 'development' }), true);
  assert.equal(isBrowserRenderEnabled({ NODE_ENV: 'development', ENABLE_BROWSER_RENDER: 'false' }), false);
});

test('renderPageHtmlWithBrowser returns concurrencyLimited when semaphore is full', async () => {
  assert.equal(tryAcquireBrowserSlot(1), true);
  try {
    const res = await renderPageHtmlWithBrowser('https://example.com', undefined, {
      env: { NODE_ENV: 'development', ENABLE_BROWSER_RENDER: 'true', MAX_CONCURRENT_BROWSERS: '1' },
      validateUrlImpl: async (u) => ({ parsed: new URL(u) }),
    });
    assert.equal(res.available, false);
    assert.equal(res.concurrencyLimited, true);
  } finally {
    releaseBrowserSlot();
  }
});

test('renderPageHtmlWithBrowser respects pre-aborted signal before spawning Chrome', async () => {
  const ac = new AbortController();
  ac.abort();
  const res = await renderPageHtmlWithBrowser('https://example.com', ac.signal, {
    env: { NODE_ENV: 'development', ENABLE_BROWSER_RENDER: 'true' },
    validateUrlImpl: async (u) => ({ parsed: new URL(u) }),
  });
  assert.equal(res.html, null);
  assert.match(res.reason, /aborted/i);
  assert.equal(getActiveBrowserRenderCount(), 0);
});

test('evaluateBrowserRequestSafety blocks unsafe private URLs and allows safe data images', async () => {
  const allowedImg = await evaluateBrowserRequestSafety('data:image/png;base64,AAAA');
  assert.equal(allowedImg.allowed, true);
  const blocked = await evaluateBrowserRequestSafety('http://127.0.0.1:8080/admin', async () => {
    throw new Error('Blocked loopback IP');
  });
  assert.equal(blocked.allowed, false);
  assert.match(blocked.reason, /loopback/i);
});
