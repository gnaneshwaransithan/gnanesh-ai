import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { PDFArray, PDFDocument, PDFName } from 'pdf-lib';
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
    const contentType = String(imgRes.headers.get('content-type') || 'image/jpeg')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (!['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(contentType)) return null;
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

function stripLeadingSectionNumberHtml(heading = '') {
  return String(heading || '')
    .trim()
    .replace(/^(?:(?:section|chapter|part)\s*\d+\s*[:.\-–—]\s*|\d+(?:\.\d+)*\s*[.):\-–—]\s+)/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripLeadingFigureLabelHtml(caption = '') {
  let clean = String(caption || '').trim();
  while (/^figure(?:\s*\d+)?\s*[:.\-–—]\s*/i.test(clean)) {
    clean = clean.replace(/^figure(?:\s*\d+)?\s*[:.\-–—]\s*/i, '').trim();
  }
  return clean;
}

function sanitizeImageDataUrl(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!/^data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(s)) {
    return '';
  }
  return s;
}

const MM_TO_PT = 72 / 25.4;

function mulPdfMatrix(m1, m2) {
  return [
    m1[0] * m2[0] + m1[1] * m2[2],
    m1[0] * m2[1] + m1[1] * m2[3],
    m1[2] * m2[0] + m1[3] * m2[2],
    m1[2] * m2[1] + m1[3] * m2[3],
    m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
    m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
  ];
}

function applyPdfY(m, x, y) {
  return x * m[1] + y * m[3] + m[5];
}

function decodePdfContentStream(streamObj) {
  if (!streamObj?.contents) return '';
  const rawBytes = Buffer.from(streamObj.contents);
  const filter = streamObj.dict?.get?.(PDFName.of('Filter'));
  const filterName = filter?.toString?.() || '';
  if (filterName.includes('FlateDecode')) {
    try {
      return zlib.inflateSync(rawBytes).toString('latin1');
    } catch {
      return '';
    }
  }
  // Try inflate even if filter metadata omitted
  try {
    return zlib.inflateSync(rawBytes).toString('latin1');
  } catch {
    return rawBytes.toString('latin1');
  }
}

export function getDensityMarginsMm(densityName = 'standard') {
  const key = resolveDensityProfile(densityName);
  const parts = String(DENSITY_PROFILES[key]?.pageMargin || '22mm 16mm 22mm 16mm')
    .trim()
    .split(/\s+/)
    .map((p) => Number.parseFloat(p) || 22);
  return {
    topMm: parts[0] ?? 22,
    rightMm: parts[1] ?? 16,
    bottomMm: parts[2] ?? parts[0] ?? 22,
    leftMm: parts[3] ?? parts[1] ?? 16,
  };
}

/**
 * Measure actual rendered PDF content-page occupancy directly from the PDF buffer
 * (excluding cover page, page margins, and any post-print headers/footers).
 */
export async function measurePdfPageOccupancy(pdfBuffer, options = {}) {
  const densityProfile = resolveDensityProfile(options.densityProfile || 'standard');
  const margins = getDensityMarginsMm(densityProfile);
  const marginTopMm = Number.isFinite(options.marginTopMm) ? options.marginTopMm : margins.topMm;
  const marginBottomMm = Number.isFinite(options.marginBottomMm)
    ? options.marginBottomMm
    : margins.bottomMm;
  const targetPct = Number.isFinite(options.targetOccupancyPct)
    ? options.targetOccupancyPct
    : 80;

  const doc = await PDFDocument.load(pdfBuffer);
  const pdfPages = doc.getPages();
  const pages = [];

  for (let i = 0; i < pdfPages.length; i += 1) {
    const page = pdfPages[i];
    const { height: pageH } = page.getSize();
    // Dedicated cover page on Page 1 is excluded from content-page occupancy checks
    const isCover = pdfPages.length > 1 && i === 0;
    const contentsEntry = page.node.get(PDFName.of('Contents'));
    let raw = '';
    if (contentsEntry instanceof PDFArray) {
      const chunks = [];
      for (let j = 0; j < contentsEntry.size(); j += 1) {
        const ref = contentsEntry.get(j);
        chunks.push(decodePdfContentStream(doc.context.lookup(ref)));
      }
      raw = chunks.join('\n');
    } else if (contentsEntry) {
      raw = decodePdfContentStream(doc.context.lookup(contentsEntry));
    }

    const topUsable = pageH - marginTopMm * MM_TO_PT;
    const bottomUsable = marginBottomMm * MM_TO_PT;
    const usableH = Math.max(1, topUsable - bottomUsable);

    const stateStack = [];
    let ctm = [1, 0, 0, 1, 0, 0];
    let fillRgb = [0, 0, 0];
    let textMatrix = [1, 0, 0, 1, 0, 0];
    let lineMatrix = [1, 0, 0, 1, 0, 0];
    let fontSize = 10;
    let pathYs = [];
    let maxDist = 0;
    const BINS = 100;
    const occupied = new Uint8Array(BINS);

    const markY = (y1, y2 = y1) => {
      const lo = Math.max(bottomUsable, Math.min(y1, y2));
      const hi = Math.min(topUsable, Math.max(y1, y2));
      if (hi <= lo) return;
      if (!isCover && hi - lo > usableH * 0.96) return; // ignore full-page background fills
      const dLo = topUsable - hi;
      const dHi = topUsable - lo;
      maxDist = Math.max(maxDist, dHi);
      const b0 = Math.max(0, Math.floor((dLo / usableH) * BINS));
      const b1 = Math.min(BINS - 1, Math.floor((dHi / usableH) * BINS));
      for (let b = b0; b <= b1; b += 1) occupied[b] = 1;
    };

    for (const rawLine of raw.split(/\r?\n/)) {
      const s = rawLine.trim();
      if (!s) continue;
      if (s === 'q') {
        stateStack.push({ ctm: [...ctm], fillRgb: [...fillRgb] });
        continue;
      }
      if (s === 'Q') {
        const prev = stateStack.pop();
        if (prev) {
          ctm = prev.ctm;
          fillRgb = prev.fillRgb;
        }
        pathYs = [];
        continue;
      }
      if (s === 'BT') {
        textMatrix = [1, 0, 0, 1, 0, 0];
        lineMatrix = [1, 0, 0, 1, 0, 0];
        continue;
      }
      if (s === 'W* n' || s === 'W n' || s === 'n') {
        pathYs = [];
        continue;
      }

      const rgMatch = s.match(/([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+rg\b/);
      if (rgMatch) {
        fillRgb = [Number(rgMatch[1]), Number(rgMatch[2]), Number(rgMatch[3])];
      }

      const tfMatch = s.match(/\/[A-Za-z0-9_]+\s+([\d.]+)\s+Tf\b/);
      if (tfMatch) {
        fontSize = Number(tfMatch[1]) || fontSize;
      }

      if (/(?:^|\s)(Tj|TJ)\b/.test(s)) {
        const m = mulPdfMatrix(textMatrix, ctm);
        const glyphH = Math.max(6, Math.abs(m[3]) * fontSize);
        markY(m[5], m[5] + glyphH);
        continue;
      }

      const parts = s.split(/\s+/);
      const op = parts[parts.length - 1];
      const vals = parts.slice(0, -1).map(Number);
      if (op === 'cm' && vals.length === 6 && vals.every(Number.isFinite)) {
        ctm = mulPdfMatrix(vals, ctm);
      } else if (op === 'Tm' && vals.length === 6 && vals.every(Number.isFinite)) {
        textMatrix = vals;
        lineMatrix = [...vals];
      } else if ((op === 'Td' || op === 'TD') && vals.length === 2 && vals.every(Number.isFinite)) {
        lineMatrix = mulPdfMatrix([1, 0, 0, 1, vals[0], vals[1]], lineMatrix);
        textMatrix = [...lineMatrix];
      } else if (op === 're' && vals.length === 4 && vals.every(Number.isFinite)) {
        const [x, y, , h] = vals;
        pathYs.push(applyPdfY(ctm, x, y), applyPdfY(ctm, x, y + h));
      } else if ((op === 'm' || op === 'l') && vals.length === 2 && vals.every(Number.isFinite)) {
        pathYs.push(applyPdfY(ctm, vals[0], vals[1]));
      } else if (op === 'Do') {
        markY(applyPdfY(ctm, 0, 0), applyPdfY(ctm, 0, 1));
      } else if (/^(f|F|f\*|B|B\*|S|s)$/.test(op) && pathYs.length > 0) {
        const isWhite =
          /^f/.test(op) && fillRgb[0] > 0.97 && fillRgb[1] > 0.97 && fillRgb[2] > 0.97;
        if (!isWhite) {
          markY(Math.min(...pathYs), Math.max(...pathYs));
        }
        pathYs = [];
      }
    }

    const bandFillPct = occupied.reduce((sum, v) => sum + v, 0);
    const bottomFillPct = Math.min(100, Math.round((maxDist / usableH) * 100));
    pages.push({
      pageNumber: i + 1,
      isCover,
      bottomFillPct,
      bandFillPct,
      occupancyPct: bottomFillPct,
    });
  }

  const contentPages = pages.filter((p) => !p.isCover);
  const underfilledPages = contentPages.filter((p) => p.occupancyPct < targetPct);
  const minContentOccupancyPct = contentPages.length
    ? Math.min(...contentPages.map((p) => p.occupancyPct))
    : 0;
  const lastContentOccupancyPct = contentPages.length
    ? contentPages[contentPages.length - 1].occupancyPct
    : 0;

  return {
    pageCount: pages.length,
    coverExcluded: pages.length > 1,
    targetOccupancyPct: targetPct,
    densityProfile,
    pages,
    contentPages,
    underfilledPages,
    minContentOccupancyPct,
    lastContentOccupancyPct,
    allContentPagesFilled80:
      contentPages.length > 0 && underfilledPages.length === 0 && lastContentOccupancyPct >= targetPct,
  };
}

const DENSITY_PROFILES = {
  standard: {
    pageMargin: '22mm 16mm 22mm 16mm',
    bodySizeOverride: null,
    bodyMin: 9,
    h1Max: 28,
    lineHeightOverride: null,
    sectionMarginBottom: '22px',
    headingMarginBottom: '10px',
    pMarginBottom: '9px',
    ulMargin: '6px 0 12px 0',
    liMarginBottom: '5px',
    calloutPadding: '11px 14px',
    calloutMargin: '12px 0',
    figureMargin: '14px 0 16px 0',
    figurePadding: '12px',
    figureMaxSvgHeight: '230px',
    figureMaxImgHeight: '220px',
    tableMargin: '12px 0 16px 0',
    tableFontSize: '9.2pt',
    cellPaddingTh: '7px 9px',
    cellPaddingTd: '6px 9px',
    codePadding: '12px 14px',
    codeMargin: '12px 0',
    codeFontSize: '8.8pt',
    tocInlinePadding: '14px 18px',
    tocInlineMarginBottom: '20px',
    tocItemPadding: '4px 6px',
    tocItemFontSize: '9.5pt',
    useDedicatedToc: true,
  },
  comfortable: {
    pageMargin: '19mm 15mm 19mm 15mm',
    bodySizeOverride: 10,
    bodyMin: 9,
    h1Max: 15.5,
    lineHeightOverride: 1.44,
    sectionMarginBottom: '17px',
    headingMarginBottom: '8px',
    pMarginBottom: '7.5px',
    ulMargin: '5px 0 10px 0',
    liMarginBottom: '4px',
    calloutPadding: '9px 12px',
    calloutMargin: '10px 0',
    figureMargin: '12px 0 12px 0',
    figurePadding: '10px',
    figureMaxSvgHeight: '215px',
    figureMaxImgHeight: '200px',
    tableMargin: '10px 0 12px 0',
    tableFontSize: '9pt',
    cellPaddingTh: '6px 8px',
    cellPaddingTd: '5px 8px',
    codePadding: '10px 12px',
    codeMargin: '10px 0',
    codeFontSize: '8.6pt',
    tocInlinePadding: '12px 16px',
    tocInlineMarginBottom: '16px',
    tocItemPadding: '3.5px 5px',
    tocItemFontSize: '9.2pt',
    useDedicatedToc: false,
  },
  balanced: {
    pageMargin: '16mm 14mm 16mm 14mm',
    bodySizeOverride: 9.75,
    bodyMin: 9,
    h1Max: 15,
    lineHeightOverride: 1.38,
    sectionMarginBottom: '14px',
    headingMarginBottom: '7px',
    pMarginBottom: '6px',
    ulMargin: '4px 0 8px 0',
    liMarginBottom: '3.5px',
    calloutPadding: '8px 11px',
    calloutMargin: '8px 0',
    figureMargin: '10px 0 10px 0',
    figurePadding: '9px',
    figureMaxSvgHeight: '260px',
    figureMaxImgHeight: '205px',
    tableMargin: '8px 0 10px 0',
    tableFontSize: '8.8pt',
    cellPaddingTh: '5px 7px',
    cellPaddingTd: '4.5px 7px',
    codePadding: '9px 11px',
    codeMargin: '8px 0',
    codeFontSize: '8.4pt',
    tocInlinePadding: '10px 14px',
    tocInlineMarginBottom: '14px',
    tocItemPadding: '3px 5px',
    tocItemFontSize: '9pt',
    useDedicatedToc: false,
  },
  tight: {
    pageMargin: '12mm 12mm 12mm 12mm',
    bodySizeOverride: 9,
    bodyMin: 9,
    h1Max: 13.5,
    lineHeightOverride: 1.28,
    sectionMarginBottom: '9px',
    headingMarginBottom: '5px',
    pMarginBottom: '4.5px',
    ulMargin: '3px 0 6px 0',
    liMarginBottom: '2.5px',
    calloutPadding: '6px 9px',
    calloutMargin: '6px 0',
    figureMargin: '7px 0 7px 0',
    figurePadding: '7px',
    figureMaxSvgHeight: '200px',
    figureMaxImgHeight: '165px',
    tableMargin: '6px 0 8px 0',
    tableFontSize: '8.5pt',
    cellPaddingTh: '4px 6px',
    cellPaddingTd: '3.5px 6px',
    codePadding: '7px 9px',
    codeMargin: '6px 0',
    codeFontSize: '8pt',
    tocInlinePadding: '8px 12px',
    tocInlineMarginBottom: '10px',
    tocItemPadding: '2px 4px',
    tocItemFontSize: '8.5pt',
    useDedicatedToc: false,
  },
};

export function resolveDensityProfile(densityName = 'standard') {
  const key = String(densityName || 'standard').toLowerCase();
  return Object.prototype.hasOwnProperty.call(DENSITY_PROFILES, key) ? key : 'standard';
}

function buildLayoutCss(layoutSystem, rawPalette, rawTypography, densityName = 'standard') {
  const densityKey = resolveDensityProfile(densityName);
  const d = DENSITY_PROFILES[densityKey];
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
  const baseBodySize = sanitizeCssNumber(rawTypography?.bodySize, 10.5, 9, 16);
  const effectiveBodySize = d.bodySizeOverride
    ? Math.max(d.bodyMin, Math.min(baseBodySize, d.bodySizeOverride))
    : baseBodySize;
  const baseH1Size = sanitizeCssNumber(rawTypography?.h1Size, 16, 12, 28);
  const effectiveH1Size = Math.min(d.h1Max, baseH1Size);
  const baseLineHeight = sanitizeCssNumber(rawTypography?.lineHeight, 1.5, 1.1, 2.2);
  const effectiveLineHeight = d.lineHeightOverride
    ? Math.min(baseLineHeight, d.lineHeightOverride)
    : baseLineHeight;

  const typography = {
    headingFont: sanitizeFontFamily(rawTypography?.headingFont, "'Inter', sans-serif"),
    bodyFont: sanitizeFontFamily(rawTypography?.bodyFont, "'Inter', sans-serif"),
    monoFont: sanitizeFontFamily(rawTypography?.monoFont, "'JetBrains Mono', ui-monospace, monospace"),
    h1Size: effectiveH1Size,
    bodySize: effectiveBodySize,
    lineHeight: effectiveLineHeight,
  };
  const figureSvgMaxHeightRule = d.figureMaxSvgHeight
    ? `max-height: ${d.figureMaxSvgHeight}; width: auto; max-width: 100%; margin: 0 auto;`
    : `width: 100%; height: auto;`;
  const common = `
    * { box-sizing: border-box; }
    @page {
      size: A4;
      margin: ${d.pageMargin};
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
      justify-content: center;
      gap: 22px;
      position: relative;
      overflow: hidden;
    }
    .cover-divider {
      width: 56px;
      height: 3.5px;
      border-radius: 2px;
      background: ${palette.accent};
      margin: 0;
    }
    .cover-summary-card {
      background: ${palette.surface};
      border: 1px solid ${palette.border};
      border-left: 5px solid ${palette.primary};
      border-radius: 10px;
      padding: 16px 20px;
      color: ${palette.text};
    }
    .toc-page {
      page-break-after: always;
      padding-top: 6px;
    }
    .toc-inline {
      background: ${palette.surface};
      border: 1px solid ${palette.border};
      border-radius: 10px;
      padding: ${d.tocInlinePadding};
      margin-bottom: ${d.tocInlineMarginBottom};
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
      margin-bottom: ${d.sectionMarginBottom};
    }
    main > .section-block:last-child {
      margin-bottom: 0;
    }
    .section-head {
      break-inside: avoid;
      page-break-inside: avoid;
      break-after: avoid;
      page-break-after: avoid;
    }
    .section-heading {
      font-family: ${typography.headingFont};
      font-size: ${typography.h1Size}pt;
      color: ${palette.primary};
      margin: 0 0 ${d.headingMarginBottom} 0;
      break-after: avoid;
      page-break-after: avoid;
    }
    .section-summary {
      font-size: ${Math.max(8.5, typography.bodySize - 0.5)}pt;
      color: ${palette.muted};
      font-style: italic;
      margin: 0 0 ${d.headingMarginBottom} 0;
      break-inside: avoid;
      page-break-inside: avoid;
      break-after: avoid;
      page-break-after: avoid;
    }
    p {
      margin: 0 0 ${d.pMarginBottom} 0;
      text-align: left;
      orphans: 2;
      widows: 2;
    }
    ul.bullet-list {
      margin: ${d.ulMargin};
      padding-left: 20px;
    }
    ul.bullet-list li {
      margin-bottom: ${d.liMarginBottom};
    }
    .callout-box {
      background: ${palette.calloutBg};
      border-left: 4px solid ${palette.accent};
      border-radius: 6px;
      padding: ${d.calloutPadding};
      margin: ${d.calloutMargin};
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .callout-title {
      font-weight: 700;
      font-size: ${Math.max(9, typography.bodySize - 0.5)}pt;
      color: ${palette.primary};
      margin-bottom: 4px;
    }
    .code-block {
      background: #0F172A;
      color: #E2E8F0;
      border-radius: 8px;
      padding: ${d.codePadding};
      margin: ${d.codeMargin};
      font-family: ${typography.monoFont};
      font-size: ${d.codeFontSize};
      line-height: 1.4;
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
      margin: ${d.figureMargin};
      padding: ${d.figurePadding};
      background: ${palette.surface};
      border: 1px solid ${palette.border};
      border-radius: 10px;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .figure-svg svg {
      ${figureSvgMaxHeightRule}
      display: block;
    }
    .figure-image {
      display: block;
      max-width: 100%;
      width: auto;
      max-height: ${d.figureMaxImgHeight || '235px'};
      height: auto;
      object-fit: contain;
      margin: 0 auto;
      border-radius: 6px;
    }
    .figure-caption {
      margin-top: 6px;
      font-size: 9pt;
      font-weight: 700;
      color: ${palette.primary};
    }
    .figure-explanation {
      margin-top: 3px;
      font-size: 8.5pt;
      color: ${palette.muted};
      line-height: 1.4;
    }
    .table-wrap {
      margin: ${d.tableMargin};
    }
    .table-title {
      font-weight: 700;
      font-size: ${Math.max(9, typography.bodySize)}pt;
      color: ${palette.primary};
      margin-bottom: 5px;
      break-after: avoid;
      page-break-after: avoid;
    }
    table {
      width: 100%;
      table-layout: fixed;
      border-collapse: collapse;
      font-size: ${d.tableFontSize};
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
      padding: ${d.cellPaddingTh};
      font-weight: 600;
      overflow-wrap: anywhere;
    }
    td {
      padding: ${d.cellPaddingTd};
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
        justify-content: space-between;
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
      .cover-summary-card { background: rgba(255,255,255,0.06); border: 1px solid rgba(148,163,184,0.25); border-left: 4px solid #38BDF8; border-radius: 10px; padding: 16px; color: #E2E8F0; }
      .section-heading { border-left: 4px solid ${palette.secondary}; padding-left: 10px; }
    `;
  }

  if (layoutSystem === 'roadmap-visual') {
    return `${common}
      .cover-page {
        background: #FFFFFF;
        padding: 24mm 20mm;
        border-top: 14px solid ${palette.primary};
        border-bottom: 8px solid ${palette.accent};
      }
      .cover-kicker { color: ${palette.accent}; font-weight: 700; text-transform: uppercase; letter-spacing: 0.1em; font-size: 9.5pt; margin-bottom: 10px; }
      .cover-title { font-family: Georgia, serif; font-size: 27pt; font-weight: 700; color: ${palette.primary}; line-height: 1.18; margin: 0 0 10px 0; }
      .cover-subtitle { font-size: 11.5pt; color: ${palette.secondary}; margin: 0; }
      .section-heading { font-family: Georgia, serif; border-bottom: 1.5px solid ${palette.border}; padding-bottom: 5px; }
      .section-num-pill { display: none; }
    `;
  }

  if (layoutSystem === 'corporate-executive') {
    return `${common}
      .cover-page {
        background: #FFFFFF;
        padding: 24mm 20mm;
        border-top: 14px solid ${palette.primary};
        border-bottom: 8px solid ${palette.accent};
      }
      .cover-kicker { color: ${palette.accent}; font-weight: 700; text-transform: uppercase; letter-spacing: 0.1em; font-size: 9.5pt; margin-bottom: 10px; }
      .cover-title { font-family: ${typography.headingFont}; font-size: 27pt; color: ${palette.primary}; line-height: 1.18; margin: 0 0 10px 0; }
      .cover-subtitle { font-size: 11.5pt; color: ${palette.muted}; margin: 0; }
      .cover-summary-card { background: ${palette.surface}; border: 1px solid ${palette.border}; border-left: 5px solid ${palette.primary}; border-radius: 10px; padding: 16px 20px; }
      .section-heading { font-family: Georgia, serif; border-bottom: 1.5px solid ${palette.border}; padding-bottom: 5px; }
    `;
  }

  // textbook-science default
  return `${common}
    .cover-page {
      background: ${palette.surface};
      padding: 24mm 20mm;
      border-top: 14px solid ${palette.primary};
      border-bottom: 8px solid ${palette.accent};
    }
    .cover-kicker { display: inline-block; background: ${palette.primary}; color: #FFFFFF; padding: 4px 12px; border-radius: 6px; font-size: 9pt; font-weight: 700; margin-bottom: 12px; text-transform: uppercase; letter-spacing: 0.08em; }
    .cover-title { font-family: Georgia, serif; font-size: 26pt; font-weight: 700; color: ${palette.primary}; line-height: 1.2; margin: 0 0 10px 0; }
    .cover-subtitle { font-size: 11.5pt; color: ${palette.secondary}; font-weight: 500; margin: 0; }
    .cover-summary-card { background: #FFFFFF; border: 1.5px solid ${palette.border}; border-left: 5px solid ${palette.primary}; border-radius: 10px; padding: 16px 20px; }
    .section-heading { font-family: Georgia, serif; border-bottom: 1.5px solid ${palette.border}; padding-bottom: 5px; }
    .section-num-pill { display: none; }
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
  const rawPalette = profile.palette || {};
  const palette = {
    primary: sanitizeCssColor(rawPalette.primary, '#1E3A8A'),
    secondary: sanitizeCssColor(rawPalette.secondary, '#475569'),
    accent: sanitizeCssColor(rawPalette.accent, '#D97706'),
    surface: sanitizeCssColor(rawPalette.surface, '#F8FAFC'),
    calloutBg: sanitizeCssColor(rawPalette.calloutBg, '#EEF2FF'),
    border: sanitizeCssColor(rawPalette.border, '#CBD5E1'),
    text: sanitizeCssColor(rawPalette.text, '#0F172A'),
    muted: sanitizeCssColor(rawPalette.muted, '#64748B'),
  };
  const typography = profile.typography;

  let portrait = options.portrait || null;
  if (!portrait && categoryId === 'biography' && options.allowExternalPortrait !== false) {
    portrait = await fetchWikimediaPortrait(docData.title, docData.title);
  }

  const sections = Array.isArray(docData.sections) ? docData.sections : [];
  const meta = docData.metadata || {};
  const densityProfile = resolveDensityProfile(options.densityProfile || meta.densityProfile || 'standard');
  const densityCfg = DENSITY_PROFILES[densityProfile];
  const maxPagesHint = Number(meta.maxPages || meta.requestedPages || 0);
  // Avoid burning a full blank-heavy TOC page on compact documents (<= 6 pages)
  const showDedicatedTocPage =
    densityCfg.useDedicatedToc &&
    sections.length >= 8 &&
    (maxPagesHint === 0 || maxPagesHint > 6);
  const showInlineToc = !showDedicatedTocPage && sections.length >= 3;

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
      <div style="font-weight:700;font-size:9.5pt;margin-bottom:6px;text-transform:uppercase;letter-spacing:0.06em;color:${palette.primary};">Overview</div>
      <div style="font-size:10.5pt;line-height:1.55;">${escapeHtml(
        docData.executiveSummary || docData.subtitle || 'Structured AI-designed document.'
      )}</div>
      <div style="margin-top:12px;font-size:8.6pt;color:${palette.muted};">${escapeHtml(coverMetaLine)}</div>
    </div>
  `;

  const safePortraitDataUri = portrait?.dataUri ? sanitizeImageDataUrl(portrait.dataUri) : '';
  if (layoutSystem === 'editorial-biography' && safePortraitDataUri) {
    coverBottomHtml = `
      <div class="cover-portrait-row">
        <img class="cover-portrait-img" src="${safePortraitDataUri}" alt="${escapeHtml(docData.title)}" />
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
    `;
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

      let imageHtml = '';
      if (sec.image?.dataUrl) {
        const safeDataUrl = sanitizeImageDataUrl(sec.image.dataUrl);
        if (safeDataUrl) {
          figureCounter += 1;
          const cleanImgCaption =
            stripLeadingFigureLabelHtml(sec.image.caption || sec.image.title || sec.heading) ||
            stripLeadingSectionNumberHtml(sec.heading);
          imageHtml = `
          <figure class="figure-card">
            <img class="figure-image" src="${safeDataUrl}" alt="${escapeHtml(sec.image.alt || cleanImgCaption)}" />
            <figcaption class="figure-caption">Figure ${figureCounter}: ${escapeHtml(cleanImgCaption)}</figcaption>
            ${
              sec.image.explanation
                ? `<div class="figure-explanation">${escapeHtml(sec.image.explanation)}</div>`
                : ''
            }
          </figure>`;
        }
      }

      let diagramHtml = '';
      if (sec.diagram?.svg) {
        const cleanSvg = sanitizeSvgForRender(sec.diagram.svg);
        if (cleanSvg) {
          figureCounter += 1;
          const cleanCaption =
            stripLeadingFigureLabelHtml(sec.diagram.caption || sec.diagram.title || sec.heading) ||
            stripLeadingSectionNumberHtml(sec.heading);
          diagramHtml = `
          <figure class="figure-card">
            <div class="figure-svg">${cleanSvg}</div>
            <figcaption class="figure-caption">Figure ${figureCounter}: ${escapeHtml(cleanCaption)}</figcaption>
            ${
              sec.diagram.explanation
                ? `<div class="figure-explanation">${escapeHtml(sec.diagram.explanation)}</div>`
                : ''
            }
          </figure>`;
        }
      }

      const tableHtml = renderTableHtml(sec.table);
      const cleanHeading = stripLeadingSectionNumberHtml(sec.heading || `Section ${idx + 1}`);
      const pageBreakStyle = sec.pageBreakBefore
        ? ' style="break-before: page; page-break-before: always;"'
        : '';

      return `
        <section class="section-block"${pageBreakStyle}>
          <div class="section-head">
            <h2 class="section-heading">${numPill}<span>${escapeHtml(cleanHeading)}</span></h2>
            ${sec.summary ? `<p class="section-summary">${escapeHtml(sec.summary)}</p>` : ''}
          </div>
          ${parasHtml}
          ${imageHtml}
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
                 <span><strong>${idx + 1}.</strong> ${escapeHtml(stripLeadingSectionNumberHtml(s.heading))}</span>
                 ${s.image ? `<span class="toc-badge">illustration</span>` : s.diagram ? `<span class="toc-badge">${escapeHtml(s.diagram.type)}</span>` : ''}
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
                 (s, idx) => `<li class="toc-item" style="padding:${densityCfg.tocItemPadding};font-size:${densityCfg.tocItemFontSize};">
                   <span><strong>${idx + 1}.</strong> ${escapeHtml(stripLeadingSectionNumberHtml(s.heading))}</span>
                   ${s.image ? `<span class="toc-badge">illustration</span>` : s.diagram ? `<span class="toc-badge">${escapeHtml(s.diagram.type)}</span>` : ''}
                 </li>`
               )
               .join('')}
           </ul>
         </div>`
      : '';

  const css = buildLayoutCss(layoutSystem, palette, typography, densityProfile);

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
      <div class="cover-divider" style="margin-top:18px;"></div>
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
