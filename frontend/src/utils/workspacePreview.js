import { detectLanguageFromFilename } from './languageUtils.js';

export const PREVIEW_VIEWPORTS = [
  { id: 'desktop', label: 'Desktop', width: '100%' },
  { id: 'tablet', label: 'Tablet', width: '768px' },
  { id: 'mobile', label: 'Mobile', width: '375px' },
];

export function sanitizePreviewFileName(raw = '') {
  const pre = String(raw || '')
    .trim()
    .replace(/^[`'"]+|[`'"]+$/g, '')
    .replace(/\\/g, '/');
  if (!pre || pre.startsWith('/') || pre.includes('..') || pre.includes('\0')) {
    return null;
  }
  const cleaned = pre.replace(/^(\.\/|src\/)/i, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('..')) {
    return null;
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,79}$/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function normalizeAssetPath(rawHref = '') {
  const trimmed = String(rawHref || '').trim();
  if (!trimmed || /^(https?:|data:|blob:|mailto:|tel:|javascript:|#)/i.test(trimmed)) {
    return null;
  }
  return trimmed.split(/[?#]/)[0].replace(/^(\.\/|\/|src\/)+/i, '').toLowerCase();
}

function escapeHtmlAttr(val = '') {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeInlineClosingTag(content, tagName) {
  const re = new RegExp(`</(${tagName})`, 'gi');
  return String(content || '').replace(re, '<\\/$1');
}

function buildRuntimeBridgeScript() {
  return `<script>
(function() {
  function report(type, payload) {
    try {
      window.parent.postMessage(Object.assign({ source: 'gnanesh-preview', type: type }, payload || {}), '*');
    } catch (e) {}
  }
  window.addEventListener('error', function(e) {
    report('error', { message: e.message || 'Runtime script error', line: e.lineno || null });
  });
  window.addEventListener('unhandledrejection', function(e) {
    var msg = e && e.reason ? (e.reason.message || String(e.reason)) : 'Unhandled promise rejection';
    report('error', { message: msg, line: null });
  });
  document.addEventListener('click', function(e) {
    var link = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!link) return;
    var href = link.getAttribute('href') || '';
    if (!href || href.charAt(0) === '#' || /^(https?:|mailto:|tel:|javascript:)/i.test(href)) return;
    if (/\\.html?([?#]|$)/i.test(href)) {
      e.preventDefault();
      report('navigate', { target: href.split(/[?#]/)[0] });
    }
  });
})();
</script>`;
}

/**
 * Assemble an isolated srcDoc HTML document from workspace files, inlining local CSS and JS references
 * so multi-file websites render interactively inside a `sandbox="allow-scripts"` iframe (no allow-same-origin).
 */
export function buildPreviewDocument(files = [], entryHtmlName = '') {
  const list = Array.isArray(files) ? files : [];
  const fileByLowerName = new Map();
  for (const f of list) {
    const norm = normalizeAssetPath(f?.name);
    if (norm) fileByLowerName.set(norm, f);
  }

  const htmlFiles = list.filter((f) => /\.html?$/i.test(String(f?.name || '')));
  if (htmlFiles.length === 0) {
    return {
      ok: false,
      error: 'No HTML file found in workspace. Create an index.html or click "Build Website" to generate one.',
      htmlFiles: [],
      entryName: null,
      srcDoc: '',
    };
  }

  const requestedNorm = normalizeAssetPath(entryHtmlName);
  const entry =
    (requestedNorm && htmlFiles.find((f) => normalizeAssetPath(f.name) === requestedNorm)) ||
    htmlFiles.find((f) => normalizeAssetPath(f.name) === 'index.html') ||
    htmlFiles[0];

  let html = String(entry.content || '');
  const inlinedFiles = new Set();

  // Strip <base> tags so relative references stay inside the workspace resolver.
  html = html.replace(/<base\b[^>]*>/gi, '');

  // Inline local <link rel="stylesheet" href="..."> tags
  html = html.replace(/<link\b[^>]*>/gi, (tag) => {
    if (!/\brel\s*=\s*["']?stylesheet["']?/i.test(tag)) return tag;
    const hrefMatch = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i) || tag.match(/\bhref\s*=\s*([^\s>]+)/i);
    const norm = normalizeAssetPath(hrefMatch?.[1] || '');
    if (!norm || !fileByLowerName.has(norm)) return tag;
    inlinedFiles.add(norm);
    const css = escapeInlineClosingTag(fileByLowerName.get(norm).content, 'style');
    return `<style data-inline-file="${escapeHtmlAttr(norm)}">\n${css}\n</style>`;
  });

  // Inline local <script src="..."></script> tags
  html = html.replace(/<script\b([^>]*)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>\s*<\/script>/gi, (full, pre, src, post) => {
    const norm = normalizeAssetPath(src);
    if (!norm || !fileByLowerName.has(norm)) return full;
    inlinedFiles.add(norm);
    const attrs = `${pre || ''} ${post || ''}`;
    const typeMatch = attrs.match(/\btype\s*=\s*["']([^"']+)["']/i);
    const typeAttr = typeMatch ? ` type="${escapeHtmlAttr(typeMatch[1])}"` : '';
    const js = escapeInlineClosingTag(fileByLowerName.get(norm).content, 'script');
    return `<script${typeAttr} data-inline-file="${escapeHtmlAttr(norm)}">\n${js}\n</script>`;
  });

  const bridge = buildRuntimeBridgeScript();
  const previewCsp =
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\' \'unsafe-eval\'; style-src \'unsafe-inline\' https://fonts.googleapis.com; font-src https://fonts.gstatic.com data:; img-src data: blob: https:; media-src data: blob:; connect-src \'none\'; form-action \'none\'; base-uri \'none\'; object-src \'none\';">';
  const injectedHead = `${previewCsp}\n${bridge}`;
  if (/<head\b[^>]*>/i.test(html)) {
    html = html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${injectedHead}`);
  } else if (/<html\b[^>]*>/i.test(html)) {
    html = html.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head>${injectedHead}</head>`);
  } else {
    html = `<!DOCTYPE html><html><head><meta charset="utf-8">${injectedHead}</head><body>${html}</body></html>`;
  }

  return {
    ok: true,
    error: '',
    htmlFiles: htmlFiles.map((f) => f.name),
    entryName: entry.name,
    inlinedCount: inlinedFiles.size,
    srcDoc: html,
  };
}

/**
 * Wrap preview srcDoc in an outer shell that keeps execution strictly inside
 * a sandboxed iframe (no allow-same-origin) even when opened in a separate browser tab.
 */
export function buildIsolatedTabHtml(srcDoc = '', title = 'Workspace Preview') {
  const escapedSrcDoc = escapeHtmlAttr(srcDoc || '');
  const safeRawTitle = String(title || 'Workspace Preview').slice(0, 120);
  const escapedTitle = escapeHtmlAttr(safeRawTitle);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapedTitle}</title>
<style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;display:block;}</style>
</head>
<body>
<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" title="${escapedTitle}" srcdoc="${escapedSrcDoc}"></iframe>
</body>
</html>`;
}

/**
 * Merge AI-generated files into existing workspace files without overwriting unrelated files.
 */
export function mergeGeneratedFiles(existingFiles = [], generatedFiles = []) {
  const next = (Array.isArray(existingFiles) ? existingFiles : []).map((f) => ({ ...f }));
  const created = [];
  const updated = [];

  for (const gen of Array.isArray(generatedFiles) ? generatedFiles : []) {
    const safeName = sanitizePreviewFileName(gen?.name);
    if (!safeName) continue;
    const content = String(gen?.content ?? '');
    const language = gen?.language || detectLanguageFromFilename(safeName);
    const idx = next.findIndex((f) => String(f.name || '').toLowerCase() === safeName.toLowerCase());
    if (idx >= 0) {
      next[idx] = { ...next[idx], name: safeName, language, content };
      updated.push(safeName);
    } else {
      next.push({
        id: `gen-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: safeName,
        language,
        content,
      });
      created.push(safeName);
    }
  }

  return { files: next, created, updated };
}

/**
 * Build an isolated sandboxed JS runner srcDoc that executes user code inside an inline
 * `<script>` tag wrapped in try/catch — avoiding `new Function()` / `eval()` so strict
 * CSP without `'unsafe-eval'` works in production.
 */
export function buildJsRunnerSrcDoc(code = '', runId = '') {
  const safeUserCode = escapeInlineClosingTag(String(code || ''), 'script');
  const safeRunId = JSON.stringify(String(runId || ''));
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none';"></head><body><script>
      (function () {
        var logs = [];
        var fmt = function (v) {
          if (typeof v === 'object' && v !== null) {
            try { return JSON.stringify(v); } catch (_) { return String(v); }
          }
          return String(v);
        };
        var console = {
          log: function () { logs.push('> ' + Array.prototype.map.call(arguments, fmt).join(' ')); },
          warn: function () { logs.push('> [warn] ' + Array.prototype.map.call(arguments, fmt).join(' ')); },
          error: function () { logs.push('> [error] ' + Array.prototype.map.call(arguments, fmt).join(' ')); },
        };
        window.addEventListener('error', function (ev) {
          parent.postMessage({ type: 'gnanesh-ws-run', runId: ${safeRunId}, ok: false, error: ev && ev.message ? ev.message : 'Runtime error', logs: logs }, '*');
        });
        try {
          (function (console) {
            ${safeUserCode}
          })(console);
          parent.postMessage({ type: 'gnanesh-ws-run', runId: ${safeRunId}, ok: true, logs: logs }, '*');
        } catch (err) {
          parent.postMessage({ type: 'gnanesh-ws-run', runId: ${safeRunId}, ok: false, error: err && err.message ? err.message : String(err), logs: logs }, '*');
        }
      })();
    <\/script></body></html>`;
}
