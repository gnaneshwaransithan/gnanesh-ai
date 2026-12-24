import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getDesignProfile } from './documentDesignEngine.js';

const execFileAsync = promisify(execFile);

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);

export function findChromeExecutable() {
  for (const p of CHROME_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Determine which distinct layout system to use for a document category.
 */
export function resolveLayoutSystem(categoryId = 'educational_guide') {
  switch (categoryId) {
    case 'biography':
    case 'company_profile':
      return 'editorial-biography';
    case 'learning_roadmap':
    case 'mind_map':
      return 'roadmap-visual';
    case 'business_report':
    case 'project_proposal':
    case 'project_plan':
    case 'marketing_document':
      return 'corporate-executive';
    case 'technical_documentation':
    case 'software_architecture':
      return 'technical-handbook';
    case 'educational_guide':
    case 'step_by_step_guide':
    case 'research_document':
    default:
      return 'textbook-science';
  }
}

/**
 * Optional, offline-safe Wikimedia Commons portrait lookup for biographies.
 * Strictly allowlists en.wikipedia.org and upload.wikimedia.org; never fails generation if offline.
 */
function isAllowedWikiHost(hostname = '') {
  const host = String(hostname || '').toLowerCase().replace(/\.+$/, '');
  return (
    host === 'en.wikipedia.org' ||
    host === 'wikimedia.org' ||
    host.endsWith('.wikimedia.org')
  );
}

export async function fetchAllowedWikiResource(rawUrl, signal, headers, fetchImpl = fetch) {
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= 2; hop += 1) {
    const parsed = new URL(currentUrl);
    if (parsed.protocol !== 'https:' || !isAllowedWikiHost(parsed.hostname)) {
      return null;
    }
    const res = await fetchImpl(parsed.href, {
      signal,
      headers,
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      if (!location || hop === 2) return null;
      currentUrl = new URL(location, parsed.href).href;
      continue;
    }
    return res;
  }
  return null;
}

export async function fetchWikimediaPortrait(topic = '', title = '') {
  const queryText = String(title || topic || '').trim();
  if (!queryText) return null;

  // Extract likely person/subject name cleanly
  const cleaned = queryText
    .replace(/^(create|write|generate|make)\s+(a|an|the)?\s*/i, '')
    .replace(/\b(biography|life story|profile|document|report|about|of|on)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned || cleaned.length < 3) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);

  try {
    const wikiHeaders = { 'User-Agent': 'GnaneshAI-DocumentStudio/1.0 (local-personal-assistant)' };
    const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
      cleaned
    )}&srlimit=1&format=json`;
    const searchRes = await fetchAllowedWikiResource(searchUrl, controller.signal, wikiHeaders);
    if (!searchRes || !searchRes.ok) return null;
    const searchData = await searchRes.json();
    const pageTitle = searchData?.query?.search?.[0]?.title;
    if (!pageTitle) return null;

    const summaryUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(
      pageTitle.replace(/ /g, '_')
    )}`;
    const sumRes = await fetchAllowedWikiResource(summaryUrl, controller.signal, wikiHeaders);
    if (!sumRes || !sumRes.ok) return null;
    const summary = await sumRes.json();
    const thumbUrl = summary?.thumbnail?.source;
    if (!thumbUrl) return null;

    const parsedThumb = new URL(thumbUrl);
    const thumbHost = parsedThumb.hostname.toLowerCase();
    if (parsedThumb.protocol !== 'https:' || (thumbHost !== 'wikimedia.org' && !thumbHost.endsWith('.wikimedia.org'))) {
      return null;
    }

    const imgRes = await fetchAllowedWikiResource(thumbUrl, controller.signal, wikiHeaders);
    if (!imgRes || !imgRes.ok) return null;
    const contentType = imgRes.headers.get('content-type') || 'image/jpeg';
    if (!contentType.startsWith('image/')) return null;
    const contentLen = Number(imgRes.headers.get('content-length') || 0);
    if (contentLen > 5 * 1024 * 1024) return null;

    const buf = Buffer.from(await imgRes.arrayBuffer());
    if (buf.length > 5 * 1024 * 1024) return null;
    return {
      dataUri: `data:${contentType};base64,${buf.toString('base64')}`,
      attribution: `Portrait: ${summary.title} via Wikimedia Commons / Wikipedia`,
      sourceUrl: summary?.content_urls?.desktop?.page || '',
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function sanitizeCssColor(val, fallback) {
  const s = String(val || '').trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(s) ? s : fallback;
}

function sanitizeFontFamily(val, fallback) {
  const s = String(val || '').trim();
  if (!s || s.length > 160) return fallback;
  return /^[a-zA-Z0-9\s,'"-]+$/.test(s) ? s : fallback;
}

function sanitizeCssNumber(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sanitizeSvgForRender(rawSvg) {
  let svg = String(rawSvg || '');
  // Reject non-SVG payloads
  if (!/^\s*<svg[\s>]/i.test(svg)) return '';
  // Strip dangerous container tags completely
  svg = svg.replace(/<\s*(script|foreignObject|iframe|object|embed|link|meta|style|base)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '');
  svg = svg.replace(/<\s*(script|foreignObject|iframe|object|embed|link|meta|style|base)\b[^>]*\/?\s*>/gi, '');
  // Strip inline event handlers (on*)
  svg = svg.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  // Strip dangerous URI schemes and external network / file references in href/src/xlink:href
  svg = svg.replace(/\s+(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi, (m, g1, g2, g3) => {
    const val = String(g1 ?? g2 ?? g3 ?? '').trim();
    if (val.startsWith('#')) return m; // safe local SVG fragment reference only
    return '';
  });
  // Strip url(...) references except local fragment refs url(#id)
  svg = svg.replace(/url\(\s*['"]?(?!#)[^)]*['"]?\s*\)/gi, 'none');
  return svg;
}

function buildLayoutCss(layoutSystem, rawPalette, rawTypography) {
  const palette = {
    primary: sanitizeCssColor(rawPalette?.primary, '#1E3A8A'),
    secondary: sanitizeCssColor(rawPalette?.secondary, '#3B82F6'),
    accent: sanitizeCssColor(rawPalette?.accent, '#0EA5E9'),
    surface: sanitizeCssColor(rawPalette?.surface, '#F8FAFC'),
    border: sanitizeCssColor(rawPalette?.border, '#CBD5E1'),
    text: sanitizeCssColor(rawPalette?.text, '#0F172A'),
    muted: sanitizeCssColor(rawPalette?.muted, '#475569'),
    calloutBg: sanitizeCssColor(rawPalette?.calloutBg, '#EFF6FF'),
  };
  const typography = {
    headingFont: sanitizeFontFamily(rawTypography?.headingFont, "'Inter', sans-serif"),
    bodyFont: sanitizeFontFamily(rawTypography?.bodyFont, "'Inter', sans-serif"),
    monoFont: sanitizeFontFamily(rawTypography?.monoFont, "'JetBrains Mono', ui-monospace, monospace"),
    h1Size: sanitizeCssNumber(rawTypography?.h1Size, 16, 12, 28),
    bodySize: sanitizeCssNumber(rawTypography?.bodySize, 10.5, 8, 16),
    lineHeight: sanitizeCssNumber(rawTypography?.lineHeight, 1.5, 1.1, 2.2),
  };
  const common = `
    * { box-sizing: border-box; }
    @page {
      size: A4;
      margin: 22mm 16mm 22mm 16mm;
    }
    @page :first {
      margin: 0;
    }
    body {
      margin: 0;
      padding: 0;
      font-family: ${typography.bodyFont};
      font-size: ${typography.bodySize}pt;
      line-height: ${typography.lineHeight};
      color: ${palette.text};
      background: #FFFFFF;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
      overflow-wrap: break-word;
    }
    .cover-page {
      width: 210mm;
      height: 297mm;
      max-height: 297mm;
      page-break-after: always;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      position: relative;
      overflow: hidden;
    }
    .toc-page {
      page-break-after: always;
      padding-top: 6px;
    }
    .toc-inline {
      background: ${palette.surface};
      border: 1px solid ${palette.border};
      border-radius: 10px;
      padding: 14px 18px;
      margin-bottom: 20px;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .toc-title {
      font-family: ${typography.headingFont};
      font-size: 18pt;
      color: ${palette.primary};
      border-bottom: 2px solid ${palette.primary};
      padding-bottom: 8px;
      margin-bottom: 16px;
    }
    .toc-list {
      list-style: none;
      padding: 0;
      margin: 0;
    }
    .toc-item {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      padding: 8px 10px;
      border-bottom: 1px dashed ${palette.border};
      font-size: 10.5pt;
    }
    .toc-badge {
      font-size: 8pt;
      padding: 2px 7px;
      border-radius: 999px;
      background: ${palette.surface};
      color: ${palette.secondary};
      border: 1px solid ${palette.border};
    }
    .section-block {
      margin-bottom: 22px;
    }
    .section-heading {
      font-family: ${typography.headingFont};
      font-size: ${typography.h1Size}pt;
      color: ${palette.primary};
      margin: 0 0 10px 0;
      break-after: avoid;
      page-break-after: avoid;
    }
    .section-summary {
      font-size: 10pt;
      color: ${palette.muted};
      font-style: italic;
      margin: 0 0 10px 0;
      break-after: avoid;
    }
    p {
      margin: 0 0 9px 0;
      text-align: left;
    }
    ul.bullet-list {
      margin: 6px 0 12px 0;
      padding-left: 20px;
    }
    ul.bullet-list li {
      margin-bottom: 5px;
    }
    .callout-box {
      background: ${palette.calloutBg};
      border-left: 4px solid ${palette.accent};
      border-radius: 6px;
      padding: 11px 14px;
      margin: 12px 0;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .callout-title {
      font-weight: 700;
      font-size: 10pt;
      color: ${palette.primary};
      margin-bottom: 4px;
    }
    .code-block {
      background: #0F172A;
      color: #E2E8F0;
      border-radius: 8px;
      padding: 12px 14px;
      margin: 12px 0;
      font-family: ${typography.monoFont};
      font-size: 8.8pt;
      line-height: 1.45;
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .code-caption {
      font-family: ${typography.bodyFont};
      font-size: 8.5pt;
      color: #94A3B8;
      margin-bottom: 6px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .figure-card {
      margin: 14px 0 16px 0;
      padding: 12px;
      background: ${palette.surface};
      border: 1px solid ${palette.border};
      border-radius: 10px;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .figure-svg svg {
      width: 100%;
      height: auto;
      display: block;
    }
    .figure-caption {
      margin-top: 8px;
      font-size: 9.5pt;
      font-weight: 700;
      color: ${palette.primary};
    }
    .figure-explanation {
      margin-top: 4px;
      font-size: 9pt;
      color: ${palette.muted};
      line-height: 1.45;
    }
    .table-wrap {
      margin: 12px 0 16px 0;
    }
    .table-title {
      font-weight: 700;
      font-size: 10.5pt;
      color: ${palette.primary};
      margin-bottom: 6px;
      break-after: avoid;
      page-break-after: avoid;
    }
    table {
      width: 100%;
      table-layout: fixed;
      border-collapse: collapse;
      font-size: 9.2pt;
    }
    thead {
      display: table-header-group;
    }
    tr {
      break-inside: avoid;
      page-break-inside: avoid;
    }
    th {
      background: ${palette.primary};
      color: #FFFFFF;
      text-align: left;
      padding: 7px 9px;
      font-weight: 600;
      overflow-wrap: anywhere;
    }
    td {
      padding: 6px 9px;
      border-bottom: 1px solid ${palette.border};
      vertical-align: top;
      overflow-wrap: anywhere;
      word-break: normal;
    }
    tr:nth-child(even) td {
      background: ${palette.surface};
    }
  `;

  if (layoutSystem === 'editorial-biography') {
    return `${common}
      .cover-page {
        background: linear-gradient(160deg, ${palette.primary} 0%, #0F172A 62%, ${palette.surface} 62.2%, #FFFFFF 100%);
        padding: 26mm 20mm;
      }
      .cover-top { color: #FFFFFF; max-width: 145mm; }
      .cover-kicker { text-transform: uppercase; letter-spacing: 0.14em; font-size: 9pt; color: #FCD34D; font-weight: 700; margin-bottom: 10px; }
      .cover-title { font-family: ${typography.headingFont}; font-size: 28pt; line-height: 1.18; margin: 0 0 10px 0; color: #FFFFFF; }
      .cover-subtitle { font-size: 12pt; color: #E2E8F0; margin: 0; }
      .cover-portrait-row { display: flex; gap: 18px; align-items: flex-end; background: #FFFFFF; padding: 16px; border-radius: 12px; border: 1px solid ${palette.border}; box-shadow: 0 10px 30px rgba(15,23,42,0.12); }
      .cover-portrait-img { width: 120px; height: 145px; object-fit: cover; border-radius: 8px; border: 2px solid ${palette.secondary}; }
      .cover-monogram { width: 110px; height: 130px; border-radius: 10px; background: ${palette.primary}; color: #FCD34D; display: flex; align-items: center; justify-content: center; font-family: Georgia, serif; font-size: 34pt; font-weight: 700; flex-shrink: 0; }
      .section-heading { border-bottom: 1.5px solid ${palette.secondary}; padding-bottom: 5px; }
    `;
  }

  if (layoutSystem === 'technical-handbook') {
    return `${common}
      .cover-page {
        background: #0F172A;
        color: #F8FAFC;
        padding: 24mm 20mm;
        border-left: 10px solid ${palette.secondary};
      }
      .cover-kicker { font-family: ${typography.monoFont}; font-size: 9.5pt; color: #38BDF8; letter-spacing: 0.08em; margin-bottom: 12px; }
      .cover-title { font-size: 26pt; font-weight: 800; line-height: 1.2; margin: 0 0 12px 0; color: #FFFFFF; }
      .cover-subtitle { font-size: 11.5pt; color: #CBD5E1; margin: 0; }
      .cover-summary-card { background: rgba(255,255,255,0.06); border: 1px solid rgba(148,163,184,0.25); border-radius: 10px; padding: 16px; color: #E2E8F0; }
      .section-heading { border-left: 4px solid ${palette.secondary}; padding-left: 10px; }
    `;
  }

  if (layoutSystem === 'roadmap-visual') {
    return `${common}
      .cover-page {
        background: linear-gradient(135deg, ${palette.primary} 0%, ${palette.secondary} 100%);
        color: #FFFFFF;
        padding: 24mm 20mm;
      }
      .cover-kicker { display: inline-block; background: rgba(255,255,255,0.18); padding: 4px 12px; border-radius: 999px; font-size: 9pt; font-weight: 700; letter-spacing: 0.06em; margin-bottom: 14px; }
      .cover-title { font-size: 27pt; font-weight: 800; line-height: 1.18; margin: 0 0 12px 0; }
      .cover-subtitle { font-size: 12pt; opacity: 0.92; margin: 0; }
      .cover-summary-card { background: rgba(255,255,255,0.96); color: ${palette.text}; border-radius: 12px; padding: 18px; }
      .section-heading { display: flex; align-items: center; gap: 8px; }
      .section-num-pill { background: ${palette.primary}; color: #FFFFFF; font-size: 9pt; padding: 2px 9px; border-radius: 999px; }
    `;
  }

  if (layoutSystem === 'corporate-executive') {
    return `${common}
      .cover-page {
        background: #FFFFFF;
        padding: 22mm 20mm;
        border-top: 14px solid ${palette.primary};
        border-bottom: 8px solid ${palette.accent};
      }
      .cover-kicker { color: ${palette.accent}; font-weight: 700; text-transform: uppercase; letter-spacing: 0.1em; font-size: 9.5pt; margin-bottom: 10px; }
      .cover-title { font-family: ${typography.headingFont}; font-size: 27pt; color: ${palette.primary}; line-height: 1.18; margin: 0 0 10px 0; }
      .cover-subtitle { font-size: 12pt; color: ${palette.muted}; margin: 0; }
      .cover-summary-card { background: ${palette.surface}; border: 1px solid ${palette.border}; border-left: 5px solid ${palette.primary}; border-radius: 8px; padding: 16px; }
      .section-heading { border-bottom: 2px solid ${palette.border}; padding-bottom: 5px; }
    `;
  }

  // textbook-science default
  return `${common}
    .cover-page {
      background: ${palette.surface};
      padding: 22mm 20mm;
      border-top: 16px solid ${palette.primary};
    }
    .cover-kicker { display: inline-block; background: ${palette.primary}; color: #FFFFFF; padding: 4px 12px; border-radius: 6px; font-size: 9pt; font-weight: 700; margin-bottom: 12px; }
    .cover-title { font-size: 26pt; font-weight: 800; color: ${palette.primary}; line-height: 1.2; margin: 0 0 10px 0; }
    .cover-subtitle { font-size: 12pt; color: ${palette.secondary}; font-weight: 600; margin: 0; }
    .cover-summary-card { background: #FFFFFF; border: 1.5px solid ${palette.border}; border-radius: 12px; padding: 18px; }
    .section-num-pill { background: ${palette.secondary}; color: #FFFFFF; font-size: 9pt; padding: 2px 8px; border-radius: 5px; margin-right: 6px; }
  `;
}

/**
 * Build a complete, print-ready HTML5 document with category-specific layout,
 * cover page, optional TOC, labeled SVG diagrams, captions, callouts, and tables.
 */
export async function buildDocumentHtml(docData, options = {}) {
  const categoryId = docData.categoryId || 'educational_guide';
  const profile = docData.designProfile || getDesignProfile(categoryId);
  const layoutSystem = resolveLayoutSystem(categoryId);
  const palette = profile.palette;
  const typography = profile.typography;

  let portrait = options.portrait || null;
  if (!portrait && categoryId === 'biography' && options.allowExternalPortrait !== false) {
    portrait = await fetchWikimediaPortrait(docData.title, docData.title);
  }

  const sections = Array.isArray(docData.sections) ? docData.sections : [];
  const showDedicatedTocPage = sections.length >= 8;
  const showInlineToc = sections.length >= 3 && sections.length < 8;
  const meta = docData.metadata || {};

  const coverMetaLine = [
    profile.categoryName,
    meta.totalSections ? `${meta.totalSections} Sections` : null,
    meta.totalWords ? `~${meta.totalWords} Words` : null,
    new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }),
  ]
    .filter(Boolean)
    .join('  •  ');

  let coverBottomHtml = `
    <div class="cover-summary-card">
      <div style="font-weight:700;font-size:10pt;margin-bottom:6px;text-transform:uppercase;letter-spacing:0.05em;">Overview</div>
      <div style="font-size:10.5pt;line-height:1.55;">${escapeHtml(
        docData.executiveSummary || docData.subtitle || 'Structured AI-designed document.'
      )}</div>
      <div style="margin-top:12px;font-size:8.8pt;opacity:0.78;">${escapeHtml(coverMetaLine)}</div>
    </div>
  `;

  if (layoutSystem === 'editorial-biography') {
    coverBottomHtml = portrait?.dataUri
      ? `
      <div class="cover-portrait-row">
        <img class="cover-portrait-img" src="${portrait.dataUri}" alt="${escapeHtml(docData.title)}" />
        <div>
          <div style="font-weight:700;font-size:11pt;color:${palette.primary};margin-bottom:6px;">Editorial Summary</div>
          <div style="font-size:10pt;color:${palette.text};line-height:1.55;">${escapeHtml(
            docData.executiveSummary || docData.subtitle || ''
          )}</div>
          ${
            portrait?.attribution
              ? `<div style="margin-top:8px;font-size:8pt;color:${palette.muted};">${escapeHtml(portrait.attribution)}</div>`
              : ''
          }
          <div style="margin-top:8px;font-size:8.5pt;color:${palette.secondary};font-weight:600;">${escapeHtml(coverMetaLine)}</div>
        </div>
      </div>
    `
      : coverBottomHtml;
  }

  const isPlaceholderCell = (val) => {
    const s = String(val ?? '').trim();
    return !s || /^(-+|n\/?a|none|null|undefined|tbd|unknown|\?)$/i.test(s);
  };

  const renderTableHtml = (tbl) => {
    if (!tbl?.headers?.length) return '';
    const validRows = (tbl.rows || []).filter(
      (r) => Array.isArray(r) && tbl.headers.some((_, cIdx) => !isPlaceholderCell(r[cIdx]))
    );
    if (validRows.length === 0) return '';
    const ths = tbl.headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('');
    const trs = validRows
      .map(
        (r) =>
          `<tr>${tbl.headers
            .map((_, cIdx) => `<td>${escapeHtml(isPlaceholderCell(r[cIdx]) ? '' : r[cIdx])}</td>`)
            .join('')}</tr>`
      )
      .join('');
    return `
      <div class="table-wrap">
        ${tbl.title ? `<div class="table-title">${escapeHtml(tbl.title)}</div>` : ''}
        <table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>
      </div>`;
  };

  let figureCounter = 0;
  const sectionsHtml = sections
    .map((sec, idx) => {
      const numPill =
        layoutSystem === 'roadmap-visual' || layoutSystem === 'textbook-science'
          ? `<span class="section-num-pill">${idx + 1}</span>`
          : '';

      const parasHtml = (sec.paragraphs || [])
        .map((p) => `<p>${escapeHtml(p)}</p>`)
        .join('\n');

      const bulletsHtml =
        sec.bullets?.length > 0
          ? `<ul class="bullet-list">${sec.bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join('')}</ul>`
          : '';

      const calloutHtml = sec.callout?.text
        ? `<div class="callout-box">
             <div class="callout-title">${escapeHtml(sec.callout.title || 'Key Note')}</div>
             <div>${escapeHtml(sec.callout.text)}</div>
           </div>`
        : '';

      const codeHtml = sec.codeBlock?.code
        ? `<div class="code-block">
             <div class="code-caption">${escapeHtml(
               `${sec.codeBlock.language || 'code'}${sec.codeBlock.caption ? ` — ${sec.codeBlock.caption}` : ''}`
             )}</div>
             <code>${escapeHtml(sec.codeBlock.code)}</code>
           </div>`
        : '';

      let diagramHtml = '';
      if (sec.diagram?.svg) {
        const cleanSvg = sanitizeSvgForRender(sec.diagram.svg);
        if (cleanSvg) {
          figureCounter += 1;
          diagramHtml = `
          <figure class="figure-card">
            <div class="figure-svg">${cleanSvg}</div>
            <figcaption class="figure-caption">Figure ${figureCounter}: ${escapeHtml(
              sec.diagram.caption || sec.diagram.title || sec.heading
            )}</figcaption>
            ${
              sec.diagram.explanation
                ? `<div class="figure-explanation">${escapeHtml(sec.diagram.explanation)}</div>`
                : ''
            }
          </figure>`;
        }
      }

      const tableHtml = renderTableHtml(sec.table);

      return `
        <section class="section-block">
          <h2 class="section-heading">${numPill}<span>${escapeHtml(sec.heading || `Section ${idx + 1}`)}</span></h2>
          ${sec.summary ? `<p class="section-summary">${escapeHtml(sec.summary)}</p>` : ''}
          ${parasHtml}
          ${diagramHtml}
          ${bulletsHtml}
          ${codeHtml}
          ${calloutHtml}
          ${tableHtml}
        </section>`;
    })
    .join('\n');

  // Top-level legacy tables if present
  const legacyTablesHtml = (docData.tables || [])
    .map((tbl) => renderTableHtml(tbl))
    .filter(Boolean)
    .join('\n');

  const tocHtml = showDedicatedTocPage
    ? `<div class="toc-page">
         <h2 class="toc-title">Table of Contents</h2>
         <ul class="toc-list">
           ${sections
             .map(
               (s, idx) => `<li class="toc-item">
                 <span><strong>${idx + 1}.</strong> ${escapeHtml(s.heading)}</span>
                 ${s.diagram ? `<span class="toc-badge">${escapeHtml(s.diagram.type)}</span>` : ''}
               </li>`
             )
             .join('')}
         </ul>
       </div>`
    : showInlineToc
      ? `<div class="toc-inline">
           <div style="font-weight:700;font-size:11pt;color:${palette.primary};margin-bottom:8px;">Contents</div>
           <ul class="toc-list">
             ${sections
               .map(
                 (s, idx) => `<li class="toc-item" style="padding:4px 6px;font-size:9.5pt;">
                   <span><strong>${idx + 1}.</strong> ${escapeHtml(s.heading)}</span>
                   ${s.diagram ? `<span class="toc-badge">${escapeHtml(s.diagram.type)}</span>` : ''}
                 </li>`
               )
               .join('')}
           </ul>
         </div>`
      : '';

  const css = buildLayoutCss(layoutSystem, palette, typography);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${escapeHtml(docData.title || 'Gnanesh AI Document')}</title>
  <style>${css}</style>
</head>
<body>
  <div class="cover-page">
    <div class="cover-top">
      <div class="cover-kicker">${escapeHtml(profile.categoryName)}</div>
      <h1 class="cover-title">${escapeHtml(docData.title || 'Untitled Document')}</h1>
      ${docData.subtitle ? `<p class="cover-subtitle">${escapeHtml(docData.subtitle)}</p>` : ''}
    </div>
    ${coverBottomHtml}
  </div>

  ${tocHtml}
  <main>${sectionsHtml}\n${legacyTablesHtml}</main>
</body>
</html>`;
}

/**
 * Render an HTML5 document to a print-ready PDF Buffer using local Headless Chrome.
 */
export async function renderHtmlToPdfWithChrome(html) {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    throw new Error('Local Google Chrome / Chromium executable not found.');
  }

  const tempId = crypto.randomUUID();
  const htmlPath = path.join(os.tmpdir(), `gnanesh-doc-${tempId}.html`);
  const pdfPath = path.join(os.tmpdir(), `gnanesh-doc-${tempId}.pdf`);

  try {
    fs.writeFileSync(htmlPath, html, 'utf8');
    await execFileAsync(
      chromePath,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-extensions',
        '--disable-plugins',
        '--disable-javascript',
        '--disable-background-networking',
        '--disable-sync',
        '--host-resolver-rules=MAP * ~NOTFOUND',
        '--no-first-run',
        '--no-pdf-header-footer',
        `--print-to-pdf=${pdfPath}`,
        `file://${htmlPath}`,
      ],
      { timeout: 45000 }
    );
    return fs.readFileSync(pdfPath);
  } finally {
    if (fs.existsSync(htmlPath)) fs.unlinkSync(htmlPath);
    if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath);
  }
}

/**
 * Rasterize a standalone SVG string to a PNG Buffer using local Headless Chrome (for DOCX ImageRun).
 */
export async function rasterizeSvgToPngWithChrome(svgString, width = 920) {
  const chromePath = findChromeExecutable();
  const cleanSvg = sanitizeSvgForRender(svgString);
  if (!chromePath || !cleanSvg) return null;

  const heightMatch = cleanSvg.match(/height="(\d+(?:\.\d+)?)"/);
  const widthMatch = cleanSvg.match(/width="(\d+(?:\.\d+)?)"/);
  const svgW = Math.min(2400, Math.max(100, Math.ceil(Number(widthMatch?.[1] || width))));
  const svgH = Math.min(2400, Math.max(100, Math.ceil(Number(heightMatch?.[1] || 480))));

  const tempId = crypto.randomUUID();
  const htmlPath = path.join(os.tmpdir(), `gnanesh-svg-${tempId}.html`);
  const pngPath = path.join(os.tmpdir(), `gnanesh-svg-${tempId}.png`);

  const html = `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;"></head><body style="margin:0;padding:0;background:#fff;">${cleanSvg}</body></html>`;

  try {
    fs.writeFileSync(htmlPath, html, 'utf8');
    await execFileAsync(
      chromePath,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-extensions',
        '--disable-plugins',
        '--disable-javascript',
        '--disable-background-networking',
        '--disable-sync',
        '--host-resolver-rules=MAP * ~NOTFOUND',
        '--no-first-run',
        '--hide-scrollbars',
        `--window-size=${svgW},${svgH}`,
        `--screenshot=${pngPath}`,
        `file://${htmlPath}`,
      ],
      { timeout: 20000 }
    );
    if (!fs.existsSync(pngPath)) return null;
    return {
      buffer: fs.readFileSync(pngPath),
      width: svgW,
      height: svgH,
    };
  } catch {
    return null;
  } finally {
    if (fs.existsSync(htmlPath)) fs.unlinkSync(htmlPath);
    if (fs.existsSync(pngPath)) fs.unlinkSync(pngPath);
  }
}
