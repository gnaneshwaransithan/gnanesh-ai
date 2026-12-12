import { spawn } from 'node:child_process';
import fs from 'node:fs';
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
 * Lightweight bounded headless-Chrome CDP fallback for JS-rendered product pages.
 * Re-validates URL with SSRF protection before launching and strictly enforces timeouts.
 */
export async function renderPageHtmlWithBrowser(rawUrl, signal, options = {}) {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    return { available: false, html: null, reason: 'Headless Chrome binary not available.' };
  }

  // SSRF validation before launching browser
  const { parsed } = await validateAndResolveUrl(rawUrl);

  const timeoutMs = Number(options.timeoutMs) || RENDER_TIMEOUT_MS;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-js-render-'));
  const port = 9300 + Math.floor(Math.random() * 500);

  let chrome = null;
  let ws = null;
  let timedOut = false;

  const cleanup = () => {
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
    setTimeout(() => {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }, 250);
  };

  try {
    chrome = spawn(
      chromePath,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--disable-extensions',
        '--mute-audio',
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

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.navigate', { url: parsed.href });

    const waitMs = Math.min(SETTLE_WAIT_MS, Math.max(200, deadline - Date.now() - 800));
    await new Promise((r) => setTimeout(r, waitMs));

    const evalRes = await send('Runtime.evaluate', {
      expression: 'document.documentElement ? document.documentElement.outerHTML : ""',
      returnByValue: true,
    });

    const html = String(evalRes?.result?.value || '');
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
  }
}
