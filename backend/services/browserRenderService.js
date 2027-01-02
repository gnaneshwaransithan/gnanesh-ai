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

const DESIGN_INSPECT_EVAL_SCRIPT = `(() => {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const docEl = document.documentElement;
  const scrollWidth = docEl ? docEl.scrollWidth : vw;
  const scrollHeight = docEl ? docEl.scrollHeight : vh;

  const cssSelector = (el) => {
    if (!el || !el.tagName) return 'unknown';
    const tag = el.tagName.toLowerCase();
    if (el.id) return tag + '#' + el.id.slice(0, 40);
    const cls = typeof el.className === 'string'
      ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).join('.')
      : '';
    return cls ? tag + '.' + cls.slice(0, 50) : tag;
  };

  const isIntentionallyHiddenA11y = (el, style, rect) => {
    const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
    const isSrClass = /\\b(sr-only|screen-reader-text|visually-hidden|skip-link|skip-to-content)\\b/.test(cls);
    const isClipPattern =
      (style.clip === 'rect(0px, 0px, 0px, 0px)' || style.clip === 'rect(1px, 1px, 1px, 1px)' ||
       (style.clipPath && style.clipPath.includes('inset(50%)'))) ||
      (rect.width <= 2 && rect.height <= 2 && style.overflow === 'hidden');
    const isOffscreen = rect.right < 0 || rect.left < -100;
    return isClipPattern || (isSrClass && (isOffscreen || rect.width <= 4 || style.position === 'absolute'));
  };

  const isVisible = (el) => {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    if (isIntentionallyHiddenA11y(el, style, rect)) return false;
    return true;
  };

  const getEffectiveOpacity = (el) => {
    let op = 1;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const o = parseFloat(window.getComputedStyle(cur).opacity);
      if (Number.isFinite(o)) op *= o;
      cur = cur.parentElement;
    }
    return Math.max(0, Math.min(1, op));
  };

  const parseRgb = (str) => {
    const m = String(str || '').match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?\\)/i);
    if (!m) return null;
    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
  };

  const blendOver = (fg, bg) => {
    const a = fg.a ?? 1;
    if (a >= 0.99) return fg;
    return {
      r: Math.round(fg.r * a + bg.r * (1 - a)),
      g: Math.round(fg.g * a + bg.g * (1 - a)),
      b: Math.round(fg.b * a + bg.b * (1 - a)),
      a: 1,
    };
  };

  const luminance = ({ r, g, b }) => {
    const toLin = (c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
  };

  const contrastRatio = (fg, bg) => {
    if (!fg || !bg || bg.a === 0) return null;
    const blended = blendOver(fg, bg);
    const l1 = luminance(blended);
    const l2 = luminance(bg);
    const lighter = Math.max(l1, l2);
    const darker = Math.min(l1, l2);
    return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100;
  };

  const resolveBgInfo = (el) => {
    const layers = [];
    let cur = el;
    let hasBgImage = false;
    let foundOpaque = false;
    while (cur && cur.nodeType === 1) {
      const st = window.getComputedStyle(cur);
      const bgImg = st.backgroundImage;
      const parsed = parseRgb(st.backgroundColor);
      if (bgImg && bgImg !== 'none') {
        hasBgImage = true;
      }
      if (parsed && parsed.a > 0.01) {
        layers.push(parsed);
        if (parsed.a >= 0.99) {
          foundOpaque = true;
          break;
        }
      }
      if (bgImg && bgImg !== 'none' && (!parsed || parsed.a < 0.99)) {
        // Background image or gradient without opaque solid background above it
        break;
      }
      cur = cur.parentElement;
    }
    let bg = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i -= 1) {
      bg = blendOver(layers[i], bg);
    }
    const bgResolved = foundOpaque && !hasBgImage;
    return { bg, hasBgImage, bgResolved, hasExplicitBg: layers.length > 0 };
  };

  const overflowElements = [];
  const clippedElements = [];
  const oversizedImages = [];
  const brokenImages = [];
  const smallTextElements = [];
  const contrastIssues = [];
  const skipLinksChecked = [];

  const skipCandidates = Array.from(document.querySelectorAll('a.skip-link, a.screen-reader-text, a[href^="#main"], a[href^="#content"]')).slice(0, 4);
  for (const sk of skipCandidates) {
    skipLinksChecked.push({
      selector: cssSelector(sk),
      focusable: sk.tabIndex >= 0,
      hasTarget: Boolean(sk.getAttribute('href') && document.querySelector(sk.getAttribute('href'))),
    });
  }

  const allEls = Array.from(document.querySelectorAll('body *')).slice(0, 650);
  for (const el of allEls) {
    if (!isVisible(el)) continue;
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    const sel = cssSelector(el);

    // Only flag horizontal overflow when element actually extends past the right edge of the viewport
    // (or document has horizontal overflow), never offscreen left-negative skip links.
    if (rect.right > vw + 2 && rect.left < vw) {
      if (overflowElements.length < 10) {
        overflowElements.push({
          selector: sel,
          tag: el.tagName.toLowerCase(),
          rectWidth: Math.round(rect.width),
          right: Math.round(rect.right),
          viewportWidth: vw,
          overflowPx: Math.round(rect.right - vw),
          widthStyle: style.width,
        });
      }
    }

    if (
      (style.overflowX === 'hidden' || style.overflow === 'hidden') &&
      el.scrollWidth > el.clientWidth + 6 &&
      el.clientWidth > 12 &&
      style.textOverflow !== 'ellipsis'
    ) {
      if (clippedElements.length < 8) {
        clippedElements.push({
          selector: sel,
          clientWidth: el.clientWidth,
          scrollWidth: el.scrollWidth,
        });
      }
    }

    if (el.tagName === 'IMG') {
      if (!el.complete || el.naturalWidth === 0) {
        if (brokenImages.length < 10) {
          brokenImages.push({ selector: sel, src: String(el.currentSrc || el.getAttribute('src') || '').slice(0, 200) });
        }
      } else if (el.parentElement) {
        const pRect = el.parentElement.getBoundingClientRect();
        if (pRect.width > 0 && rect.width > pRect.width + 4) {
          if (oversizedImages.length < 8) {
            oversizedImages.push({ selector: sel, imgWidth: Math.round(rect.width), containerWidth: Math.round(pRect.width) });
          }
        }
      }
    }

    const directText = Array.from(el.childNodes)
      .filter((n) => n.nodeType === 3 && n.textContent.trim())
      .map((n) => n.textContent.trim())
      .join(' ');
    if (directText.length >= 4) {
      const fontSize = parseFloat(style.fontSize) || 16;
      const tagLower = el.tagName.toLowerCase();
      const clsLower = (typeof el.className === 'string' ? el.className : '').toLowerCase();
      const isRoleCaptionOrBadge =
        tagLower === 'small' ||
        tagLower === 'sup' ||
        tagLower === 'sub' ||
        tagLower === 'time' ||
        /\\b(badge|pill|tag|chip|caption|meta|footnote|label|breadcrumb)\\b/.test(clsLower);

      // Only flag small text (<12px) on actual body/prose copy (>= 24 chars and not badge/caption/meta)
      if (fontSize < 12 && directText.length >= 24 && !isRoleCaptionOrBadge && smallTextElements.length < 8) {
        smallTextElements.push({ selector: sel, fontSize: Math.round(fontSize * 10) / 10, sample: directText.slice(0, 40) });
      }

      const fg = parseRgb(style.color);
      const effOp = getEffectiveOpacity(el);
      if (fg) fg.a = (fg.a ?? 1) * effOp;
      const { bg, hasBgImage, bgResolved, hasExplicitBg } = resolveBgInfo(el);
      const ratio = contrastRatio(fg, bg);
      const isLarge = fontSize >= 24 || (fontSize >= 18.66 && Number(style.fontWeight) >= 700);
      const minRequired = isLarge ? 3.0 : 4.5;
      if (ratio !== null && ratio < minRequired && contrastIssues.length < 12) {
        contrastIssues.push({
          selector: sel,
          ratio,
          minRequired,
          color: style.color,
          backgroundColor: 'rgb(' + bg.r + ', ' + bg.g + ', ' + bg.b + ')',
          hasBgImage,
          bgResolved: Boolean(bgResolved && hasExplicitBg),
          fontSize: Math.round(fontSize * 10) / 10,
          fontWeight: style.fontWeight,
        });
      }
    }
  }

  const bodyStyle = document.body ? window.getComputedStyle(document.body) : null;
  const h1 = document.querySelector('h1');
  const h1Style = h1 ? window.getComputedStyle(h1) : null;
  const h2 = document.querySelector('h2');
  const h2Style = h2 ? window.getComputedStyle(h2) : null;
  const pEl = document.querySelector('p');
  const pStyle = pEl ? window.getComputedStyle(pEl) : null;
  const nav = document.querySelector('nav, header nav');
  const navRect = nav ? nav.getBoundingClientRect() : null;

  const headingLevels = Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6')).map((h) => Number(h.tagName[1]));
  let headingHierarchySkipped = false;
  for (let i = 1; i < headingLevels.length; i += 1) {
    if (headingLevels[i] - headingLevels[i - 1] > 1) { headingHierarchySkipped = true; break; }
  }

  const buttons = Array.from(document.querySelectorAll('button, [role="button"], a.btn, a.button, input[type="submit"], input[type="button"]'))
    .filter(isVisible)
    .slice(0, 20)
    .map((b) => {
      const s = window.getComputedStyle(b);
      const r = b.getBoundingClientRect();
      return {
        selector: cssSelector(b),
        label: (b.innerText || b.getAttribute('aria-label') || b.value || '').trim().slice(0, 40),
        fontSize: s.fontSize,
        borderRadius: s.borderRadius,
        padding: s.paddingTop + ' ' + s.paddingRight,
        backgroundColor: s.backgroundColor,
        color: s.color,
        overflowsViewport: r.right > vw + 2,
      };
    });

  const forms = Array.from(document.querySelectorAll('form')).slice(0, 10).map((f) => {
    const r = f.getBoundingClientRect();
    const requiredFields = f.querySelectorAll('[required]').length;
    const inputs = f.querySelectorAll('input, select, textarea').length;
    return {
      selector: cssSelector(f),
      action: String(f.getAttribute('action') || '').slice(0, 120),
      method: (f.getAttribute('method') || 'get').toLowerCase(),
      noValidate: f.hasAttribute('novalidate'),
      requiredFields,
      inputs,
      overflowsViewport: r.width > 0 && r.right > vw + 2,
    };
  });

  // Only flag empty href links if they are NOT JS/menu/tab/modal triggers (aria-expanded, role, data-*-toggle, or inside nav with submenu)
  const emptyHrefLinks = Array.from(document.querySelectorAll('a[href="#"], a[href=""], a:not([href])'))
    .filter((a) => {
      if (!isVisible(a)) return false;
      if (a.getAttribute('role') || a.hasAttribute('aria-expanded') || a.hasAttribute('aria-controls')) return false;
      if (a.getAttribute('data-bs-toggle') || a.getAttribute('data-toggle') || a.getAttribute('onclick')) return false;
      const parentLi = a.closest('li');
      if (parentLi && parentLi.querySelector('ul, .sub-menu, .dropdown-menu')) return false;
      return true;
    })
    .slice(0, 8)
    .map((a) => ({ selector: cssSelector(a), text: (a.innerText || '').trim().slice(0, 40) }));

  // Safe non-destructive interactive probe on tabs & aria-expanded toggles
  const interactionProbes = [];
  const safeToggles = Array.from(document.querySelectorAll('[role="tab"], [aria-expanded]')).filter(isVisible).slice(0, 3);
  for (const el of safeToggles) {
    const beforeExpanded = el.getAttribute('aria-expanded');
    const beforeSelected = el.getAttribute('aria-selected');
    try {
      el.click();
      const afterExpanded = el.getAttribute('aria-expanded');
      const afterSelected = el.getAttribute('aria-selected');
      const changed = beforeExpanded !== afterExpanded || beforeSelected !== afterSelected;
      if (changed && beforeExpanded !== null) el.click(); // restore
      interactionProbes.push({
        selector: cssSelector(el),
        text: (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 40),
        stateChanged: changed,
      });
    } catch {
      interactionProbes.push({ selector: cssSelector(el), stateChanged: false });
    }
  }

  const interactiveControls = {
    linksCount: document.querySelectorAll('a[href]').length,
    emptyHrefLinks,
    interactionProbes,
    navOverflows: Boolean(navRect && (navRect.right > vw + 2 || (nav && nav.scrollWidth > nav.clientWidth + 4))),
    tabsCount: document.querySelectorAll('[role="tab"]').length,
    accordionsCount: document.querySelectorAll('details, [aria-expanded]').length,
    modalsCount: document.querySelectorAll('[role="dialog"], dialog').length,
    searchInputsCount: document.querySelectorAll('input[type="search"], [role="search"] input').length,
    unlabeledButtons: Array.from(document.querySelectorAll('button, [role="button"]'))
      .filter((b) => isVisible(b) && !(b.innerText || b.getAttribute('aria-label') || b.getAttribute('title') || '').trim())
      .slice(0, 6)
      .map((b) => cssSelector(b)),
  };

  const rgbToHex = (str) => {
    const p = parseRgb(str);
    if (!p || p.a === 0) return null;
    const h = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
    return ('#' + h(p.r) + h(p.g) + h(p.b)).toUpperCase();
  };

  const fontFamilies = new Set();
  if (bodyStyle?.fontFamily) fontFamilies.add(bodyStyle.fontFamily.split(',')[0].trim().replace(/['"]/g, ''));
  if (h1Style?.fontFamily) fontFamilies.add(h1Style.fontFamily.split(',')[0].trim().replace(/['"]/g, ''));
  if (h2Style?.fontFamily) fontFamilies.add(h2Style.fontFamily.split(',')[0].trim().replace(/['"]/g, ''));

  const h3El = document.querySelector('h3');
  const h3Style = h3El ? window.getComputedStyle(h3El) : null;
  const h4El = document.querySelector('h4');
  const h4Style = h4El ? window.getComputedStyle(h4El) : null;
  const navLinkEl = document.querySelector('header nav a, nav a');
  const navLinkStyle = navLinkEl ? window.getComputedStyle(navLinkEl) : null;

  // Header & Footer inspection
  const headerEl = document.querySelector('header, [role="banner"]');
  const headerRect = headerEl ? headerEl.getBoundingClientRect() : null;
  const headerStyle = headerEl ? window.getComputedStyle(headerEl) : null;
  const headerLogo = headerEl ? headerEl.querySelector('img, svg, .logo, [class*="logo"]') : null;
  const headerLogoRect = headerLogo ? headerLogo.getBoundingClientRect() : null;
  const headerNavLinks = headerEl ? Array.from(headerEl.querySelectorAll('nav a, a')).filter(isVisible).length : 0;

  const footerEl = document.querySelector('footer, [role="contentinfo"]');
  const footerRect = footerEl ? footerEl.getBoundingClientRect() : null;
  const footerStyle = footerEl ? window.getComputedStyle(footerEl) : null;
  const footerText = footerEl ? (footerEl.innerText || '') : '';
  const footerCols = footerEl ? footerEl.querySelectorAll(':scope > div > div, :scope > div > ul, .footer-col, [class*="col"]').length : 0;

  // Colour palette (HEX) extraction
  const colorCounts = new Map();
  const bgHexCounts = new Map();
  const addHex = (map, val) => {
    const hex = rgbToHex(val);
    if (hex) map.set(hex, (map.get(hex) || 0) + 1);
  };
  if (bodyStyle) {
    addHex(colorCounts, bodyStyle.color);
    addHex(bgHexCounts, bodyStyle.backgroundColor);
  }
  if (h1Style) addHex(colorCounts, h1Style.color);
  for (const b of buttons.slice(0, 10)) {
    addHex(colorCounts, b.backgroundColor);
  }

  // Layout, container, card & section-by-section audit
  const sections = [];
  const sectionCandidates = Array.from(document.querySelectorAll('header, main > section, main > div, footer')).slice(0, 14);
  for (const sec of sectionCandidates) {
    if (!isVisible(sec)) continue;
    const sr = sec.getBoundingClientRect();
    if (sr.height < 24) continue;
    const ss = window.getComputedStyle(sec);
    const secHeading = sec.querySelector('h1, h2, h3');
    const secBgHex = rgbToHex(ss.backgroundColor);
    if (secBgHex) bgHexCounts.set(secBgHex, (bgHexCounts.get(secBgHex) || 0) + 1);
    sections.push({
      selector: cssSelector(sec),
      tag: sec.tagName.toLowerCase(),
      heading: secHeading ? (secHeading.innerText || '').trim().slice(0, 60) : null,
      height: Math.round(sr.height),
      width: Math.round(sr.width),
      paddingTop: ss.paddingTop,
      paddingBottom: ss.paddingBottom,
      paddingLeft: ss.paddingLeft,
      paddingRight: ss.paddingRight,
      backgroundColor: secBgHex || ss.backgroundColor,
      hasGradient: Boolean(ss.backgroundImage && ss.backgroundImage.includes('gradient')),
      textAlign: ss.textAlign,
      overflowsViewport: sr.right > vw + 2,
    });
  }

  const cardEls = Array.from(document.querySelectorAll('[class*="card"], article, .feature, .pricing-tier')).filter(isVisible).slice(0, 12);
  const cardStyles = cardEls.map((c) => {
    const cs = window.getComputedStyle(c);
    const cr = c.getBoundingClientRect();
    return {
      selector: cssSelector(c),
      borderRadius: cs.borderRadius,
      boxShadow: cs.boxShadow && cs.boxShadow !== 'none' ? cs.boxShadow.slice(0, 80) : 'none',
      width: Math.round(cr.width),
      height: Math.round(cr.height),
      backgroundColor: rgbToHex(cs.backgroundColor) || cs.backgroundColor,
    };
  });

  const containerEl = document.querySelector('main, .container, [class*="container"], .wrapper');
  const containerStyle = containerEl ? window.getComputedStyle(containerEl) : null;

  const fontsLoadedStatus = document.fonts ? Array.from(document.fonts).slice(0, 12).map((f) => ({
    family: f.family,
    status: f.status,
    weight: f.weight,
  })) : [];

  return {
    viewportWidth: vw,
    viewportHeight: vh,
    scrollWidth,
    scrollHeight,
    hasHorizontalOverflow: scrollWidth > vw + 2,
    overflowElements,
    clippedElements,
    oversizedImages,
    brokenImages,
    smallTextElements,
    contrastIssues,
    skipLinksChecked,
    headingHierarchySkipped,
    typography: {
      fontFamilies: Array.from(fontFamilies),
      bodyFontFamily: bodyStyle?.fontFamily || null,
      bodyFontSize: bodyStyle?.fontSize || null,
      bodyFontWeight: bodyStyle?.fontWeight || null,
      bodyLineHeight: bodyStyle?.lineHeight || null,
      bodyLetterSpacing: bodyStyle?.letterSpacing || null,
      bodyTextAlign: bodyStyle?.textAlign || null,
      bodyColor: bodyStyle?.color || null,
      bodyColorHex: rgbToHex(bodyStyle?.color),
      bodyBackgroundColor: bodyStyle?.backgroundColor || null,
      bodyBackgroundHex: rgbToHex(bodyStyle?.backgroundColor),
      pFontSize: pStyle?.fontSize || null,
      pLineHeight: pStyle?.lineHeight || null,
      h1FontFamily: h1Style?.fontFamily || null,
      h1FontSize: h1Style?.fontSize || null,
      h1FontWeight: h1Style?.fontWeight || null,
      h1LineHeight: h1Style?.lineHeight || null,
      h1LetterSpacing: h1Style?.letterSpacing || null,
      h1ColorHex: rgbToHex(h1Style?.color),
      h2FontSize: h2Style?.fontSize || null,
      h2FontWeight: h2Style?.fontWeight || null,
      h3FontSize: h3Style?.fontSize || null,
      h4FontSize: h4Style?.fontSize || null,
      navFontSize: navLinkStyle?.fontSize || null,
      navFontWeight: navLinkStyle?.fontWeight || null,
    },
    palette: {
      foregroundHexes: Array.from(colorCounts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([hex]) => hex),
      backgroundHexes: Array.from(bgHexCounts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([hex]) => hex),
    },
    layout: {
      containerMaxWidth: containerStyle?.maxWidth || null,
      containerWidth: containerEl ? Math.round(containerEl.getBoundingClientRect().width) : null,
      sectionCount: sections.length,
      sections,
      cardStyles,
    },
    headerFooter: {
      hasHeader: Boolean(headerEl),
      headerHeight: headerRect ? Math.round(headerRect.height) : null,
      headerBgHex: rgbToHex(headerStyle?.backgroundColor),
      headerNavLinks,
      logoWidth: headerLogoRect ? Math.round(headerLogoRect.width) : null,
      logoHeight: headerLogoRect ? Math.round(headerLogoRect.height) : null,
      hasFooter: Boolean(footerEl),
      footerHeight: footerRect ? Math.round(footerRect.height) : null,
      footerBgHex: rgbToHex(footerStyle?.backgroundColor),
      footerColumns: footerCols,
      hasCopyright: /©|copyright/i.test(footerText),
      hasSocialLinks: Boolean(footerEl && footerEl.querySelector('a[href*="twitter"], a[href*="x.com"], a[href*="linkedin"], a[href*="github"], a[href*="instagram"], a[href*="facebook"], a[href*="youtube"]')),
    },
    fontsLoadedStatus,
    buttons,
    forms,
    interactiveControls,
  };
})()`;

/**
 * Multi-viewport headless Chrome CDP inspection for Website Design Inspector.
 * Enforces SSRF validation on initial navigation, redirects, subresources, and iframes.
 * Captures viewport metrics, computed styles, screenshots, JS/console errors, and network failures.
 */
export async function inspectPageWithBrowser(rawUrl, viewports = [], signal, options = {}) {
  const env = options.env || process.env;
  if (!isBrowserRenderEnabled(env)) {
    return {
      available: false,
      simulated: true,
      viewports: [],
      consoleErrors: [],
      jsExceptions: [],
      failedRequests: [],
      reason: 'Headless Chrome browser inspection is disabled in this environment.',
    };
  }
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    return {
      available: false,
      simulated: true,
      viewports: [],
      consoleErrors: [],
      jsExceptions: [],
      failedRequests: [],
      reason: 'Headless Chrome binary not available on this host.',
    };
  }
  if (signal?.aborted) {
    return { available: true, simulated: true, aborted: true, viewports: [], reason: 'Request aborted.' };
  }

  const validateFn = options.validateUrlImpl || validateAndResolveUrl;
  const { parsed } = await validateFn(rawUrl);

  const maxConcurrent = resolveMaxConcurrentBrowsers(env);
  if (!tryAcquireBrowserSlot(maxConcurrent)) {
    return {
      available: false,
      simulated: true,
      concurrencyLimited: true,
      viewports: [],
      consoleErrors: [],
      jsExceptions: [],
      failedRequests: [],
      reason: `Headless browser concurrency limit reached (${maxConcurrent} active).`,
    };
  }

  const timeoutMs = Number(options.timeoutMs) || 25000;
  const screenshotSet = new Set(options.screenshotViewportIds || ['desktop', 'tablet', 'mobile']);
  let userDataDir = null;
  let chrome = null;
  let ws = null;
  let timedOut = false;

  const onAbort = () => {
    try { ws?.close(); } catch { /* ignore */ }
    try { chrome?.kill('SIGKILL'); } catch { /* ignore */ }
  };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  const cleanup = () => {
    if (signal) signal.removeEventListener('abort', onAbort);
    onAbort();
    if (userDataDir) {
      setTimeout(() => {
        try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }, 250);
    }
  };

  try {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-design-inspect-'));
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
        // wait
      }
      await new Promise((r) => setTimeout(r, 160));
    }

    const pageTarget = Array.isArray(targets) ? targets.find((t) => t.type === 'page') : null;
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error('Timed out starting headless Chrome inspector.');
    }

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Browser CDP socket timeout.')), 2500);
      ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
      ws.addEventListener('error', (e) => { clearTimeout(t); reject(new Error(e?.message || 'CDP socket error.')); }, { once: true });
    });

    let msgSeq = 1;
    const consoleErrors = [];
    const jsExceptions = [];
    const failedRequests = [];
    const reqUrlMap = new Map();
    const resourceCacheMap = new Map();

    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = msgSeq++;
        const remaining = Math.max(500, deadline - Date.now());
        const timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`Browser CDP call timed out (${method}).`));
        }, remaining);
        const onMsg = (ev) => {
          let msg;
          try { msg = JSON.parse(ev.data.toString()); } catch { return; }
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

    ws.addEventListener('message', async (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data.toString()); } catch { return; }

      if (msg.method === 'Fetch.requestPaused') {
        const requestId = msg.params?.requestId;
        const reqUrl = msg.params?.request?.url;
        if (!requestId) return;
        if (signal?.aborted) {
          try { ws.send(JSON.stringify({ id: msgSeq++, method: 'Fetch.failRequest', params: { requestId, errorReason: 'Aborted' } })); } catch { /* ignore */ }
          return;
        }
        const check = await evaluateBrowserRequestSafety(reqUrl, validateFn);
        try {
          if (check.allowed) {
            ws.send(JSON.stringify({ id: msgSeq++, method: 'Fetch.continueRequest', params: { requestId } }));
          } else {
            if (failedRequests.length < 15) {
              failedRequests.push({ url: String(reqUrl || '').slice(0, 180), status: 0, reason: check.reason || 'Blocked unsafe URL' });
            }
            ws.send(JSON.stringify({ id: msgSeq++, method: 'Fetch.failRequest', params: { requestId, errorReason: 'AccessDenied' } }));
          }
        } catch { /* ignore */ }
        return;
      }

      if (msg.method === 'Runtime.exceptionThrown') {
        const det = msg.params?.exceptionDetails;
        const topFrame = det?.stackTrace?.callFrames?.[0];
        if (jsExceptions.length < 15) {
          jsExceptions.push({
            message: String(det?.exception?.description || det?.text || 'Uncaught JavaScript error').slice(0, 240),
            lineNumber: det?.lineNumber ?? topFrame?.lineNumber ?? null,
            columnNumber: det?.columnNumber ?? topFrame?.columnNumber ?? null,
            url: det?.url || topFrame?.url || null,
            functionName: topFrame?.functionName || null,
          });
        }
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const text = (msg.params?.args || []).map((a) => a.value ?? a.description ?? '').join(' ').trim();
        if (text && consoleErrors.length < 15) {
          consoleErrors.push(text.slice(0, 240));
        }
      } else if (msg.method === 'Network.requestWillBeSent') {
        if (msg.params?.requestId && msg.params?.request?.url) {
          reqUrlMap.set(msg.params.requestId, msg.params.request.url);
        }
      } else if (msg.method === 'Network.responseReceived') {
        const st = Number(msg.params?.response?.status || 0);
        const u = msg.params?.response?.url || reqUrlMap.get(msg.params?.requestId) || '';
        const hdrs = msg.params?.response?.headers || {};
        const cc = String(hdrs['cache-control'] || hdrs['Cache-Control'] || '').trim();
        if (u && resourceCacheMap.size < 250) {
          const maxAgeMatch = cc.match(/max-age=(\d+)/i);
          const hasLongCache = Boolean(maxAgeMatch && Number(maxAgeMatch[1]) >= 86400) && !/no-store|no-cache/i.test(cc);
          resourceCacheMap.set(u, { cacheControlObserved: true, cacheControl: cc || null, hasLongCache });
        }
        if (st >= 400 && failedRequests.length < 15) {
          failedRequests.push({ url: String(u).slice(0, 180), status: st, resourceType: msg.params?.type || 'Other' });
        }
      } else if (msg.method === 'Network.loadingFailed') {
        const u = reqUrlMap.get(msg.params?.requestId) || '';
        const errText = String(msg.params?.errorText || 'Failed to load');
        const isAborted = /ERR_ABORTED/i.test(errText);
        if (u && failedRequests.length < 15) {
          failedRequests.push({
            url: String(u).slice(0, 180),
            status: 0,
            reason: errText,
            aborted: isAborted,
          });
        }
      }
    });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });

    const captureOnly = Boolean(options.captureOnly);
    const collectPerf = !captureOnly && options.collectPerformance !== false;
    const perfSettings = options.performanceSettings || { device: 'both', loadType: 'cold', testRuns: 1, networkProfile: 'normal' };

    if (collectPerf) {
      await send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          window.__gnaneshPerf = { lcp: null, lcpUrl: null, lcpTag: null, lcpLoading: null, lcpFetchPriority: null, clsEntries: [], clsSupported: false, fcp: null, inp: null };
          try {
            new PerformanceObserver((list) => {
              const entries = list.getEntries();
              const last = entries[entries.length - 1];
              if (last && typeof last.startTime === 'number') {
                window.__gnaneshPerf.lcp = last.startTime;
                const el = last.element;
                const u = last.url || (el && (el.currentSrc || el.src)) || '';
                if (u) {
                  window.__gnaneshPerf.lcpUrl = String(u).slice(0, 300);
                  window.__gnaneshPerf.lcpTag = el && el.tagName ? String(el.tagName).toLowerCase() : null;
                  window.__gnaneshPerf.lcpLoading = el && el.getAttribute ? (el.getAttribute('loading') || null) : null;
                  window.__gnaneshPerf.lcpFetchPriority = el && el.getAttribute ? (el.getAttribute('fetchpriority') || null) : null;
                }
              }
            }).observe({ type: 'largest-contentful-paint', buffered: true });
          } catch {}
          try {
            window.__gnaneshPerf.clsSupported = true;
            new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                if (!entry.hadRecentInput && typeof entry.value === 'number' && typeof entry.startTime === 'number') {
                  window.__gnaneshPerf.clsEntries.push({ value: entry.value, startTime: entry.startTime });
                }
              }
            }).observe({ type: 'layout-shift', buffered: true });
          } catch { window.__gnaneshPerf.clsSupported = false; }
          try {
            new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                if (entry.name === 'first-contentful-paint') window.__gnaneshPerf.fcp = entry.startTime;
              }
            }).observe({ type: 'paint', buffered: true });
          } catch {}
          try {
            new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                if (entry.interactionId && typeof entry.duration === 'number') {
                  window.__gnaneshPerf.inp = window.__gnaneshPerf.inp === null
                    ? entry.duration
                    : Math.max(window.__gnaneshPerf.inp, entry.duration);
                }
              }
            }).observe({ type: 'event', buffered: true, durationThreshold: 16 });
          } catch {}
        })();`,
      });
      if (perfSettings.loadType !== 'repeat') {
        try {
          await send('Network.setCacheDisabled', { cacheDisabled: true });
        } catch {
          // ignore if unsupported
        }
      }
      if (perfSettings.networkProfile === 'slow4g') {
        try {
          await send('Network.emulateNetworkConditions', {
            offline: false,
            latency: 150,
            downloadThroughput: 180000,
            uploadThroughput: 84375,
          });
        } catch {
          // ignore if unsupported
        }
      }
    }

    const firstVp = viewports[0] || { id: 'desktop', width: 1440, height: 900, mobile: false };
    await send('Emulation.setDeviceMetricsOverride', {
      width: firstVp.width,
      height: firstVp.height,
      deviceScaleFactor: firstVp.mobile ? 2 : 1,
      mobile: Boolean(firstVp.mobile),
    });

    await send('Page.navigate', { url: parsed.href });

    const waitReadyAndSettle = async (maxWaitMs = 5000) => {
      const loadWaitDeadline = Math.min(deadline - 1200, Date.now() + maxWaitMs);
      while (Date.now() < loadWaitDeadline && !signal?.aborted) {
        try {
          const readyCheck = await send('Runtime.evaluate', {
            expression: `(() => {
              const nav = performance.getEntriesByType('navigation')[0];
              return document.readyState === 'complete' && (!nav || nav.loadEventEnd > 0);
            })()`,
            returnByValue: true,
          });
          if (readyCheck?.result?.value === true) break;
        } catch {
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      if (!signal?.aborted && Date.now() < deadline - 700) {
        try {
          await send('Runtime.evaluate', {
            expression: `(async () => {
              try {
                document.querySelectorAll('img[loading="lazy"]').forEach((img) => { img.loading = 'eager'; });
                if (document.fonts && document.fonts.ready) {
                  await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 900))]);
                }
                const imgs = Array.from(document.images || []).slice(0, 12);
                await Promise.race([
                  Promise.all(imgs.map((img) => img.complete ? null : new Promise((res) => { img.addEventListener('load', res, { once: true }); img.addEventListener('error', res, { once: true }); }))),
                  new Promise((r) => setTimeout(r, 800)),
                ]);
              } catch {}
              return true;
            })()`,
            awaitPromise: true,
            returnByValue: true,
          });
        } catch {
          // non-fatal settle helper
        }
      }
    };

    const collectCurrentPerfSnapshot = async (meta = {}) => {
      try {
        const res = await send('Runtime.evaluate', {
          expression: `(() => {
            const nav = performance.getEntriesByType('navigation')[0];
            const paints = performance.getEntriesByType('paint') || [];
            const fcpEntry = paints.find((p) => p.name === 'first-contentful-paint');
            const gp = window.__gnaneshPerf || {};
            const resources = (performance.getEntriesByType('resource') || []).slice(0, 180).map((r) => ({
              name: r.name,
              initiatorType: r.initiatorType,
              transferSize: r.transferSize || 0,
              encodedBodySize: r.encodedBodySize || 0,
              duration: Math.round(r.duration || 0),
              renderBlockingStatus: r.renderBlockingStatus || null,
            }));
            const imgs = Array.from(document.querySelectorAll('img'));
            const missingDimensionImages = [];
            const belowFoldUnlazyImages = [];
            const vh = window.innerHeight || 900;
            for (const img of imgs) {
              const w = img.getAttribute('width');
              const h = img.getAttribute('height');
              const src = img.currentSrc || img.getAttribute('src') || '';
              const rect = img.getBoundingClientRect ? img.getBoundingClientRect() : { width: 0, height: 0, top: 0 };
              if (!w || !h) {
                if (src && missingDimensionImages.length < 25) {
                  missingDimensionImages.push({
                    src: src.slice(0, 240),
                    naturalWidth: Number(img.naturalWidth || 0),
                    naturalHeight: Number(img.naturalHeight || 0),
                    renderedWidth: Math.round(rect.width || 0),
                    renderedHeight: Math.round(rect.height || 0),
                  });
                }
              }
              if (
                src &&
                rect.top > vh * 1.1 &&
                rect.width > 20 &&
                rect.height > 20 &&
                img.getAttribute('loading') !== 'lazy' &&
                src !== gp.lcpUrl &&
                belowFoldUnlazyImages.length < 15
              ) {
                belowFoldUnlazyImages.push({
                  src: src.slice(0, 240),
                  renderedWidth: Math.round(rect.width || 0),
                  renderedHeight: Math.round(rect.height || 0),
                });
              }
            }
            const preloadLinks = Array.from(document.querySelectorAll('link[rel="preload"][as="image"]'))
              .map((l) => l.href || l.getAttribute('href') || '');
            const lcpImage = gp.lcpUrl
              ? {
                  url: gp.lcpUrl,
                  tag: gp.lcpTag || 'img',
                  loading: gp.lcpLoading || null,
                  fetchPriority: gp.lcpFetchPriority || null,
                  isPreloaded: preloadLinks.some((href) => href && (href === gp.lcpUrl || gp.lcpUrl.includes(href))),
                }
              : null;
            const htmlLower = document.documentElement ? document.documentElement.innerHTML.slice(0, 60000).toLowerCase() : '';
            const genMeta = (document.querySelector('meta[name="generator"]')?.getAttribute('content') || '').toLowerCase();
            const detectedStack = [];
            if (genMeta.includes('wordpress') || htmlLower.includes('/wp-content/')) detectedStack.push('wordpress');
            if (htmlLower.includes('elementor') || document.querySelector('.elementor')) detectedStack.push('elementor');
            if (htmlLower.includes('/wp-content/themes/astra/')) detectedStack.push('astra');
            if (htmlLower.includes('/wp-content/plugins/woocommerce/') || document.querySelector('.woocommerce')) detectedStack.push('woocommerce');
            if (htmlLower.includes('cdn.shopify.com') || typeof window.Shopify !== 'undefined') detectedStack.push('shopify');
            if (document.getElementById('__NEXT_DATA__') || htmlLower.includes('/_next/static/')) detectedStack.push('nextjs');
            if (document.querySelector('[data-reactroot]') || document.getElementById('__NEXT_DATA__')) detectedStack.push('react');
            const hasForm = Boolean(document.querySelector('form'));
            const ttfbMs = nav && nav.responseStart > 0 ? Math.round(nav.responseStart - (nav.requestStart || 0)) : null;
            const domContentLoadedMs = nav && nav.domContentLoadedEventEnd > 0 ? Math.round(nav.domContentLoadedEventEnd) : null;
            const windowLoadMs = nav && nav.loadEventEnd > 0 ? Math.round(nav.loadEventEnd) : null;
            const navDurationMs = nav && nav.duration > 0 ? Math.round(nav.duration) : null;
            const loadTimeMs = windowLoadMs ?? navDurationMs;
            const loadTimeMetricSource = windowLoadMs !== null ? 'window_load_event' : (navDurationMs !== null ? 'navigation_duration_fallback' : 'not_measured');
            const fcpMs = typeof gp.fcp === 'number' ? Math.round(gp.fcp) : (fcpEntry ? Math.round(fcpEntry.startTime) : null);
            const lcpMs = typeof gp.lcp === 'number' ? Math.round(gp.lcp) : null;
            let cls = null;
            let clsSessionWindows = 0;
            const clsEntries = Array.isArray(gp.clsEntries) ? gp.clsEntries : [];
            if (gp.clsSupported) {
              let maxSessionValue = 0;
              let sessionValue = 0;
              let firstSessionTime = 0;
              let prevSessionTime = 0;
              for (const entry of clsEntries) {
                if (
                  sessionValue > 0 &&
                  entry.startTime - prevSessionTime < 1000 &&
                  entry.startTime - firstSessionTime < 5000
                ) {
                  sessionValue += entry.value;
                } else {
                  sessionValue = entry.value;
                  firstSessionTime = entry.startTime;
                  clsSessionWindows += 1;
                }
                prevSessionTime = entry.startTime;
                if (sessionValue > maxSessionValue) maxSessionValue = sessionValue;
              }
              cls = Math.round(maxSessionValue * 1000) / 1000;
            }
            const inpMs = typeof gp.inp === 'number' ? Math.round(gp.inp) : null;
            return {
              navigationStart: 0,
              ttfbMs: ttfbMs !== null && ttfbMs >= 0 ? ttfbMs : null,
              domContentLoadedMs: domContentLoadedMs !== null && domContentLoadedMs >= 0 ? domContentLoadedMs : null,
              windowLoadMs,
              loadTimeMs: loadTimeMs !== null && loadTimeMs > 0 ? loadTimeMs : null,
              loadTimeMetricSource,
              fcpMs,
              lcpMs,
              cls,
              clsMethod: gp.clsSupported ? 'session_window_max_5s_1s_gap' : 'not_supported',
              clsEntriesCount: clsEntries.length,
              clsSessionWindows,
              inpMs,
              resources,
              domAssets: {
                imagesMissingDimensions: missingDimensionImages.length,
                missingDimensionImages,
                belowFoldUnlazyImages,
                lcpImage,
                hasForm,
                detectedStack,
              },
            };
          })()`,
          returnByValue: true,
        });
        const snap = res?.result?.value || null;
        if (snap) {
          snap.measurementMeta = {
            cacheState: meta.cacheState || (perfSettings.loadType === 'repeat' ? 'repeat_cached' : 'cold_uncached'),
            networkProfile: perfSettings.networkProfile || 'normal',
            viewport: meta.viewport || '1440x900',
            emulated: true,
          };
          if (snap.resources) {
            snap.resources = snap.resources.map((r) => ({
              ...r,
              ...(resourceCacheMap.get(r.name) || {}),
            }));
          }
        }
        return snap;
      } catch {
        return null;
      }
    };

    await waitReadyAndSettle(7500);

    let desktopPerf = null;
    if (collectPerf && perfSettings.device !== 'mobile') {
      desktopPerf = await collectCurrentPerfSnapshot({
        cacheState: perfSettings.loadType === 'repeat' ? 'repeat_cached' : 'cold_uncached',
        viewport: '1440x900',
      });
    }

    let resolvedFinalUrl = parsed.href;
    try {
      const locRes = await send('Runtime.evaluate', { expression: 'window.location.href', returnByValue: true });
      if (locRes?.result?.value && /^https?:\/\//i.test(locRes.result.value)) {
        resolvedFinalUrl = locRes.result.value;
      }
    } catch {
      // keep parsed.href
    }

    const viewportResults = [];
    for (const vp of viewports) {
      if (signal?.aborted || Date.now() >= deadline) break;
      await send('Emulation.setDeviceMetricsOverride', {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: vp.mobile ? 2 : 1,
        mobile: Boolean(vp.mobile),
      });
      await new Promise((r) => setTimeout(r, 260));
      let evalRes = null;
      if (!captureOnly) {
        evalRes = await send('Runtime.evaluate', {
          expression: DESIGN_INSPECT_EVAL_SCRIPT,
          returnByValue: true,
        });
      }
      let screenshotDataUrl = null;
      if (screenshotSet.has(vp.id)) {
        try {
          const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 62 });
          if (shot?.data) screenshotDataUrl = `data:image/jpeg;base64,${shot.data}`;
        } catch {
          // screenshot optional
        }
      }
      viewportResults.push({
        viewport: vp,
        metrics: evalRes?.result?.value || null,
        screenshotDataUrl,
        simulated: true,
      });
    }

    // Collect Mobile and Repeat Load performance in the same browser session if requested & within deadline
    let mobilePerf = null;
    let repeatPerf = null;
    if (collectPerf && !signal?.aborted && Date.now() < deadline - 2500) {
      if (perfSettings.device === 'mobile' || perfSettings.device === 'both') {
        try {
          if (perfSettings.loadType !== 'repeat') {
            await send('Network.setCacheDisabled', { cacheDisabled: true }).catch(() => {});
            await send('Network.clearBrowserCache').catch(() => {});
          }
          await send('Emulation.setDeviceMetricsOverride', {
            width: 390,
            height: 844,
            deviceScaleFactor: 2,
            mobile: true,
          });
          await send('Page.reload', { ignoreCache: perfSettings.loadType !== 'repeat' });
          await waitReadyAndSettle(5500);
          mobilePerf = await collectCurrentPerfSnapshot({
            cacheState: perfSettings.loadType === 'repeat' ? 'repeat_cached' : 'cold_uncached',
            viewport: '390x844',
          });
        } catch {
          // mobile perf optional if deadline hit
        }
      }
      if ((perfSettings.loadType === 'repeat' || perfSettings.loadType === 'both') && Date.now() < deadline - 2000) {
        try {
          await send('Network.setCacheDisabled', { cacheDisabled: false }).catch(() => {});
          await send('Page.reload', { ignoreCache: false });
          await waitReadyAndSettle(2200);
          repeatPerf = await collectCurrentPerfSnapshot({
            cacheState: 'repeat_cached',
            viewport: perfSettings.device === 'mobile' ? '390x844' : '1440x900',
          });
        } catch {
          // repeat load optional
        }
      }
    }

    return {
      available: true,
      simulated: true,
      finalUrl: resolvedFinalUrl,
      viewports: viewportResults,
      consoleErrors,
      jsExceptions,
      failedRequests,
      performance: collectPerf
        ? {
            desktop: desktopPerf,
            mobile: mobilePerf,
            repeatLoad: repeatPerf,
            settings: perfSettings,
          }
        : null,
    };
  } catch (err) {
    return {
      available: true,
      simulated: true,
      timedOut,
      viewports: [],
      consoleErrors: [],
      jsExceptions: [],
      failedRequests: [],
      reason: err?.message || 'Browser inspection failed.',
    };
  } finally {
    cleanup();
    releaseBrowserSlot();
  }
}
