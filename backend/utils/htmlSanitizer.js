import * as cheerio from 'cheerio';

const ALLOWED_TAGS = new Set([
  'p', 'br', 'hr',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'strong', 'b', 'em', 'i', 'u', 's', 'sub', 'sup',
  'blockquote', 'ul', 'ol', 'li',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'a', 'span', 'div', 'pre', 'code', 'img',
]);

const STRIP_WITH_CONTENT_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'applet',
  'svg', 'math', 'form', 'input', 'button', 'textarea', 'select',
  'meta', 'link', 'base', 'noscript', 'template', 'head', 'title',
]);

const SAFE_HREF_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const SAFE_DATA_IMAGE_RE = /^data:image\/(png|jpeg|jpg|gif|webp);base64,[a-zA-Z0-9+/=\s]+$/i;

function sanitizeHref(raw) {
  const val = String(raw || '').trim();
  if (!val) return null;
  if (val.startsWith('#')) return val.slice(0, 200);
  try {
    const parsed = new URL(val);
    if (!SAFE_HREF_PROTOCOLS.has(parsed.protocol)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function sanitizeImageSrc(raw) {
  const val = String(raw || '').trim();
  if (!val) return null;
  if (SAFE_DATA_IMAGE_RE.test(val)) return val;
  try {
    const parsed = new URL(val);
    if (parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function sanitizePositiveInt(raw, max = 50) {
  const n = Number.parseInt(String(raw || ''), 10);
  if (!Number.isFinite(n) || n < 1) return null;
  return String(Math.min(max, n));
}

/**
 * Strict DOM-based allowlist HTML sanitizer for DOCX previews (uses installed cheerio/htmlparser2).
 * Removes dangerous elements with their subtrees, unwraps unknown tags, strips all event handlers,
 * inline styles, and unsafe URI schemes (javascript:, vbscript:, data:text/html, data:image/svg+xml).
 */
export function sanitizeDocxPreviewHtml(rawHtml = '') {
  const input = String(rawHtml || '');
  if (!input.trim()) return '';

  const $ = cheerio.load(input, { decodeEntities: true }, false);

  // Remove HTML comments
  $.root()
    .contents()
    .each(function walkComments() {
      if (this.type === 'comment') {
        $(this).remove();
      } else if (this.children?.length) {
        $(this).contents().each(walkComments);
      }
    });

  // Remove dangerous elements completely (including descendants)
  for (const tag of STRIP_WITH_CONTENT_TAGS) {
    $(tag).remove();
  }

  // Process remaining elements bottom-up so unwrapping preserves safe inner markup
  const allEls = $('*').toArray().reverse();
  for (const el of allEls) {
    const tag = String(el.tagName || el.name || '').toLowerCase();
    const $el = $(el);

    if (!ALLOWED_TAGS.has(tag)) {
      $el.replaceWith($el.contents());
      continue;
    }

    const attrs = el.attribs || {};
    const safeAttrs = {};

    if (tag === 'a') {
      const safeHref = sanitizeHref(attrs.href);
      if (safeHref) {
        safeAttrs.href = safeHref;
        safeAttrs.rel = 'noopener noreferrer';
        safeAttrs.target = '_blank';
      }
    } else if (tag === 'img') {
      const safeSrc = sanitizeImageSrc(attrs.src);
      if (!safeSrc) {
        $el.remove();
        continue;
      }
      safeAttrs.src = safeSrc;
      if (attrs.alt !== undefined) safeAttrs.alt = String(attrs.alt).slice(0, 300);
      const w = sanitizePositiveInt(attrs.width, 2000);
      const h = sanitizePositiveInt(attrs.height, 2000);
      if (w) safeAttrs.width = w;
      if (h) safeAttrs.height = h;
    } else if (tag === 'td' || tag === 'th') {
      const colspan = sanitizePositiveInt(attrs.colspan, 50);
      const rowspan = sanitizePositiveInt(attrs.rowspan, 50);
      if (colspan) safeAttrs.colspan = colspan;
      if (rowspan) safeAttrs.rowspan = rowspan;
    }

    // Clear every existing attribute first, then apply strictly allowlisted ones
    for (const key of Object.keys(attrs)) {
      $el.removeAttr(key);
    }
    for (const [k, v] of Object.entries(safeAttrs)) {
      $el.attr(k, v);
    }
  }

  return $.html() || '';
}
