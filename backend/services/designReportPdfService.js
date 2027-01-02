import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { sanitizePdfText } from './candidateReportPdfService.js';

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN_X = 40;
const MARGIN_TOP = 52;
const MARGIN_BOTTOM = 48;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOGO_PATHS = [
  path.resolve(__dirname, '../../frontend/public/gnanesh-icon.jpg'),
  path.resolve(__dirname, '../../frontend/dist/gnanesh-icon.jpg'),
];

let cachedLogo = undefined;
function loadLogoBytes() {
  if (cachedLogo !== undefined) return cachedLogo;
  for (const p of LOGO_PATHS) {
    try {
      if (fs.existsSync(p)) {
        cachedLogo = fs.readFileSync(p);
        return cachedLogo;
      }
    } catch {
      // ignore
    }
  }
  cachedLogo = null;
  return null;
}

const C = Object.freeze({
  indigo: rgb(0.106, 0.078, 0.392),   // #1B1464
  navy: rgb(0.180, 0.192, 0.573),     // #2E3192
  purple: rgb(0.400, 0.176, 0.569),   // #662D91
  violet: rgb(0.541, 0.169, 0.886),   // #8A2BE2
  cyan: rgb(0.000, 0.824, 1.000),     // #00D2FF
  teal: rgb(0.051, 0.580, 0.533),     // #0D9488
  white: rgb(1, 1, 1),
  bgSoft: rgb(0.969, 0.976, 0.992),
  hdrBg: rgb(0.937, 0.945, 0.980),
  border: rgb(0.863, 0.878, 0.933),
  ink: rgb(0.071, 0.086, 0.180),
  body: rgb(0.220, 0.255, 0.345),
  muted: rgb(0.400, 0.443, 0.545),
  crit: rgb(0.725, 0.110, 0.110),
  critBg: rgb(0.996, 0.937, 0.937),
  high: rgb(0.761, 0.255, 0.047),
  highBg: rgb(1.000, 0.953, 0.910),
  med: rgb(0.631, 0.384, 0.027),
  medBg: rgb(0.996, 0.976, 0.902),
  low: rgb(0.180, 0.192, 0.573),
  lowBg: rgb(0.933, 0.945, 0.992),
  pass: rgb(0.024, 0.471, 0.341),
  passBg: rgb(0.922, 0.988, 0.961),
  inc: rgb(0.365, 0.404, 0.486),
  incBg: rgb(0.945, 0.953, 0.969),
});

export function buildDesignPdfFilename(auditedAt = null) {
  const d = auditedAt ? new Date(auditedAt) : new Date();
  const isoDate = Number.isNaN(d.getTime())
    ? new Date().toISOString().slice(0, 10)
    : d.toISOString().slice(0, 10);
  return `GnaneshAI-Website-Audit-Report-${isoDate}.pdf`;
}

function sevStyle(sev) {
  const s = String(sev || '').toLowerCase();
  if (s === 'critical') return { fg: C.crit, bg: C.critBg, label: 'CRITICAL' };
  if (s === 'high') return { fg: C.high, bg: C.highBg, label: 'HIGH' };
  if (s === 'medium') return { fg: C.med, bg: C.medBg, label: 'MEDIUM' };
  return { fg: C.low, bg: C.lowBg, label: 'LOW' };
}

function drawRoundedRect(page, x, y, w, h, r, color, borderColor = null, borderWidth = 0) {
  const rad = Math.min(r, w / 2, h / 2);
  if (borderColor && borderWidth > 0) {
    drawRoundedRect(
      page,
      x - borderWidth,
      y - borderWidth,
      w + borderWidth * 2,
      h + borderWidth * 2,
      rad + borderWidth,
      borderColor
    );
  }
  page.drawRectangle({ x: x + rad, y, width: Math.max(0, w - rad * 2), height: h, color });
  page.drawRectangle({ x, y: y + rad, width: w, height: Math.max(0, h - rad * 2), color });
  page.drawCircle({ x: x + rad, y: y + rad, size: rad, color });
  page.drawCircle({ x: x + w - rad, y: y + rad, size: rad, color });
  page.drawCircle({ x: x + rad, y: y + h - rad, size: rad, color });
  page.drawCircle({ x: x + w - rad, y: y + h - rad, size: rad, color });
}

function drawPill(page, text, x, yBottom, font, size, fg, bg, padX = 7, height = 15) {
  const clean = sanitizePdfText(text);
  const w = font.widthOfTextAtSize(clean, size) + padX * 2;
  drawRoundedRect(page, x, yBottom, w, height, height / 2, bg);
  page.drawText(clean, { x: x + padX, y: yBottom + (height - size) / 2 + 1, size, font, color: fg });
  return w;
}

function wrapLines(text, font, size, maxWidth) {
  const clean = sanitizePdfText(text);
  if (!clean.trim()) return [];
  const paragraphs = clean.split(/\r?\n/);
  const lines = [];
  for (const para of paragraphs) {
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines.push('');
      continue;
    }
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        if (font.widthOfTextAtSize(word, size) <= maxWidth) {
          current = word;
        } else {
          let chunk = '';
          for (const ch of word) {
            if (font.widthOfTextAtSize(chunk + ch, size) <= maxWidth) chunk += ch;
            else {
              if (chunk) lines.push(chunk);
              chunk = ch;
            }
          }
          current = chunk;
        }
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

export async function generateDesignReportPdfBuffer(report, aiFixes = {}) {
  const doc = await PDFDocument.create();
  const fontReg = await doc.embedFont(StandardFonts.Helvetica);
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const fontMono = await doc.embedFont(StandardFonts.Courier);

  let logoImage = null;
  const logoBytes = loadLogoBytes();
  if (logoBytes) {
    try {
      logoImage = await doc.embedJpg(logoBytes);
    } catch {
      logoImage = null;
    }
  }

  const pages = [];
  let page = null;
  let y = 0;

  const newPage = (withHeader = true) => {
    page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    pages.push(page);
    if (withHeader) {
      page.drawRectangle({ x: 0, y: PAGE_HEIGHT - 28, width: PAGE_WIDTH, height: 28, color: C.indigo });
      page.drawRectangle({ x: 0, y: PAGE_HEIGHT - 30, width: PAGE_WIDTH, height: 2, color: C.cyan });
      page.drawText(
        sanitizePdfText(`GNANESH AI — WEBSITE DESIGN INSPECTOR  |  ${report.origin || report.targetUrl || ''}`),
        { x: MARGIN_X, y: PAGE_HEIGHT - 19, size: 8.5, font: fontBold, color: C.white }
      );
      y = PAGE_HEIGHT - MARGIN_TOP;
    } else {
      y = PAGE_HEIGHT - 36;
    }
    return page;
  };

  const ensureSpace = (neededHeight) => {
    if (!page || y - neededHeight < MARGIN_BOTTOM) {
      newPage(true);
    }
  };

  const drawSectionHeading = (title, accent = C.navy) => {
    ensureSpace(34);
    page.drawRectangle({ x: MARGIN_X, y: y - 16, width: 4, height: 16, color: accent });
    page.drawText(sanitizePdfText(title), {
      x: MARGIN_X + 10,
      y: y - 13,
      size: 13,
      font: fontBold,
      color: C.indigo,
    });
    y -= 24;
  };

  const drawWrappedText = (text, { font = fontReg, size = 9.5, color = C.body, x = MARGIN_X, maxWidth = CONTENT_WIDTH, lineGap = 13 } = {}) => {
    const lines = wrapLines(text, font, size, maxWidth);
    for (const line of lines) {
      ensureSpace(lineGap + 4);
      if (line) {
        page.drawText(line, { x, y: y - size, size, font, color });
      }
      y -= lineGap;
    }
  };

  // =========================================================================
  // PAGE 1: EXECUTIVE SUMMARY
  // =========================================================================
  newPage(false);
  drawRoundedRect(page, MARGIN_X, y - 92, CONTENT_WIDTH, 92, 10, C.indigo);
  page.drawRectangle({ x: MARGIN_X, y: y - 92, width: CONTENT_WIDTH, height: 3, color: C.cyan });

  if (logoImage) {
    page.drawImage(logoImage, { x: MARGIN_X + 16, y: y - 64, width: 44, height: 44 });
  }
  const titleX = logoImage ? MARGIN_X + 72 : MARGIN_X + 16;
  page.drawText('GNANESH AI', { x: titleX, y: y - 34, size: 17, font: fontBold, color: C.white });
  page.drawText('WEBSITE DESIGN INSPECTOR — QUALITY AUDIT REPORT', {
    x: titleX,
    y: y - 51,
    size: 9.5,
    font: fontBold,
    color: C.cyan,
  });
  page.drawText(sanitizePdfText(`Target: ${report.targetUrl || 'N/A'}`), {
    x: titleX,
    y: y - 68,
    size: 9,
    font: fontReg,
    color: C.white,
  });
  page.drawText(
    sanitizePdfText(`Audited: ${report.auditedAt || new Date().toISOString()}  |  Mode: ${report.inspectionMode || 'unknown'}`),
    { x: titleX, y: y - 82, size: 8.5, font: fontReg, color: rgb(0.82, 0.87, 0.98) }
  );
  y -= 110;

  // Scores Grid
  const s = report.scores || {};
  const c = report.counts || {};
  const scoreCards = [
    { label: 'Overall Score', val: typeof s.overall === 'number' ? `${s.overall}/100` : 'N/A', color: C.indigo },
    { label: 'Responsive (30%)', val: typeof s.responsive === 'number' ? `${s.responsive}/100` : 'N/A', color: C.navy },
    { label: 'Design & A11y (30%)', val: typeof s.consistency === 'number' ? `${s.consistency}/100` : 'Unavailable', color: C.purple },
    { label: 'Functionality (40%)', val: typeof s.functionality === 'number' ? `${s.functionality}/100` : 'N/A', color: C.teal },
  ];
  const cardW = (CONTENT_WIDTH - 24) / 4;
  for (let i = 0; i < scoreCards.length; i += 1) {
    const cx = MARGIN_X + i * (cardW + 8);
    drawRoundedRect(page, cx, y - 66, cardW, 66, 8, C.bgSoft, C.border, 1);
    page.drawText(scoreCards[i].label, { x: cx + 10, y: y - 20, size: 8.5, font: fontBold, color: C.muted });
    page.drawText(scoreCards[i].val, { x: cx + 10, y: y - 46, size: 17, font: fontBold, color: scoreCards[i].color });
  }
  y -= 82;

  // Counts summary bar
  drawRoundedRect(page, MARGIN_X, y - 48, CONTENT_WIDTH, 48, 8, C.hdrBg, C.border, 1);
  page.drawText(
    sanitizePdfText(
      `Unique Issues: ${c.uniqueIssues ?? c.total ?? 0}   |   Total Occurrences: ${c.totalOccurrences ?? c.total ?? 0}   |   Confirmed: ${c.confirmed ?? 0}   |   Likely: ${c.likely ?? 0}   |   Unverified: ${c.unverified ?? 0}`
    ),
    { x: MARGIN_X + 12, y: y - 20, size: 9, font: fontBold, color: C.ink }
  );
  page.drawText(
    sanitizePdfText(
      `Pages Inspected: ${report.pages?.length || 0}   |   Failed Pages: ${report.failedPages?.length || 0}   |   Severity: Critical ${c.critical || 0}, High ${c.high || 0}, Medium ${c.medium || 0}, Low ${c.low || 0}`
    ),
    { x: MARGIN_X + 12, y: y - 36, size: 8.5, font: fontReg, color: C.body }
  );
  y -= 66;

  drawSectionHeading('Executive Summary', C.violet);
  const cov = report.coverage || {};
  drawWrappedText(
    `This report presents the automated Website Design Inspector findings for ${report.origin || report.targetUrl}. Overall Grade: ${s.grade || 'N/A'} (${typeof s.overall === 'number' ? `${s.overall}/100` : 'N/A'}). Duplicate findings across viewports and pages have been grouped into ${c.uniqueIssues ?? c.total ?? 0} unique root-cause issues (${c.totalOccurrences ?? c.total ?? 0} total occurrences).`
  );
  if (cov.totalDiscovered) {
    drawWrappedText(
      `Page Coverage: Discovered ${cov.totalDiscovered} | Analysed ${cov.analysedCount ?? report.pages?.length ?? 0} | Failed ${cov.failedCount ?? report.failedPages?.length ?? 0} | Not Yet Analysed ${cov.notYetAnalysedCount ?? 0}${cov.completeCoverage === false ? ' (Partial website coverage — not all pages inspected)' : ''}`,
      { font: fontBold, size: 8.8, color: C.navy }
    );
  }
  y -= 4;
  drawWrappedText(report.simulatedNote || '', { color: C.muted, size: 8.8 });

  // =========================================================================
  // PAGE 2: AUDIT OVERVIEW, 8-CATEGORY SCORES & PAGE-WISE DASHBOARD
  // =========================================================================
  newPage(true);
  drawSectionHeading('Audit Overview & 8-Category Scoring System', C.navy);
  drawWrappedText(
    s.methodology?.formula ||
      'Evidence-based scoring across 8 design categories using unique confirmed issues only.'
  );
  y -= 4;

  if (s.categories && Object.keys(s.categories).length > 0) {
    for (const cat of Object.values(s.categories)) {
      const catScoreText = typeof cat.score === 'number' ? `${cat.score}/100 (${cat.weightedPoints}/${cat.weight} pts)` : 'Unavailable';
      drawWrappedText(`• ${cat.label} (Weight ${cat.weight}%): ${catScoreText} — ${cat.issueCount || 0} issue(s)`, { size: 9 });
    }
    y -= 6;
  } else {
    drawSectionHeading('Category Breakdown', C.purple);
    drawWrappedText(`• Responsive Issues: ${c.responsive || 0} unique grouped finding(s)`);
    drawWrappedText(`• Design Consistency & Accessibility Issues: ${c.consistency || 0} unique grouped finding(s)`);
    drawWrappedText(`• Functionality & Network Issues: ${c.functionality || 0} unique grouped finding(s)`);
    y -= 6;
  }

  if (report.coverage || report.reconciliation) {
    const cov = report.coverage || {};
    const rec = report.reconciliation || {};
    drawSectionHeading('Page Pipeline Reconciliation', C.indigo);
    drawWrappedText(
      `Discovered: ${rec.discoveredCount ?? cov.totalDiscovered ?? 0}  |  Selected: ${rec.acceptedSelectedCount ?? cov.totalSelected ?? 0}  |  Analysed: ${rec.analysedCount ?? cov.analysedCount ?? 0}  |  Failed: ${rec.failedCount ?? cov.failedCount ?? 0}  |  Pending: ${rec.pendingCount ?? cov.pendingSelectedCount ?? 0}  |  Excluded: ${cov.excludedCount ?? 0}`,
      { font: fontBold, size: 8.8 }
    );
    y -= 6;
  }

  if (report.performance) {
    const perf = report.performance;
    const ps = perf.summary || {};
    const fmt = (v, unit = 'ms') => (typeof v === 'number' ? `${v}${unit}` : 'Not Measured');
    drawSectionHeading('Performance & Speed Analysis (Lab Simulated)', C.purple);
    if (!perf.available) {
      drawWrappedText('Performance metrics were not measured (browser rendering unavailable or historical audit).', { size: 8.8, color: C.muted });
    } else {
      drawWrappedText(
        `Pages Measured: ${ps.pagesMeasured ?? 0}  |  Avg Load: ${fmt(ps.avgLoadTimeMs)}  |  Avg LCP: ${fmt(ps.avgLcpMs)}  |  Avg FCP: ${fmt(ps.avgFcpMs)}  |  Avg TTFB: ${fmt(ps.avgTtfbMs)}  |  Avg CLS: ${fmt(ps.avgCls, '')}  |  Avg INP: ${fmt(ps.avgInpMs)}`,
        { font: fontBold, size: 8.6 }
      );
      if (perf.desktopSummary && perf.mobileSummary) {
        drawWrappedText(
          `Desktop vs Mobile — Desktop Load: ${fmt(perf.desktopSummary.loadTimeMs)} (LCP ${fmt(perf.desktopSummary.lcpMs)}) | Mobile Load: ${fmt(perf.mobileSummary.loadTimeMs)} (LCP ${fmt(perf.mobileSummary.lcpMs)})`,
          { size: 8.5 }
        );
      }
      if (Array.isArray(perf.bottlenecks) && perf.bottlenecks.length > 0) {
        drawWrappedText(`Top Resource Bottlenecks (${perf.bottlenecks.length}):`, { font: fontBold, size: 8.6 });
        for (const b of perf.bottlenecks.slice(0, 8)) {
          drawWrappedText(`• [${String(b.priority || 'medium').toUpperCase()}] ${b.title} (${b.measured}) — ${b.resourceUrl}`, { size: 8.3 });
        }
      }
    }
    y -= 6;
  }

  if (Array.isArray(report.pageScores) && report.pageScores.length > 0) {
    drawSectionHeading(`Page-Wise Design Scores (${report.pageScores.length} Pages)`, C.purple);
    const maxPageScores = 500;
    for (const ps of report.pageScores.slice(0, maxPageScores)) {
      drawWrappedText(
        `• ${ps.pageName || ps.url}${ps.isHomeReference ? ' [Primary Reference]' : ''} — ${ps.score}/100 (${ps.grade}) | Issues: ${ps.issueCount} (Critical: ${ps.criticalCount}, High: ${ps.highCount}) | Sections: ${ps.sectionsCount}`,
        { size: 8.8 }
      );
    }
    if (report.pageScores.length > maxPageScores) {
      drawWrappedText(`(Showing ${maxPageScores} of ${report.pageScores.length} analysed pages in PDF summary.)`, { size: 8.4, color: C.muted });
    }
    y -= 6;
  }

  if (report.crossPageComparison?.comparisons?.length > 0) {
    drawSectionHeading('Cross-Page Design Consistency Report', C.indigo);
    drawWrappedText(
      `Primary Brand Reference: ${report.crossPageComparison.referencePageName || report.crossPageComparison.referencePageUrl}  |  Cross-Page Consistency Score: ${report.crossPageComparison.crossPageScore ?? 'N/A'}/100`,
      { font: fontBold, size: 9 }
    );
    const maxComps = 500;
    for (const comp of report.crossPageComparison.comparisons.slice(0, maxComps)) {
      const diffText = comp.isHomeReference
        ? 'Primary Brand Reference'
        : comp.differences?.length
          ? comp.differences.join('; ')
          : 'Aligned with Home Page design system';
      drawWrappedText(`• ${comp.pageName} (${comp.similarityScore}/100): ${diffText}`, { size: 8.6 });
    }
    if (report.crossPageComparison.comparisons.length > maxComps) {
      drawWrappedText(`(Showing ${maxComps} of ${report.crossPageComparison.comparisons.length} page comparisons.)`, { size: 8.4, color: C.muted });
    }
    y -= 6;
  }

  if (report.techStack?.primaryCms) {
    drawSectionHeading('Detected Technology & CMS Implementation Guide', C.indigo);
    const fw = report.techStack.frameworks?.length ? ` (${report.techStack.frameworks.join(', ')})` : '';
    drawWrappedText(`Stack: ${report.techStack.primaryCms}${fw}`, { font: fontBold, size: 9 });
    drawWrappedText(report.techStack.implementationGuide || '', { size: 8.8 });
    y -= 6;
  }

  if (report.designSystem?.colors) {
    drawSectionHeading('Unified Website Design System (Generated)', C.teal);
    const ds = report.designSystem;
    drawWrappedText(ds.sourceNote || '', { size: 8.5, color: C.muted });
    drawWrappedText(
      `Brand Colours: Primary ${ds.colors.primary} | Secondary ${ds.colors.secondary} | Accent ${ds.colors.accent} | Background ${ds.colors.background} | Text ${ds.colors.textPrimary}`,
      { size: 8.8 }
    );
    drawWrappedText(
      `Typography Scale: Heading "${ds.typography?.headingFont}" | Body "${ds.typography?.bodyFont}" | H1 ${ds.typography?.h1}, H2 ${ds.typography?.h2}, H3 ${ds.typography?.h3}, Body ${ds.typography?.body} (line-height ${ds.typography?.lineHeight})`,
      { size: 8.8 }
    );
    drawWrappedText(
      `Layout & Components: Container ${ds.layout?.containerMaxWidth} | Button Radius ${ds.components?.buttonBorderRadius} | Card Radius ${ds.components?.cardBorderRadius}`,
      { size: 8.8 }
    );
    y -= 6;
  }

  drawSectionHeading('Tested Viewports & Inspected Pages', C.teal);
  const vpText = (report.viewports || []).map((v) => `${v.label} (${v.width}×${v.height})`).join(', ');
  if (vpText) drawWrappedText(`Viewports: ${vpText}`);
  y -= 4;
  for (const p of (report.pages || []).slice(0, 500)) {
    drawWrappedText(
      `• ${p.url} — Mode: ${p.mode}, Viewports checked: ${p.viewportsChecked ?? 0}, Console errors: ${p.consoleErrorsCount ?? 0}, JS exceptions: ${p.jsExceptionsCount ?? 0}`,
      { size: 8.8 }
    );
  }
  if ((report.pages || []).length > 500) {
    drawWrappedText(`(Showing 500 of ${report.pages.length} inspected pages.)`, { size: 8.4, color: C.muted });
  }
  if (report.inferredBaseline?.primaryFonts?.length) {
    y -= 6;
    drawSectionHeading('Inferred Design Baseline (Not Confirmed Brand Standards)', C.indigo);
    drawWrappedText(`Primary Fonts: ${report.inferredBaseline.primaryFonts.join(', ')}`, { size: 9 });
    if (report.inferredBaseline.h1Sizes?.length) {
      drawWrappedText(`H1 Sizes: ${report.inferredBaseline.h1Sizes.join(', ')}`, { size: 9 });
    }
    if (report.inferredBaseline.bodySizes?.length) {
      drawWrappedText(`Body Sizes: ${report.inferredBaseline.bodySizes.join(', ')}`, { size: 9 });
    }
  }

  // =========================================================================
  // DETAILED ISSUE SECTIONS
  // =========================================================================
  const issues = report.issues || [];
  if (issues.length > 0) {
    newPage(true);
    drawSectionHeading(`Detailed Grouped Issues (${issues.length})`, C.indigo);
    for (const issue of issues.slice(0, 120)) {
      ensureSpace(95);
      const sev = sevStyle(issue.severity);
      const pillW = drawPill(page, sev.label, MARGIN_X, y - 15, fontBold, 7.5, sev.fg, sev.bg);
      const catW = drawPill(page, String(issue.category || '').toUpperCase(), MARGIN_X + pillW + 6, y - 15, fontBold, 7.5, C.navy, C.hdrBg);
      drawPill(page, String(issue.verificationStatus || 'verified').toUpperCase(), MARGIN_X + pillW + catW + 12, y - 15, fontBold, 7.5, C.inc, C.incBg);
      y -= 22;

      drawWrappedText(issue.title, { font: fontBold, size: 10.5, color: C.ink });
      drawWrappedText(
        `Affected Pages (${issue.affectedUrls?.length || 1}): ${(issue.affectedUrls || [issue.pageUrl]).slice(0, 4).join(', ')}`,
        { size: 8.5, color: C.muted }
      );
      drawWrappedText(
        `Viewports: ${(issue.affectedViewports || [issue.viewport]).join(', ')}  |  Occurrences: ${issue.occurrenceCount || 1}`,
        { size: 8.5, color: C.muted }
      );
      if (issue.affectedSelectors?.length || issue.selector) {
        drawWrappedText(
          `Selectors: ${(issue.affectedSelectors || [issue.selector]).slice(0, 4).join(', ')}`,
          { font: fontMono, size: 8, color: C.body }
        );
      }
      if (issue.expectedBehavior) {
        drawWrappedText(`Expected: ${issue.expectedBehavior}`, { size: 8.8 });
      }
      drawWrappedText(`Observed: ${issue.observedBehavior}`, { size: 8.8 });
      if (issue.colorFix?.recommendedFgHex) {
        drawWrappedText(
          `Colour Fix: ${issue.colorFix.currentFgHex} -> ${issue.colorFix.recommendedFgHex} on ${issue.colorFix.currentBgHex} (${issue.colorFix.currentRatio}:1 -> ${issue.colorFix.newRatio}:1 WCAG AA)`,
          { font: fontBold, size: 8.5, color: C.purple }
        );
      }
      drawWrappedText(`Explanation: ${issue.explanation}`, { size: 8.8 });
      drawWrappedText(`Recommended Fix: ${issue.recommendation}`, { font: fontBold, size: 8.8, color: C.navy });
      if (issue.expectedScoreImpact) {
        drawWrappedText(`Expected Improvement: ${issue.expectedScoreImpact}`, { size: 8.4, color: C.pass });
      }

      const aiFix = aiFixes?.[issue.id];
      const codeBlock = aiFix?.recommendedCode || aiFix?.afterCode || issue.cssSnippet;
      if (codeBlock) {
        drawWrappedText('Suggested Scoped CSS Fix (Proposed):', { font: fontBold, size: 8.5, color: C.purple });
        drawWrappedText(codeBlock, { font: fontMono, size: 8, color: C.ink });
      }

      y -= 6;
      ensureSpace(8);
      page.drawLine({ start: { x: MARGIN_X, y }, end: { x: PAGE_WIDTH - MARGIN_X, y }, thickness: 0.5, color: C.border });
      y -= 10;
    }
  }

  // =========================================================================
  // SCREENSHOT EVIDENCE
  // =========================================================================
  const shots = (report.screenshots || []).filter((sh) => sh?.dataUrl).slice(0, 6);
  if (shots.length > 0) {
    newPage(true);
    drawSectionHeading('Simulated Viewport Screenshot Evidence', C.violet);
    for (const sh of shots) {
      try {
        const b64 = String(sh.dataUrl).split(',')[1];
        if (!b64) continue;
        const bytes = Buffer.from(b64, 'base64');
        const img = sh.dataUrl.includes('image/png') ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
        const maxW = CONTENT_WIDTH;
        const maxH = 220;
        const scale = Math.min(maxW / img.width, maxH / img.height, 1);
        const drawW = img.width * scale;
        const drawH = img.height * scale;
        ensureSpace(drawH + 34);
        drawWrappedText(`${sh.viewportLabel} — ${sh.pageUrl} (Simulated viewport)`, { font: fontBold, size: 9, color: C.navy });
        page.drawImage(img, { x: MARGIN_X, y: y - drawH, width: drawW, height: drawH });
        y -= drawH + 14;
      } catch {
        // skip unreadable screenshot
      }
    }
  }

  // =========================================================================
  // FINAL SUMMARY
  // =========================================================================
  newPage(true);
  drawSectionHeading('Final Summary & Priority Action Plan', C.indigo);
  const topPriority = issues.filter((i) => i.verificationStatus === 'verified').slice(0, 6);
  if (topPriority.length === 0) {
    drawWrappedText('No confirmed failures were detected in the evaluated categories.');
  } else {
    drawWrappedText('Recommended fixing order (highest severity & impact first):', { font: fontBold });
    topPriority.forEach((it, idx) => {
      drawWrappedText(`${idx + 1}. [${String(it.severity).toUpperCase()}] ${it.title} — ${it.recommendation}`, { size: 9 });
    });
  }

  if (report.unavailableChecks?.length || report.unverifiedChecks?.length) {
    y -= 8;
    drawSectionHeading('Unverified & Manual Testing Requirements', C.teal);
    for (const u of report.unavailableChecks || []) {
      drawWrappedText(`• Unavailable: ${u}`, { size: 8.8 });
    }
    for (const u of report.unverifiedChecks || []) {
      drawWrappedText(`• ${u}`, { size: 8.8 });
    }
  }

  // Stamp running footers with exact page numbers
  const totalPages = pages.length;
  for (let i = 0; i < totalPages; i += 1) {
    const p = pages[i];
    p.drawLine({ start: { x: MARGIN_X, y: 32 }, end: { x: PAGE_WIDTH - MARGIN_X, y: 32 }, thickness: 0.6, color: C.border });
    p.drawText('Gnanesh AI • Website Design Inspector • Passive Quality Audit', {
      x: MARGIN_X,
      y: 20,
      size: 8,
      font: fontReg,
      color: C.muted,
    });
    const pgText = `Page ${i + 1} of ${totalPages}`;
    const pgW = fontBold.widthOfTextAtSize(pgText, 8);
    p.drawText(pgText, { x: PAGE_WIDTH - MARGIN_X - pgW, y: 20, size: 8, font: fontBold, color: C.navy });
  }

  const bytes = await doc.save();
  return Buffer.from(bytes);
}
