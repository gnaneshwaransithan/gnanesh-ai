import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { sanitizePdfText } from './candidateReportPdfService.js';

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN_X = 40;
const MARGIN_TOP = 50;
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

// Cybersecurity Branding Palette (dark accents on clean readable white pages)
const C = Object.freeze({
  indigo: rgb(0.106, 0.078, 0.392),      // #1B1464
  navy: rgb(0.180, 0.192, 0.573),        // #2E3192
  purple: rgb(0.400, 0.176, 0.569),      // #662D91
  violet: rgb(0.541, 0.169, 0.886),      // #8A2BE2
  cyan: rgb(0.000, 0.824, 1.000),        // #00D2FF
  teal: rgb(0.051, 0.580, 0.533),        // #0D9488
  white: rgb(1, 1, 1),
  bgSoft: rgb(0.969, 0.976, 0.992),      // #F7F9FD
  hdrBg: rgb(0.937, 0.945, 0.980),       // #EFF1FA
  border: rgb(0.863, 0.878, 0.933),      // #DCE0EE
  ink: rgb(0.071, 0.086, 0.180),         // #12162E
  body: rgb(0.220, 0.255, 0.345),        // #384158
  muted: rgb(0.400, 0.443, 0.545),       // #66718B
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

export function sanitizeSecurityReportFilename(hostname) {
  const clean = String(hostname || 'website')
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `${clean || 'website'}-security-audit-report.pdf`;
}

function riskPalette(level) {
  const l = String(level || '').toLowerCase();
  if (l === 'critical') return { fg: C.crit, bg: C.critBg, label: 'CRITICAL RISK' };
  if (l === 'high') return { fg: C.high, bg: C.highBg, label: 'HIGH RISK' };
  if (l === 'medium') return { fg: C.med, bg: C.medBg, label: 'MEDIUM RISK' };
  if (l === 'low') return { fg: C.pass, bg: C.passBg, label: 'LOW RISK' };
  return { fg: C.inc, bg: C.incBg, label: 'INCONCLUSIVE' };
}

function sevPalette(sev, status) {
  if (status === 'passed') return { fg: C.pass, bg: C.passBg, label: 'PASSED' };
  if (status === 'not_checked') return { fg: C.inc, bg: C.incBg, label: 'NOT CHECKED' };
  if (status === 'inconclusive') return { fg: C.inc, bg: C.incBg, label: 'INCONCLUSIVE' };
  const s = String(sev || '').toLowerCase();
  if (s === 'critical') return { fg: C.crit, bg: C.critBg, label: 'CRITICAL' };
  if (s === 'high') return { fg: C.high, bg: C.highBg, label: 'HIGH' };
  if (s === 'medium') return { fg: C.med, bg: C.medBg, label: 'MEDIUM' };
  if (s === 'low') return { fg: C.low, bg: C.lowBg, label: 'LOW' };
  return { fg: C.inc, bg: C.incBg, label: 'INFO' };
}

function drawRoundedRect(page, x, y, w, h, r, color, borderColor = null, borderWidth = 0) {
  const rad = Math.min(r, w / 2, h / 2);
  if (borderColor && borderWidth > 0) {
    drawRoundedRect(page, x - borderWidth, y - borderWidth, w + borderWidth * 2, h + borderWidth * 2, rad + borderWidth, borderColor);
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
  const lines = [];
  for (const para of clean.split('\n')) {
    const trimmed = para.trim();
    if (!trimmed) { lines.push(''); continue; }
    let cur = '';
    for (const word of trimmed.split(/\s+/)) {
      const next = cur ? `${cur} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) <= maxWidth) {
        cur = next;
      } else {
        if (cur) lines.push(cur);
        if (font.widthOfTextAtSize(word, size) > maxWidth) {
          let chunk = '';
          for (const ch of word) {
            if (font.widthOfTextAtSize(chunk + ch, size) > maxWidth && chunk) {
              lines.push(chunk);
              chunk = ch;
            } else {
              chunk += ch;
            }
          }
          cur = chunk;
        } else {
          cur = word;
        }
      }
    }
    if (cur) lines.push(cur);
  }
  return lines;
}

function drawScoreRing(page, cx, cy, r, sw, pct, color) {
  const steps = 72;
  for (let i = 0; i < steps; i += 1) {
    const a1 = Math.PI / 2 - (i / steps) * Math.PI * 2;
    const a2 = Math.PI / 2 - ((i + 1) / steps) * Math.PI * 2;
    page.drawLine({
      start: { x: cx + Math.cos(a1) * r, y: cy + Math.sin(a1) * r },
      end: { x: cx + Math.cos(a2) * r, y: cy + Math.sin(a2) * r },
      thickness: sw,
      color: C.border,
    });
  }
  const active = Math.max(0, Math.round((Math.min(100, Math.max(0, pct)) / 100) * steps));
  for (let i = 0; i < active; i += 1) {
    const a1 = Math.PI / 2 - (i / steps) * Math.PI * 2;
    const a2 = Math.PI / 2 - ((i + 1) / steps) * Math.PI * 2;
    page.drawLine({
      start: { x: cx + Math.cos(a1) * r, y: cy + Math.sin(a1) * r },
      end: { x: cx + Math.cos(a2) * r, y: cy + Math.sin(a2) * r },
      thickness: sw,
      color,
    });
  }
}

export async function generateSecurityReportPdfBuffer(scan) {
  if (!scan || typeof scan !== 'object') {
    const err = new Error('Scan record is required to generate PDF report.');
    err.status = 400;
    throw err;
  }

  const pdfDoc = await PDFDocument.create();
  const host = sanitizePdfText(scan.hostname || 'Website');
  pdfDoc.setTitle(`${host} - AI Security Audit Report`);
  pdfDoc.setAuthor('Gnanesh AI Security Auditor');
  pdfDoc.setSubject(`Passive Security Assessment for ${host}`);

  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  let logoImage = null;
  const logoBytes = loadLogoBytes();
  if (logoBytes) {
    try { logoImage = await pdfDoc.embedJpg(logoBytes); } catch { logoImage = null; }
  }

  const pages = [];
  let page = null;
  let y = PAGE_HEIGHT - MARGIN_TOP;

  const drawTopBrandBar = (target) => {
    // Segmented cybersecurity accent ribbon (#1B1464 -> #2E3192 -> #662D91 -> #8A2BE2 -> #00D2FF)
    const segs = [C.indigo, C.navy, C.purple, C.violet, C.cyan];
    const sw = PAGE_WIDTH / segs.length;
    segs.forEach((col, i) => {
      target.drawRectangle({ x: i * sw, y: PAGE_HEIGHT - 4, width: sw + 0.5, height: 4, color: col });
    });
  };

  const addPage = (withContHeader = true) => {
    page = pdfDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    pages.push(page);
    drawTopBrandBar(page);
    if (withContHeader) {
      if (logoImage) page.drawImage(logoImage, { x: MARGIN_X, y: PAGE_HEIGHT - 32, width: 18, height: 18 });
      page.drawText('Gnanesh ', { x: MARGIN_X + 24, y: PAGE_HEIGHT - 23, size: 10, font: fontBold, color: C.indigo });
      const gw = fontBold.widthOfTextAtSize('Gnanesh ', 10);
      page.drawText('AI', { x: MARGIN_X + 24 + gw, y: PAGE_HEIGHT - 23, size: 10, font: fontBold, color: C.cyan });
      const rhs = sanitizePdfText(`SECURITY AUDIT  |  ${host}`);
      const rw = fontBold.widthOfTextAtSize(rhs, 8);
      page.drawText(rhs, { x: PAGE_WIDTH - MARGIN_X - rw, y: PAGE_HEIGHT - 23, size: 8, font: fontBold, color: C.muted });
      page.drawLine({ start: { x: MARGIN_X, y: PAGE_HEIGHT - 38 }, end: { x: PAGE_WIDTH - MARGIN_X, y: PAGE_HEIGHT - 38 }, thickness: 0.6, color: C.border });
      y = PAGE_HEIGHT - 54;
    } else {
      y = PAGE_HEIGHT - 20;
    }
  };

  const ensureSpace = (needed) => {
    if (y - needed < MARGIN_BOTTOM) addPage(true);
  };

  const drawHeading = (title, minBody = 36) => {
    ensureSpace(28 + minBody);
    page.drawRectangle({ x: MARGIN_X, y: y - 12, width: 3.5, height: 12, color: C.purple });
    page.drawText(sanitizePdfText(title), { x: MARGIN_X + 10, y: y - 10, size: 11.8, font: fontBold, color: C.indigo });
    page.drawLine({ start: { x: MARGIN_X, y: y - 17 }, end: { x: PAGE_WIDTH - MARGIN_X, y: y - 17 }, thickness: 0.7, color: C.border });
    y -= 25;
  };

  // --- PAGE 1 ---
  addPage(false);

  // Header lockup matching Gnanesh AI brand
  const logoSize = 38;
  if (logoImage) {
    page.drawImage(logoImage, { x: MARGIN_X, y: y - logoSize, width: logoSize, height: logoSize });
  }
  page.drawText('Gnanesh ', { x: MARGIN_X + logoSize + 10, y: y - 16, size: 17.5, font: fontBold, color: C.indigo });
  const gw = fontBold.widthOfTextAtSize('Gnanesh ', 17.5);
  page.drawText('AI', { x: MARGIN_X + logoSize + 10 + gw, y: y - 16, size: 17.5, font: fontBold, color: C.cyan });
  page.drawText('THINK  *  CREATE  *  ACHIEVE', { x: MARGIN_X + logoSize + 10, y: y - 29, size: 7.2, font: fontBold, color: C.muted });

  // Right report metadata card
  const mW = 205;
  const mH = 44;
  drawRoundedRect(page, PAGE_WIDTH - MARGIN_X - mW, y - mH, mW, mH, 6, C.bgSoft, C.border, 0.7);
  page.drawText('AI SECURITY AUDIT REPORT', { x: PAGE_WIDTH - MARGIN_X - mW + 10, y: y - 14, size: 8.2, font: fontBold, color: C.navy });
  page.drawText(`Scan ID: ${sanitizePdfText(scan.id || 'N/A').slice(0, 22)}`, { x: PAGE_WIDTH - MARGIN_X - mW + 10, y: y - 27, size: 7.6, font: fontRegular, color: C.body });
  const tsStr = scan.createdAt ? new Date(scan.createdAt).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : 'N/A';
  page.drawText(`Scanned: ${tsStr}`, { x: PAGE_WIDTH - MARGIN_X - mW + 10, y: y - 38, size: 7.6, font: fontRegular, color: C.muted });

  y -= 52;
  page.drawLine({ start: { x: MARGIN_X, y }, end: { x: PAGE_WIDTH - MARGIN_X, y }, thickness: 0.8, color: C.border });
  y -= 14;

  // Website Details & Score Dashboard Card
  const risk = riskPalette(scan.riskLevel);
  const scoreVal = scan.securityScore;
  const cardH = 104;
  drawRoundedRect(page, MARGIN_X, y - cardH, CONTENT_WIDTH, cardH, 8, C.bgSoft, C.border, 0.7);
  page.drawRectangle({ x: MARGIN_X, y: y - cardH + 6, width: 3.5, height: cardH - 12, color: C.navy });

  const rCx = MARGIN_X + 60;
  const rCy = y - cardH / 2;
  const ringColor = scoreVal === null ? C.inc : scoreVal >= 80 ? C.pass : scoreVal >= 60 ? C.med : scoreVal >= 40 ? C.high : C.crit;
  drawScoreRing(page, rCx, rCy, 34, 5.5, scoreVal === null ? 0 : scoreVal, ringColor);
  const scoreLbl = scoreVal === null ? 'N/A' : `${scoreVal}`;
  const slw = fontBold.widthOfTextAtSize(scoreLbl, 21);
  page.drawText(scoreLbl, { x: rCx - slw / 2, y: rCy - 2, size: 21, font: fontBold, color: C.indigo });
  const subLbl = scoreVal === null ? 'UNRATED' : '/ 100';
  const subw = fontBold.widthOfTextAtSize(subLbl, 7.2);
  page.drawText(subLbl, { x: rCx - subw / 2, y: rCy - 14, size: 7.2, font: fontBold, color: C.muted });

  const dx = MARGIN_X + 120;
  page.drawText(host.slice(0, 44), { x: dx, y: y - 24, size: 15.5, font: fontBold, color: C.indigo });
  drawPill(page, risk.label, dx, y - 48, fontBold, 8.2, risk.fg, risk.bg, 8, 16.5);
  const metaLines = [
    `Final URL: ${sanitizePdfText(scan.finalUrl || scan.targetUrl || 'N/A').slice(0, 68)}`,
    `HTTP Status: ${scan.httpStatus ?? 'N/A'}   |   Redirects: ${scan.redirectCount ?? 0}   |   Response: ${scan.responseTimeMs ?? 0} ms${scan.wordpressDetected ? '   |   WordPress Detected' : ''}`,
  ];
  let my = y - 67;
  for (const ml of metaLines) {
    page.drawText(ml, { x: dx, y: my, size: 8.6, font: fontRegular, color: C.body });
    my -= 14;
  }

  y -= cardH + 14;

  // Counters Strip
  const counts = scan.counts || {};
  const boxes = [
    { label: 'CRITICAL', val: counts.critical || 0, fg: C.crit, bg: C.critBg },
    { label: 'HIGH', val: counts.high || 0, fg: C.high, bg: C.highBg },
    { label: 'MEDIUM', val: counts.medium || 0, fg: C.med, bg: C.medBg },
    { label: 'LOW', val: counts.low || 0, fg: C.low, bg: C.lowBg },
    { label: 'PASSED', val: counts.passed || 0, fg: C.pass, bg: C.passBg },
    { label: 'INCONCL.', val: counts.inconclusive || 0, fg: C.inc, bg: C.incBg },
    { label: 'NOT CHKD', val: counts.not_checked || 0, fg: C.inc, bg: C.incBg },
  ];
  const gap = 6;
  const bw = (CONTENT_WIDTH - gap * (boxes.length - 1)) / boxes.length;
  const bh = 44;
  boxes.forEach((b, i) => {
    const bx = MARGIN_X + i * (bw + gap);
    drawRoundedRect(page, bx, y - bh, bw, bh, 6, b.bg, C.border, 0.5);
    const vs = String(b.val);
    const vw = fontBold.widthOfTextAtSize(vs, 15);
    page.drawText(vs, { x: bx + (bw - vw) / 2, y: y - 22, size: 15, font: fontBold, color: b.fg });
    const lw = fontBold.widthOfTextAtSize(b.label, 6.2);
    page.drawText(b.label, { x: bx + (bw - lw) / 2, y: y - 36, size: 6.2, font: fontBold, color: C.muted });
  });
  y -= bh + 16;

  // AI Security Summary (when available)
  if (scan.aiSummary?.executiveSummary) {
    drawHeading('AI Security Summary', 42);
    const sumLines = wrapLines(scan.aiSummary.executiveSummary, fontRegular, 9.2, CONTENT_WIDTH - 24);
    const sh = sumLines.length * 13 + 18;
    ensureSpace(sh + 8);
    drawRoundedRect(page, MARGIN_X, y - sh, CONTENT_WIDTH, sh, 6, C.hdrBg, C.border, 0.6);
    let sy = y - 15;
    for (const ln of sumLines) {
      page.drawText(ln, { x: MARGIN_X + 12, y: sy, size: 9.2, font: fontRegular, color: C.ink });
      sy -= 13;
    }
    y -= sh + 10;

    if (Array.isArray(scan.aiSummary.priorityFixes) && scan.aiSummary.priorityFixes.length > 0) {
      for (const fix of scan.aiSummary.priorityFixes.slice(0, 5)) {
        const fl = wrapLines(`- ${fix}`, fontRegular, 8.7, CONTENT_WIDTH - 14);
        ensureSpace(fl.length * 12 + 4);
        for (const ln of fl) {
          page.drawText(ln, { x: MARGIN_X + 8, y: y - 8, size: 8.7, font: fontRegular, color: C.body });
          y -= 12;
        }
        y -= 2;
      }
      y -= 8;
    }
  }

  // Scoring Methodology
  drawHeading('Scoring Methodology', 28);
  const methText =
    scan.scoring?.methodology?.note ||
    'Starts at 100 points and deducts for failed findings: Critical (-25), High (-15), Medium (-7), Low (-3). Unchecked or inconclusive checks are never treated as passed.';
  for (const ln of wrapLines(methText, fontRegular, 8.4, CONTENT_WIDTH)) {
    ensureSpace(12);
    page.drawText(ln, { x: MARGIN_X, y: y - 8, size: 8.4, font: fontRegular, color: C.muted });
    y -= 11.8;
  }
  y -= 12;

  // Detailed Findings & Check Results
  drawHeading('Detailed Security Checks & Findings', 60);
  const findings = Array.isArray(scan.findings) ? scan.findings : [];
  if (findings.length === 0) {
    page.drawText('No check findings recorded.', { x: MARGIN_X, y: y - 10, size: 9.2, font: fontRegular, color: C.muted });
    y -= 20;
  } else {
    for (const f of findings) {
      const sp = sevPalette(f.severity, f.status);
      const tLines = wrapLines(f.title || 'Check', fontBold, 9.2, CONTENT_WIDTH - 102);
      const eLines = f.evidence ? wrapLines(`Evidence: ${f.evidence}`, fontRegular, 8.1, CONTENT_WIDTH - 24) : [];
      const xLines = f.explanation ? wrapLines(`Details: ${f.explanation}`, fontRegular, 8.1, CONTENT_WIDTH - 24) : [];
      const rLines = f.recommendation ? wrapLines(`Fix: ${f.recommendation}`, fontBold, 8.1, CONTENT_WIDTH - 24) : [];
      const totalH = 14 + tLines.length * 12 + (eLines.length + xLines.length + rLines.length) * 10.8 + 10;
      const maxPageBodyH = PAGE_HEIGHT - MARGIN_TOP - MARGIN_BOTTOM - 24;
      ensureSpace(Math.min(totalH + 6, maxPageBodyH));

      drawRoundedRect(page, MARGIN_X, y - totalH, CONTENT_WIDTH, totalH, 6, C.white, C.border, 0.55);
      page.drawRectangle({ x: MARGIN_X, y: y - totalH + 3, width: 2.8, height: totalH - 6, color: sp.fg });
      drawPill(page, sp.label, PAGE_WIDTH - MARGIN_X - fontBold.widthOfTextAtSize(sp.label, 6.8) - 22, y - 20, fontBold, 6.8, sp.fg, sp.bg, 6, 13.5);

      let fy = y - 15;
      for (const ln of tLines) {
        page.drawText(ln, { x: MARGIN_X + 12, y: fy, size: 9.2, font: fontBold, color: C.ink });
        fy -= 12;
      }
      fy -= 2;
      for (const ln of eLines) {
        page.drawText(ln, { x: MARGIN_X + 12, y: fy, size: 8.1, font: fontRegular, color: C.muted });
        fy -= 10.8;
      }
      for (const ln of xLines) {
        page.drawText(ln, { x: MARGIN_X + 12, y: fy, size: 8.1, font: fontRegular, color: C.body });
        fy -= 10.8;
      }
      for (const ln of rLines) {
        page.drawText(ln, { x: MARGIN_X + 12, y: fy, size: 8.1, font: fontBold, color: C.navy });
        fy -= 10.8;
      }
      y -= totalH + 7;
    }
  }

  // Scan Limitations
  y -= 6;
  drawHeading('Scan Limitations', 36);
  const lims = Array.isArray(scan.limitations) ? scan.limitations : [];
  for (const l of lims) {
    for (const ln of wrapLines(`- ${l}`, fontRegular, 8.2, CONTENT_WIDTH - 10)) {
      ensureSpace(12);
      page.drawText(ln, { x: MARGIN_X + 6, y: y - 8, size: 8.2, font: fontRegular, color: C.muted });
      y -= 11.4;
    }
    y -= 2;
  }

  // Footer on all pages
  const totalPages = pages.length;
  for (let i = 0; i < totalPages; i += 1) {
    const p = pages[i];
    p.drawLine({ start: { x: MARGIN_X, y: 34 }, end: { x: PAGE_WIDTH - MARGIN_X, y: 34 }, thickness: 0.6, color: C.border });
    p.drawText(sanitizePdfText(`Gnanesh AI Security Auditor  |  ${host}  |  Passive Read-Only Assessment`), {
      x: MARGIN_X,
      y: 18,
      size: 7.8,
      font: fontRegular,
      color: C.muted,
    });
    const pt = `Page ${i + 1} of ${totalPages}`;
    const ptw = fontBold.widthOfTextAtSize(pt, 8.2);
    p.drawText(pt, { x: PAGE_WIDTH - MARGIN_X - ptw, y: 18, size: 8.2, font: fontBold, color: C.indigo });
  }

  const saved = await pdfDoc.save();
  return Buffer.from(saved);
}
