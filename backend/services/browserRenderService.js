import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { validateAndResolveUrl } from './webFetchService.js';

const DEFAULT_CHROME_PATHS = [
  process.env.CHROME_PATH,
  process.env.PUPPETEER_EXECUTABLE_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].filter(Boolean);

const RENDER_TIMEOUT_MS = 8500;
const SETTLE_WAIT_MS = 900;
const MAX_RENDERED_HTML_BYTES = 2 * 1024 * 1024; // 2 MB
const DEFAULT_MAX_CONCURRENT_BROWSERS = 1;
const HARD_MAX_CONCURRENT_BROWSERS = 2;

let activeBrowserRenders = 0;

export function resolveMaxConcurrentBrowsers(env = process.env) {
  const parsed = Number.parseInt(String(env?.MAX_CONCURRENT_BROWSERS ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_MAX_CONCURRENT_BROWSERS;
  return Math.min(HARD_MAX_CONCURRENT_BROWSERS, parsed);
}

export function getActiveBrowserRenderCount() {
  return activeBrowserRenders;
}

export function tryAcquireBrowserSlot(limit = DEFAULT_MAX_CONCURRENT_BROWSERS) {
  const safeLimit = Math.max(1, Math.min(HARD_MAX_CONCURRENT_BROWSERS, Number(limit) || 1));
  if (activeBrowserRenders >= safeLimit) return false;
  activeBrowserRenders += 1;
  return true;
}

export function releaseBrowserSlot() {
  if (activeBrowserRenders > 0) activeBrowserRenders -= 1;
}

export function findChromeExecutable() {
  for (const p of DEFAULT_CHROME_PATHS) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Allocate an ephemeral free loopback-only TCP port from the OS instead of a random fixed range.
 */
export function allocateFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((closeErr) => {
        if (closeErr || !port) return reject(closeErr || new Error('Failed to allocate loopback port.'));
        return resolve(port);
      });
    });
  });
}

/**
 * Validate a CDP-intercepted navigation/subresource URL before allowing Chrome to proceed.
 * Blocks private, loopback, link-local, metadata, reserved, IPv6-mapped IPv4, and non-HTTP(S) URLs.
 */
export async function evaluateBrowserRequestSafety(rawUrl, validateFn = validateAndResolveUrl) {
  const urlStr = String(rawUrl || '').trim();
  if (!urlStr || urlStr === 'about:blank') {
    return { allowed: true };
  }
  if (/^data:image\/(png|jpeg|jpg|gif|webp);base64,/i.test(urlStr)) {
    return { allowed: true };
  }
  try {
    await validateFn(urlStr);
    return { allowed: true };
  } catch (err) {
    return { allowed: false, reason: err?.message || 'Blocked unsafe URL.' };
  }
}

/**
 * Lightweight bounded headless-Chrome CDP fallback for JS-rendered product pages.
 * Uses an OS-allocated loopback-only CDP port, intercepts all network requests & redirects
 * via CDP Fetch.requestPaused with SSRF validation, and caps returned HTML size.
 */
export function isBrowserRenderEnabled(env = process.env) {
  if (env.NODE_ENV === 'production') {
    return String(env.ENABLE_BROWSER_RENDER || '').trim().toLowerCase() === 'true';
  }
  return String(env.ENABLE_BROWSER_RENDER || '').trim().toLowerCase() !== 'false';
}

export async function renderPageHtmlWithBrowser(rawUrl, signal, options = {}) {
  const env = options.env || process.env;
  if (!isBrowserRenderEnabled(env)) {
    return {
      available: false,
      html: null,
      reason: 'Headless browser rendering is disabled in this environment.',
    };
  }
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    return { available: false, html: null, reason: 'Headless Chrome binary not available.' };
  }

  if (signal?.aborted) {
    return { available: true, html: null, timedOut: false, reason: 'Request aborted.' };
  }
  const validateFn = options.validateUrlImpl || validateAndResolveUrl;
  const { parsed } = await validateFn(rawUrl);

  const maxConcurrent = resolveMaxConcurrentBrowsers(env);
  if (!tryAcquireBrowserSlot(maxConcurrent)) {
    return {
      available: false,
      html: null,
      concurrencyLimited: true,
      reason: `Headless browser concurrency limit reached (${maxConcurrent} active).`,
    };
  }

  const timeoutMs = Number(options.timeoutMs) || RENDER_TIMEOUT_MS;
  let userDataDir = null;
  let chrome = null;
  let ws = null;
  let timedOut = false;

  const onAbort = () => {
    try {
      ws?.close();
    } catch {
      // ignore
    }
    try {
      chrome?.kill('SIGKILL');
    } catch {
      // ignore
    }
  };
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const cleanup = () => {
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
    onAbort();
    if (userDataDir) {
      setTimeout(() => {
        try {
          fs.rmSync(userDataDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }, 250);
    }
  };

  try {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-js-render-'));
    const port = await allocateFreeLoopbackPort();
    if (signal?.aborted) throw new Error('Request aborted.');
    chrome = spawn(
      chromePath,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-sync',
        '--mute-audio',
        '--remote-debugging-address=127.0.0.1',
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: 'ignore' }
    );

    const deadline = Date.now() + timeoutMs;
    let targets = null;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('Request aborted.');
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`);
        if (res.ok) {
          targets = await res.json();
          if (Array.isArray(targets) && targets.some((t) => t.type === 'page')) break;
        }
      } catch {
        // wait for CDP port
      }
      await new Promise((r) => setTimeout(r, 180));
    }

    const pageTarget = Array.isArray(targets) ? targets.find((t) => t.type === 'page') : null;
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error('Timed out starting headless browser renderer.');
    }

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Browser CDP socket timeout.')), 2000);
      ws.addEventListener(
        'open',
        () => {
          clearTimeout(t);
          resolve();
        },
        { once: true }
      );
      ws.addEventListener(
        'error',
        (e) => {
          clearTimeout(t);
          reject(new Error(e?.message || 'Browser CDP socket error.'));
        },
        { once: true }
      );
    });

    let msgSeq = 1;
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = msgSeq++;
        const remaining = Math.max(500, deadline - Date.now());
        const timer = setTimeout(() => {
          timedOut = true;
          reject(new Error('Browser render timed out.'));
        }, remaining);

        const onMsg = (ev) => {
          let msg;
          try {
            msg = JSON.parse(ev.data.toString());
          } catch {
            return;
          }
          if (msg.id === id) {
            clearTimeout(timer);
            ws.removeEventListener('message', onMsg);
            if (msg.error) reject(new Error(msg.error.message));
            else resolve(msg.result);
          }
        };
        ws.addEventListener('message', onMsg);
        ws.send(JSON.stringify({ id, method, params }));
      });

    // Intercept EVERY navigation, redirect, and subresource request to prevent SSRF bypasses
    const onIntercept = async (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data.toString());
      } catch {
        return;
      }
      if (msg.method !== 'Fetch.requestPaused') return;
      const requestId = msg.params?.requestId;
      const reqUrl = msg.params?.request?.url;
      if (!requestId) return;

      if (signal?.aborted) {
        try {
          ws.send(
            JSON.stringify({
              id: msgSeq++,
              method: 'Fetch.failRequest',
              params: { requestId, errorReason: 'Aborted' },
            })
          );
        } catch {
          // socket closing
        }
        return;
      }

      const check = await evaluateBrowserRequestSafety(reqUrl, validateFn);
      try {
        if (check.allowed) {
          ws.send(JSON.stringify({ id: msgSeq++, method: 'Fetch.continueRequest', params: { requestId } }));
        } else {
          ws.send(
            JSON.stringify({
              id: msgSeq++,
              method: 'Fetch.failRequest',
              params: { requestId, errorReason: 'AccessDenied' },
            })
          );
        }
      } catch {
        // socket closing
      }
    };
    ws.addEventListener('message', onIntercept);

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    await send('Page.navigate', { url: parsed.href });

    const waitMs = Math.min(SETTLE_WAIT_MS, Math.max(200, deadline - Date.now() - 800));
    await new Promise((r) => setTimeout(r, waitMs));

    const evalRes = await send('Runtime.evaluate', {
      expression: 'document.documentElement ? document.documentElement.outerHTML : ""',
      returnByValue: true,
    });

    const rawHtml = String(evalRes?.result?.value || '');
    const html = rawHtml.length > MAX_RENDERED_HTML_BYTES ? rawHtml.slice(0, MAX_RENDERED_HTML_BYTES) : rawHtml;
    return {
      available: true,
      html,
      reason: html ? null : 'Empty rendered HTML.',
    };
  } catch (err) {
    return {
      available: true,
      html: null,
      timedOut,
      reason: err?.message || 'JS render failed.',
    };
  } finally {
    cleanup();
    releaseBrowserSlot();
  }
}
