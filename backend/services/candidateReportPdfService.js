import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument, StandardFonts, rgb, pushGraphicsState, popGraphicsState, moveTo, lineTo, appendBezierCurve, closePath, clip, endPath } from 'pdf-lib';

// A4 Portrait (72 pt/in)
const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN_X = 44;
const MARGIN_TOP = 52;
const MARGIN_BOTTOM = 46;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOGO_CANDIDATE_PATHS = [
  path.resolve(__dirname, '../../frontend/public/gnanesh-icon.jpg'),
  path.resolve(__dirname, '../../frontend/dist/gnanesh-icon.jpg'),
  path.resolve(__dirname, '../assets/gnanesh-icon.jpg'),
];

let cachedLogoBytes = undefined;
function loadBrandLogoBytes() {
  if (cachedLogoBytes !== undefined) return cachedLogoBytes;
  for (const p of LOGO_CANDIDATE_PATHS) {
    try {
      if (fs.existsSync(p)) {
        cachedLogoBytes = fs.readFileSync(p);
        return cachedLogoBytes;
      }
    } catch {
      // ignore and try next candidate
    }
  }
  cachedLogoBytes = null;
  return null;
}

// Clean, Minimal, Executive Light Corporate Palette (Print-Friendly & Restrained)
const C = Object.freeze({
  white: rgb(1, 1, 1),                    // #FFFFFF
  bgSoft: rgb(0.973, 0.980, 0.988),       // #F8FAFC
  tableHdr: rgb(0.945, 0.961, 0.976),     // #F1F5F9
  zebra: rgb(0.988, 0.992, 0.996),        // #FCFDFE
  border: rgb(0.878, 0.902, 0.933),       // #E0E6EE
  borderSoft: rgb(0.925, 0.941, 0.961),   // #ECF0F5
  track: rgb(0.906, 0.925, 0.949),        // #E7ECF2

  ink: rgb(0.059, 0.090, 0.165),          // #0F172A
  body: rgb(0.200, 0.255, 0.333),         // #334155
  muted: rgb(0.392, 0.455, 0.545),        // #64748B
  subtle: rgb(0.545, 0.600, 0.678),       // #8B99AD

  // Brand sidebar exact cyan for "AI" suffix (.brand-title-ai)
  brandCyan: rgb(0.000, 0.824, 1.000),    // #00D2FF

  // Single restrained professional blue accent
  primary: rgb(0.145, 0.388, 0.922),      // #2563EB
  primaryDark: rgb(0.118, 0.227, 0.541),  // #1E3A8A
  primarySoft: rgb(0.945, 0.969, 1.000),  // #F1F7FF
  primaryBorder: rgb(0.784, 0.871, 0.992),// #C8DEFD

  // Muted semantic accents (used sparingly on status pills & score bars only)
  green: rgb(0.043, 0.420, 0.310),        // #0B6B4F
  greenBar: rgb(0.086, 0.639, 0.451),     // #16A373
  greenSoft: rgb(0.933, 0.980, 0.961),    // #EEFAF5

  amber: rgb(0.588, 0.302, 0.047),        // #964D0C
  amberBar: rgb(0.851, 0.541, 0.094),     // #D98A18
  amberSoft: rgb(0.992, 0.969, 0.922),    // #FDF7EB
  amberBorder: rgb(0.933, 0.878, 0.761),  // #EEE0C2

  red: rgb(0.659, 0.149, 0.149),          // #A82626
  redBar: rgb(0.824, 0.227, 0.227),       // #D23A3A
  redSoft: rgb(0.992, 0.949, 0.949),      // #FDF2F2
  redBorder: rgb(0.949, 0.824, 0.824),    // #F2D2D2
});

function drawRoundedLogoImage(targetPage, image, x, y, size, radius) {
  const r = Math.min(radius, size / 2);
  const k = 0.5522847498 * r;
  // Subtle rounded border behind clipped icon (matches .brand-logo-img border)
  drawRoundedRect(targetPage, x - 0.7, y - 0.7, size + 1.4, size + 1.4, r + 0.7, C.border);
  targetPage.pushOperators(
    pushGraphicsState(),
    moveTo(x + r, y),
    lineTo(x + size - r, y),
    appendBezierCurve(x + size - r + k, y, x + size, y + r - k, x + size, y + r),
    lineTo(x + size, y + size - r),
    appendBezierCurve(x + size, y + size - r + k, x + size - r + k, y + size, x + size - r, y + size),
    lineTo(x + r, y + size),
    appendBezierCurve(x + r - k, y + size, x, y + size - r + k, x, y + size - r),
    lineTo(x, y + r),
    appendBezierCurve(x, y + r - k, x + r - k, y, x + r, y),
    closePath(),
    clip(),
    endPath()
  );
  if (image) {
    targetPage.drawImage(image, { x, y, width: size, height: size });
  } else {
    targetPage.drawRectangle({ x, y, width: size, height: size, color: C.bgSoft });
    drawVectorLogoFallback(targetPage, x + 2, y + 2, size - 4);
  }
  targetPage.pushOperators(popGraphicsState());
}

function drawSpacedUppercase(targetPage, text, x, y, size, font, color, tracking = 0.45) {
  let cursor = x;
  for (const ch of text) {
    targetPage.drawText(ch, { x: cursor, y, size, font, color });
    cursor += font.widthOfTextAtSize(ch, size) + tracking;
  }
  return cursor;
}

function drawBrandLockup(targetPage, logoImage, x, yBottom, fontBold, { logoSize = 38, titleSize = 16.5, taglineSize = 7.4, showTagline = true } = {}) {
  const radius = Math.round(logoSize * (11 / 38) * 10) / 10;
  drawRoundedLogoImage(targetPage, logoImage, x, yBottom, logoSize, radius);

  const tx = x + logoSize + 10;
  const titleY = showTagline ? yBottom + logoSize * 0.56 : yBottom + (logoSize - titleSize) / 2 + 2.5;
  const gText = 'Gnanesh ';
  targetPage.drawText(gText, { x: tx, y: titleY, size: titleSize, font: fontBold, color: C.ink });
  const aiX = tx + fontBold.widthOfTextAtSize(gText, titleSize);
  targetPage.drawText('AI', { x: aiX, y: titleY, size: titleSize, font: fontBold, color: C.brandCyan });

  if (showTagline) {
    const tagY = yBottom + logoSize * 0.22;
    const parts = ['THINK', 'CREATE', 'ACHIEVE'];
    let cx = tx;
    for (let i = 0; i < parts.length; i += 1) {
      cx = drawSpacedUppercase(targetPage, parts[i], cx, tagY, taglineSize, fontBold, C.muted, 0.45);
      if (i < parts.length - 1) {
        cx += 3.5;
        targetPage.drawCircle({ x: cx, y: tagY + taglineSize * 0.36, size: 1.05, color: C.muted });
        cx += 4.5;
      }
    }
  }
}

function drawRoundedRect(targetPage, x, y, width, height, radius, color, { borderColor = null, borderWidth = 0 } = {}) {
  const r = Math.min(radius, width / 2, height / 2);
  if (borderColor && borderWidth > 0) {
    const b = borderWidth;
    drawRoundedRect(targetPage, x - b, y - b, width + b * 2, height + b * 2, r + b, borderColor);
  }
  targetPage.drawRectangle({ x: x + r, y, width: Math.max(0, width - r * 2), height, color });
  targetPage.drawRectangle({ x, y: y + r, width, height: Math.max(0, height - r * 2), color });
  targetPage.drawCircle({ x: x + r, y: y + r, size: r, color });
  targetPage.drawCircle({ x: x + width - r, y: y + r, size: r, color });
  targetPage.drawCircle({ x: x + r, y: y + height - r, size: r, color });
  targetPage.drawCircle({ x: x + width - r, y: y + height - r, size: r, color });
}

function drawPill(targetPage, label, x, yBottom, font, fontSize, fg, bg, { padX = 8, height = 16, radius = null, borderColor = null } = {}) {
  const clean = sanitizePdfText(label);
  const w = font.widthOfTextAtSize(clean, fontSize) + padX * 2;
  drawRoundedRect(targetPage, x, yBottom, w, height, radius ?? height / 2, bg, {
    borderColor,
    borderWidth: borderColor ? 0.5 : 0,
  });
  targetPage.drawText(clean, {
    x: x + padX,
    y: yBottom + (height - fontSize) / 2 + 1,
    size: fontSize,
    font,
    color: fg,
  });
  return w;
}

function drawCleanScoreRing(targetPage, cx, cy, radius, strokeWidth, pct, color) {
  const steps = 80;
  for (let i = 0; i < steps; i += 1) {
    const a1 = Math.PI / 2 - (i / steps) * Math.PI * 2;
    const a2 = Math.PI / 2 - ((i + 1) / steps) * Math.PI * 2;
    targetPage.drawLine({
      start: { x: cx + Math.cos(a1) * radius, y: cy + Math.sin(a1) * radius },
      end: { x: cx + Math.cos(a2) * radius, y: cy + Math.sin(a2) * radius },
      thickness: strokeWidth,
      color: C.track,
    });
  }
  const active = Math.max(0, Math.round((Math.min(100, Math.max(0, pct)) / 100) * steps));
  for (let i = 0; i < active; i += 1) {
    const a1 = Math.PI / 2 - (i / steps) * Math.PI * 2;
    const a2 = Math.PI / 2 - ((i + 1) / steps) * Math.PI * 2;
    targetPage.drawLine({
      start: { x: cx + Math.cos(a1) * radius, y: cy + Math.sin(a1) * radius },
      end: { x: cx + Math.cos(a2) * radius, y: cy + Math.sin(a2) * radius },
      thickness: strokeWidth,
      color,
    });
  }
}

function drawVectorLogoFallback(targetPage, x, y, size) {
  const cx = x + size / 2;
  const cy = y + size / 2;
  drawCleanScoreRing(targetPage, cx, cy, size * 0.4, 3.2, 85, C.primary);
  targetPage.drawCircle({ x: cx, y: cy, size: size * 0.12, color: C.primary });
}

function drawCheckmark(targetPage, x, y, size, color) {
  targetPage.drawLine({
    start: { x, y: y + size * 0.45 },
    end: { x: x + size * 0.35, y: y + size * 0.08 },
    thickness: 1.5,
    color,
  });
  targetPage.drawLine({
    start: { x: x + size * 0.35, y: y + size * 0.08 },
    end: { x: x + size, y: y + size * 0.9 },
    thickness: 1.5,
    color,
  });
}

function scoreTone(pct) {
  if (pct >= 80) return { fg: C.green, bar: C.greenBar, bg: C.greenSoft };
  if (pct >= 60) return { fg: C.primaryDark, bar: C.primary, bg: C.primarySoft };
  if (pct >= 40) return { fg: C.amber, bar: C.amberBar, bg: C.amberSoft };
  return { fg: C.red, bar: C.redBar, bg: C.redSoft };
}

/**
 * Normalize text so pdf-lib WinAnsi StandardFonts never throw on unsupported
 * Unicode symbols, smart quotes, arrows, or emojis.
 */
export function sanitizePdfText(value) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  text = text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014\u2015]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/[\u2022\u2023\u25E6\u2043\u2219]/g, '*')
    .replace(/[\u2192\u2794]/g, '->')
    .replace(/\u2190/g, '<-')
    .replace(/\u2265/g, '>=')
    .replace(/\u2264/g, '<=')
    .replace(/\u00D7/g, 'x')
    .replace(/\u20B9/g, 'INR ')
    .replace(/\u00A0/g, ' ')
    .replace(/\t/g, '  ');

  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 10 || (code >= 32 && code <= 126) || (code >= 160 && code <= 255)) {
      out += text[i];
    } else if (code >= 0xd800 && code <= 0xdfff) {
      if (code <= 0xdbff && i + 1 < text.length) i += 1;
    } else {
      out += ' ';
    }
  }
  return out;
}

export function sanitizeReportFilename(name) {
  const base = String(name || 'candidate')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `${base || 'candidate'}-evaluation-report.pdf`;
}

function getClassificationMeta(candidate) {
  const errText = String(candidate?.analysisError || '');
  const isFailed = candidate?.status === 'failed';
  const isScannedPdf = isFailed && /scanned or image-only pdf/i.test(errText);
  const isJdMissing =
    isFailed &&
    Boolean(
      candidate?.jobNotConfigured ||
        candidate?.jobId === 'unconfigured' ||
        errText.startsWith('Role Requirements Not Configured') ||
        errText.startsWith('Job Description Not Configured')
    );

  if (isJdMissing) return { label: 'ROLE REQ. MISSING', fg: C.amber, bg: C.amberSoft, bar: C.amberBar, isFailed: true };
  if (isScannedPdf) return { label: 'SCANNED PDF', fg: C.amber, bg: C.amberSoft, bar: C.amberBar, isFailed: true };
  if (isFailed) return { label: 'ANALYSIS FAILED', fg: C.red, bg: C.redSoft, bar: C.redBar, isFailed: true };

  const score = Math.round(Number(candidate?.matchScore) || 0);
  if (score >= 85) return { label: 'EXCELLENT MATCH', fg: C.green, bg: C.greenSoft, bar: C.greenBar, isFailed: false };
  if (score >= 70) return { label: 'STRONG MATCH', fg: C.primaryDark, bg: C.primarySoft, bar: C.primary, isFailed: false };
  if (score >= 50) return { label: 'FURTHER REVIEW', fg: C.amber, bg: C.amberSoft, bar: C.amberBar, isFailed: false };
  return { label: 'NOT SHORTLISTED', fg: C.red, bg: C.redSoft, bar: C.redBar, isFailed: false };
}

function formatSourceLabel(source) {
  const s = String(source || 'manual_pdf').trim().toLowerCase();
  if (s === 'google_sheets' || s === 'google_sheets_sync' || s === 'google_form') return 'Google Form';
  if (s === 'public_form') return 'Public Form';
  return 'Manual Upload';
}

function formatStatusLabel(status) {
  const s = String(status || 'in_review').trim().toLowerCase();
  if (s === 'shortlisted') return 'Shortlisted';
  if (s === 'rejected') return 'Not Shortlisted';
  if (s === 'failed') return 'Analysis Failed';
  return 'In Review';
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (!n) return 'N/A';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDateIso(iso) {
  if (!iso) return 'N/A';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toISOString().slice(0, 10);
}

function formatDateTime(iso) {
  if (!iso) return 'N/A';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${String(d.getUTCDate()).padStart(2, '0')} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${hh}:${mm} UTC`;
}

function wrapTextLines(text, font, fontSize, maxWidth) {
  const clean = sanitizePdfText(text);
  if (!clean.trim()) return [];
  const paragraphs = clean.split('\n');
  const lines = [];

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) {
      lines.push('');
      continue;
    }
    const words = trimmed.split(/\s+/);
    let current = '';

    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        if (font.widthOfTextAtSize(word, fontSize) > maxWidth) {
          let chunk = '';
          for (const ch of word) {
            const next = chunk + ch;
            if (font.widthOfTextAtSize(next, fontSize) > maxWidth && chunk) {
              lines.push(chunk);
              chunk = ch;
            } else {
              chunk = next;
            }
          }
          current = chunk;
        } else {
          current = word;
        }
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

/**
 * Build the complete 100-point rubric score breakdown rows matching the
 * Candidate Detail Page (plus any extra custom keys if supplied).
 */
export function buildRubricRows(candidate) {
  const breakdown = candidate?.scoreBreakdown || {};
  const knownKeys = new Set([
    'skillsScore',
    'experienceScore',
    'depthScore',
    'transferableScore',
    'educationScore',
  ]);

  const rows = [
    {
      key: 'skills',
      label: 'Role-Critical Skills',
      score: Number(breakdown.skillsScore ?? 0) || 0,
      max: 40,
      requirement:
        Array.isArray(candidate?.job?.requiredSkills) && candidate.job.requiredSkills.length > 0
          ? candidate.job.requiredSkills.join(', ')
          : 'Core technical & role skills',
      evidence:
        Array.isArray(candidate?.matchedSkills) && candidate.matchedSkills.length > 0
          ? candidate.matchedSkills.join(', ')
          : 'See resume skills overlap',
    },
    {
      key: 'experience',
      label: 'Hands-on Experience & Projects',
      score: Number(breakdown.experienceScore ?? 0) || 0,
      max: 25,
      requirement:
        candidate?.job?.experienceRequirement || 'Relevant project & production experience',
      evidence: candidate?.experienceLabel || 'Evaluated from resume history',
    },
    {
      key: 'depth',
      label: 'Skills Depth & Evidence',
      score: Number(breakdown.depthScore ?? 0) || 0,
      max: 20,
      requirement: 'Applied problem solving, architecture, and real deliverables',
      evidence:
        (Array.isArray(candidate?.keyStrengths) && candidate.keyStrengths[0]) ||
        candidate?.aiSummary ||
        'Resume project depth',
    },
    {
      key: 'transferable',
      label: 'Related Transferable Skills',
      score: Number(breakdown.transferableScore ?? 0) || 0,
      max: 10,
      requirement: 'Complementary tools, collaboration, and domain familiarity',
      evidence:
        Array.isArray(candidate?.partialSkills) && candidate.partialSkills.length > 0
          ? candidate.partialSkills.join(', ')
          : 'Adjacent skills in resume',
    },
    {
      key: 'education',
      label: 'Qualifications & Certifications',
      score: Number(breakdown.educationScore ?? 0) || 0,
      max: 5,
      requirement: 'Relevant degree or verified technical certifications',
      evidence: candidate?.educationSummary || 'Checked against resume qualifications',
    },
  ];

  for (const [k, v] of Object.entries(breakdown)) {
    if (knownKeys.has(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v)) {
      rows.push({
        key: k,
        label: k.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()),
        score: v,
        max: 10,
        requirement: 'Additional evaluation factor',
        evidence: 'Included in stored AI evaluation payload',
      });
    } else if (v && typeof v === 'object' && typeof v.score === 'number') {
      rows.push({
        key: k,
        label: v.label || k,
        score: v.score,
        max: Number(v.max) || 10,
        requirement: v.requirement || 'Evaluation criterion',
        evidence: v.explanation || v.evidence || 'Evaluated from resume',
      });
    }
  }

  return rows;
}

/**
 * Generate a simple, bright, clean, print-friendly 3-page Candidate Evaluation
 * Report PDF using pdf-lib:
 *   Page 1: Candidate Profile & Score Dashboard
 *   Page 2: Detailed Evaluation & Score Breakdown (auto-paginates when long)
 *   Page 3: Skills, Job Description, Recruiter Notes, Similar Candidates & Final Summary
 */
export async function generateCandidateReportPdfBuffer(candidate, similarCandidates = []) {
  if (!candidate || typeof candidate !== 'object') {
    const err = new Error('Candidate data is required to generate evaluation PDF.');
    err.status = 400;
    throw err;
  }

  const pdfDoc = await PDFDocument.create();
  const displayName = sanitizePdfText(candidate.fullName || 'Candidate');
  const displayRole = sanitizePdfText(
    candidate.appliedPosition || candidate.jobTitle || candidate.job?.title || 'Applicant'
  );
  pdfDoc.setTitle(`${displayName} - Candidate Evaluation Report`);
  pdfDoc.setAuthor('Gnanesh AI Resume Shortlister');
  pdfDoc.setSubject(`AI Evaluation Report for ${displayName} (${displayRole})`);

  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  let logoImage = null;
  const logoBytes = loadBrandLogoBytes();
  if (logoBytes) {
    try {
      logoImage = await pdfDoc.embedJpg(logoBytes);
    } catch {
      logoImage = null;
    }
  }

  const pages = [];
  let page = null;
  let y = PAGE_HEIGHT - MARGIN_TOP;

  const drawContinuationHeader = (targetPage, subtitleTag = 'DETAILED EVALUATION') => {
    targetPage.drawRectangle({ x: 0, y: PAGE_HEIGHT - 2.5, width: PAGE_WIDTH, height: 2.5, color: C.primary });
    drawBrandLockup(targetPage, logoImage, MARGIN_X, PAGE_HEIGHT - 34, fontBold, {
      logoSize: 22,
      titleSize: 10.6,
      taglineSize: 5.5,
      showTagline: true,
    });
    const rightTop = sanitizePdfText(subtitleTag);
    const rtw = fontBold.widthOfTextAtSize(rightTop, 7.6);
    targetPage.drawText(rightTop, {
      x: PAGE_WIDTH - MARGIN_X - rtw,
      y: PAGE_HEIGHT - 19,
      size: 7.6,
      font: fontBold,
      color: C.muted,
    });
    const rightSub = sanitizePdfText(`${displayName}  |  ${displayRole}`);
    const rsw = fontRegular.widthOfTextAtSize(rightSub, 8.6);
    targetPage.drawText(rightSub, {
      x: PAGE_WIDTH - MARGIN_X - rsw,
      y: PAGE_HEIGHT - 31,
      size: 8.6,
      font: fontRegular,
      color: C.ink,
    });
    targetPage.drawLine({
      start: { x: MARGIN_X, y: PAGE_HEIGHT - 41 },
      end: { x: PAGE_WIDTH - MARGIN_X, y: PAGE_HEIGHT - 41 },
      thickness: 0.7,
      color: C.border,
    });
  };

  const addPage = (withContinuationHeader = true, subtitleTag = 'DETAILED EVALUATION') => {
    page = pdfDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    pages.push(page);
    if (withContinuationHeader) {
      drawContinuationHeader(page, subtitleTag);
      y = PAGE_HEIGHT - 56;
    } else {
      y = PAGE_HEIGHT;
    }
    return page;
  };

  const ensureSpace = (neededHeight, subtitleTag = 'DETAILED EVALUATION') => {
    if (y - neededHeight < MARGIN_BOTTOM) {
      addPage(true, subtitleTag);
      return true;
    }
    return false;
  };

  const drawSectionHeading = (title, { minBodySpace = 36, subtitleTag = 'DETAILED EVALUATION' } = {}) => {
    ensureSpace(32 + minBodySpace, subtitleTag);
    y -= 4;
    page.drawRectangle({ x: MARGIN_X, y: y - 13, width: 3, height: 13, color: C.primary });
    const upper = sanitizePdfText(title);
    page.drawText(upper, {
      x: MARGIN_X + 9,
      y: y - 10.5,
      size: 12.0,
      font: fontBold,
      color: C.ink,
    });
    page.drawLine({
      start: { x: MARGIN_X, y: y - 18 },
      end: { x: PAGE_WIDTH - MARGIN_X, y: y - 18 },
      thickness: 0.65,
      color: C.border,
    });
    y -= 26;
  };

  const drawParagraph = (
    text,
    { fontSize = 10.2, lineHeight = 15.2, color = C.body, font = fontRegular, x = MARGIN_X, width = CONTENT_WIDTH, gapAfter = 8, subtitleTag = 'DETAILED EVALUATION' } = {}
  ) => {
    const lines = wrapTextLines(text, font, fontSize, width);
    if (lines.length === 0) return;
    for (const line of lines) {
      ensureSpace(lineHeight + 2, subtitleTag);
      if (line) page.drawText(line, { x, y: y - fontSize, size: fontSize, font, color });
      y -= lineHeight;
    }
    y -= gapAfter;
  };

  const rubricRows = buildRubricRows(candidate);
  const totalScoreSum = rubricRows.reduce((s, r) => s + r.score, 0);
  const totalMaxSum = rubricRows.reduce((s, r) => s + r.max, 0);
  const totalPct = totalMaxSum > 0 ? Math.round((totalScoreSum / totalMaxSum) * 100) : 0;
  const cls = getClassificationMeta(candidate);
  const rawScore = Math.round(Number(candidate.matchScore) || 0);
  const ringPct = cls.isFailed ? 0 : Math.min(100, Math.max(0, rawScore));

  // =========================================================================
  // PAGE 1 — CANDIDATE PROFILE & SCORE DASHBOARD (Clean Light Template)
  // =========================================================================
  addPage(false);

  // Subtle top accent hairline
  page.drawRectangle({ x: 0, y: PAGE_HEIGHT - 3.5, width: PAGE_WIDTH, height: 3.5, color: C.primary });

  // Clean White Header — Exact Sidebar Brand Model ("Gnanesh AI" + "THINK • CREATE • ACHIEVE")
  const headerTop = PAGE_HEIGHT - 20;
  const logoSize = 38;
  drawBrandLockup(page, logoImage, MARGIN_X, headerTop - logoSize - 4, fontBold, {
    logoSize,
    titleSize: 18.5,
    taglineSize: 7.4,
    showTagline: true,
  });

  // Clean right report metadata block
  const metaBoxW = 198;
  const metaBoxH = 48;
  const metaBoxX = PAGE_WIDTH - MARGIN_X - metaBoxW;
  const metaBoxY = headerTop - 46;
  drawRoundedRect(page, metaBoxX, metaBoxY, metaBoxW, metaBoxH, 6, C.bgSoft, {
    borderColor: C.border,
    borderWidth: 0.65,
  });
  const reportTitleStr = 'CANDIDATE EVALUATION REPORT';
  const rTitleW = fontBold.widthOfTextAtSize(reportTitleStr, 7.2);
  page.drawText(reportTitleStr, {
    x: metaBoxX + (metaBoxW - rTitleW) / 2,
    y: metaBoxY + metaBoxH - 12,
    size: 7.2,
    font: fontBold,
    color: C.primaryDark,
  });
  page.drawLine({
    start: { x: metaBoxX + 10, y: metaBoxY + metaBoxH - 16.5 },
    end: { x: metaBoxX + metaBoxW - 10, y: metaBoxY + metaBoxH - 16.5 },
    thickness: 0.5,
    color: C.border,
  });
  const docIdShort = sanitizePdfText(candidate.id || 'N/A').slice(0, 18);
  const topMeta = [
    ['REPORT ID', docIdShort],
    ['DATE', formatDateIso(candidate.analyzedAt || new Date().toISOString())],
  ];
  let tmy = metaBoxY + metaBoxH - 28;
  for (const [lbl, val] of topMeta) {
    page.drawText(lbl, { x: metaBoxX + 10, y: tmy, size: 7.2, font: fontBold, color: C.muted });
    const vw = fontBold.widthOfTextAtSize(val, 8.2);
    page.drawText(val, { x: metaBoxX + metaBoxW - 10 - vw, y: tmy, size: 8.2, font: fontBold, color: C.ink });
    tmy -= 12.5;
  }

  page.drawLine({
    start: { x: MARGIN_X, y: headerTop - 54 },
    end: { x: PAGE_WIDTH - MARGIN_X, y: headerTop - 54 },
    thickness: 0.8,
    color: C.border,
  });

  y = headerTop - 66;

  // Candidate Profile & Contact Block (simple clean card)
  const profileH = 74;
  drawRoundedRect(page, MARGIN_X, y - profileH, CONTENT_WIDTH, profileH, 7, C.white, {
    borderColor: C.border,
    borderWidth: 0.7,
  });
  page.drawRectangle({ x: MARGIN_X, y: y - profileH + 4, width: 3, height: profileH - 8, color: C.primary });

  let nameFontSize = 21;
  if (fontBold.widthOfTextAtSize(displayName, nameFontSize) > CONTENT_WIDTH - 180) nameFontSize = 18;
  page.drawText(displayName, { x: MARGIN_X + 16, y: y - 26, size: nameFontSize, font: fontBold, color: C.ink });
  drawPill(page, displayRole, MARGIN_X + 16, y - 48, fontBold, 9.2, C.primaryDark, C.primarySoft, {
    padX: 10,
    height: 17.5,
    borderColor: C.primaryBorder,
  });
  const contactBits = [
    candidate.email || 'Email not provided',
    candidate.phone || 'Phone not provided',
    candidate.portfolioUrl
      ? `${candidate.portfolioUrlKind === 'linkedin' ? 'LinkedIn: ' : ''}${candidate.portfolioUrl}`
      : null,
  ].filter(Boolean);
  const contactStr = wrapTextLines(contactBits.join('  |  '), fontRegular, 9.0, CONTENT_WIDTH - 34)[0] || '';
  page.drawText(contactStr, { x: MARGIN_X + 16, y: y - 64, size: 9.0, font: fontRegular, color: C.muted });

  const evalTag = candidate.status === 'failed' ? 'Status: Failed' : 'Verified Report';
  const etw = fontBold.widthOfTextAtSize(evalTag, 8.2) + 18;
  drawPill(page, evalTag, PAGE_WIDTH - MARGIN_X - etw - 14, y - 25, fontBold, 8.2, C.muted, C.bgSoft, {
    padX: 9,
    height: 17,
    borderColor: C.border,
  });

  y -= profileH + 10;

  // Overall AI Score & Final Recommendation Card (soft neutral surface)
  const scoreCardH = 100;
  drawRoundedRect(page, MARGIN_X, y - scoreCardH, CONTENT_WIDTH, scoreCardH, 7, C.bgSoft, {
    borderColor: C.border,
    borderWidth: 0.7,
  });

  const ringCx = MARGIN_X + 62;
  const ringCy = y - scoreCardH / 2;
  drawCleanScoreRing(page, ringCx, ringCy, 34, 5.5, ringPct, cls.bar);
  const scoreBig = cls.isFailed ? 'N/A' : `${rawScore}%`;
  const sbw = fontBold.widthOfTextAtSize(scoreBig, 21);
  page.drawText(scoreBig, { x: ringCx - sbw / 2, y: ringCy - 2.5, size: 21, font: fontBold, color: C.ink });
  const ovLbl = 'MATCH SCORE';
  const olw = fontBold.widthOfTextAtSize(ovLbl, 6.4);
  page.drawText(ovLbl, { x: ringCx - olw / 2, y: ringCy - 14, size: 6.4, font: fontBold, color: C.muted });

  page.drawLine({
    start: { x: MARGIN_X + 118, y: y - 16 },
    end: { x: MARGIN_X + 118, y: y - scoreCardH + 16 },
    thickness: 0.65,
    color: C.border,
  });

  const rx = MARGIN_X + 134;
  page.drawText('FINAL RECOMMENDATION & STATUS', {
    x: rx,
    y: y - 21,
    size: 8.2,
    font: fontBold,
    color: C.muted,
  });
  const recW = drawPill(page, cls.label, rx, y - 46, fontBold, 9.2, cls.fg, cls.bg, {
    padX: 10,
    height: 19.5,
  });
  const stW = drawPill(page, `Status: ${formatStatusLabel(candidate.status)}`, rx + recW + 8, y - 46, fontBold, 8.6, C.body, C.white, {
    padX: 9,
    height: 19.5,
    borderColor: C.border,
  });
  if (rx + recW + 8 + stW + 88 < PAGE_WIDTH - MARGIN_X - 8) {
    drawPill(page, formatSourceLabel(candidate.source), rx + recW + stW + 16, y - 46, fontBold, 8.2, C.muted, C.white, {
      padX: 8,
      height: 19.5,
      borderColor: C.border,
    });
  }

  const heroSummary =
    candidate.aiSummary ||
    (cls.isFailed
      ? candidate.analysisError || 'AI analysis could not be completed for this candidate.'
      : 'Evidence-based decision support generated from the 100-point rubric. Final hiring decision remains with the human recruiter.');
  const allHeroLines = wrapTextLines(heroSummary, fontRegular, 9.5, CONTENT_WIDTH - 150);
  const heroLines = allHeroLines.slice(0, 3);
  if (allHeroLines.length > 3 && heroLines.length === 3) {
    let last = heroLines[2].replace(/[,.\s;:-]+$/, '');
    while (last && fontRegular.widthOfTextAtSize(`${last}...`, 9.5) > CONTENT_WIDTH - 150) {
      last = last.replace(/\s+\S+$/, '');
    }
    heroLines[2] = last ? `${last}...` : '...';
  }
  let hy = y - 61;
  for (const hl of heroLines) {
    page.drawText(hl, { x: rx, y: hy, size: 9.5, font: fontRegular, color: C.body });
    hy -= 13.5;
  }

  y -= scoreCardH + 10;

  // Candidate Information (Clean 2-Column Grid)
  drawSectionHeading('Candidate Information', { minBodySpace: 90, subtitleTag: 'PROFILE & DASHBOARD' });
  const metaPairs = [
    ['Full Name', candidate.fullName || 'N/A'],
    ['Applied Role', displayRole],
    ['Email Address', candidate.email || 'Not provided'],
    ['Phone Number', candidate.phone || 'Not provided'],
    ['Experience', candidate.experienceLabel || 'Not specified'],
    ['Education / Qualifications', candidate.educationSummary || 'Not specified in parsed resume'],
    [
      'Portfolio / LinkedIn',
      candidate.portfolioUrl
        ? `${candidate.portfolioUrlKind === 'linkedin' ? '[LinkedIn] ' : ''}${candidate.portfolioUrl}`
        : 'Not provided',
    ],
    ['Application Source', formatSourceLabel(candidate.source)],
    ['Resume Filename', candidate.resumeFilename || 'Not available'],
    ['Resume File Size', formatBytes(candidate.resumeSizeBytes)],
    ['Applied On', formatDateTime(candidate.appliedAt || candidate.createdAt)],
    ['Evaluated On', formatDateTime(candidate.analyzedAt)],
    ['Evaluation Model', candidate.analysisModel || 'Gemini'],
    ['Match ID', candidate.id || 'N/A'],
  ];

  const halfW = CONTENT_WIDTH / 2;
  const colPadX = 12;
  const rowMeta = [];
  for (let i = 0; i < metaPairs.length; i += 2) {
    const left = metaPairs[i];
    const right = metaPairs[i + 1];
    const lLines = wrapTextLines(left[1], fontRegular, 9.5, halfW - colPadX * 2);
    const rLines = right ? wrapTextLines(right[1], fontRegular, 9.5, halfW - colPadX * 2) : [];
    const linesCount = Math.max(1, lLines.length, rLines.length);
    rowMeta.push({ left, right, lLines, rLines, h: 10.5 + linesCount * 11.4 + 4.5 });
  }
  const totalMetaH = rowMeta.reduce((s, r) => s + r.h, 0) + 4;
  const fitsMeta = y - totalMetaH >= MARGIN_BOTTOM;
  if (fitsMeta) {
    drawRoundedRect(page, MARGIN_X, y - totalMetaH, CONTENT_WIDTH, totalMetaH, 7, C.white, {
      borderColor: C.border,
      borderWidth: 0.7,
    });
    page.drawLine({
      start: { x: MARGIN_X + halfW, y: y - 4 },
      end: { x: MARGIN_X + halfW, y: y - totalMetaH + 4 },
      thickness: 0.5,
      color: C.borderSoft,
    });
  }
  let curY = y - 2;
  for (let idx = 0; idx < rowMeta.length; idx += 1) {
    const rm = rowMeta[idx];
    if (!fitsMeta && curY - rm.h < MARGIN_BOTTOM) {
      addPage(true, 'PROFILE & DASHBOARD');
      curY = y;
    }
    const drawCell = (pair, lines, cx) => {
      page.drawText(sanitizePdfText(pair[0]).toUpperCase(), {
        x: cx + colPadX,
        y: curY - 9.2,
        size: 7.2,
        font: fontBold,
        color: C.muted,
      });
      let ly = curY - 20.0;
      for (const ln of lines.length ? lines : ['N/A']) {
        page.drawText(ln, { x: cx + colPadX, y: ly, size: 9.5, font: fontRegular, color: C.ink });
        ly -= 11.4;
      }
    };
    drawCell(rm.left, rm.lLines, MARGIN_X);
    if (rm.right) drawCell(rm.right, rm.rLines, MARGIN_X + halfW);
    if (idx < rowMeta.length - 1) {
      page.drawLine({
        start: { x: MARGIN_X + 10, y: curY - rm.h },
        end: { x: PAGE_WIDTH - MARGIN_X - 10, y: curY - rm.h },
        thickness: 0.45,
        color: C.borderSoft,
      });
    }
    curY -= rm.h;
  }
  y = curY - 8;

  // Score Breakdown Overview (Clean Horizontal Bars)
  drawSectionHeading('Score Breakdown Overview', { minBodySpace: 100, subtitleTag: 'PROFILE & DASHBOARD' });
  const barLabelW = 200;
  const barScoreAreaW = 104;
  const barStartX = MARGIN_X + barLabelW;
  const barTrackW = CONTENT_WIDTH - barLabelW - barScoreAreaW;

  for (const row of rubricRows) {
    ensureSpace(24, 'PROFILE & DASHBOARD');
    const pct = row.max > 0 ? Math.min(100, Math.max(0, Math.round((row.score / row.max) * 100))) : 0;
    const tone = scoreTone(pct);
    page.drawText(sanitizePdfText(row.label), { x: MARGIN_X, y: y - 9.5, size: 9.8, font: fontBold, color: C.body });

    drawRoundedRect(page, barStartX, y - 10.5, barTrackW, 6.5, 3.25, C.track);
    const fillW = (barTrackW * pct) / 100;
    if (fillW > 3) {
      drawRoundedRect(page, barStartX, y - 10.5, fillW, 6.5, 3.25, tone.bar);
    }

    const scStr = `${row.score} / ${row.max}`;
    const pcStr = `${pct}%`;
    const pw = fontBold.widthOfTextAtSize(pcStr, 9.5);
    const sw = fontBold.widthOfTextAtSize(scStr, 9.8);
    page.drawText(pcStr, { x: PAGE_WIDTH - MARGIN_X - pw, y: y - 9.5, size: 9.5, font: fontBold, color: tone.fg });
    page.drawText(scStr, { x: PAGE_WIDTH - MARGIN_X - 40 - sw, y: y - 9.5, size: 9.8, font: fontBold, color: C.ink });
    y -= 21.5;
  }

  y -= 7;
  // Clean Soft-Blue Highlighted TOTAL EVALUATION SCORE Band
  const p1TotalH = 36;
  ensureSpace(p1TotalH + 6, 'PROFILE & DASHBOARD');
  drawRoundedRect(page, MARGIN_X, y - p1TotalH, CONTENT_WIDTH, p1TotalH, 7, C.primarySoft, {
    borderColor: C.primaryBorder,
    borderWidth: 0.85,
  });
  const p1Lbl = 'TOTAL EVALUATION SCORE';
  page.drawText(p1Lbl, {
    x: MARGIN_X + 15,
    y: y - 22,
    size: 10.6,
    font: fontBold,
    color: C.primaryDark,
  });
  const p1SubX = MARGIN_X + 15 + fontBold.widthOfTextAtSize(p1Lbl, 10.6) + 12;
  page.drawText(`${rubricRows.length} Criteria  |  ${cls.label}`, {
    x: p1SubX,
    y: y - 21.5,
    size: 9.0,
    font: fontRegular,
    color: C.muted,
  });
  const p1ScoreStr = `${totalScoreSum} / ${totalMaxSum}  (${totalPct}%)`;
  const p1sw = fontBold.widthOfTextAtSize(p1ScoreStr, 12.6);
  page.drawText(p1ScoreStr, {
    x: PAGE_WIDTH - MARGIN_X - 15 - p1sw,
    y: y - 22.5,
    size: 12.6,
    font: fontBold,
    color: C.primary,
  });

  // =========================================================================
  // PAGE 2 — DETAILED EVALUATION & SCORE BREAKDOWN
  // =========================================================================
  addPage(true, 'DETAILED EVALUATION & SCORE BREAKDOWN');

  if (candidate.status === 'failed' && candidate.analysisError) {
    const errLines = wrapTextLines(`Analysis Error: ${candidate.analysisError}`, fontBold, 8.9, CONTENT_WIDTH - 24);
    const errH = errLines.length * 12.5 + 14;
    drawRoundedRect(page, MARGIN_X, y - errH, CONTENT_WIDTH, errH, 6, C.redSoft, {
      borderColor: C.redBorder,
      borderWidth: 0.7,
    });
    let ey = y - 14;
    for (const el of errLines) {
      page.drawText(el, { x: MARGIN_X + 12, y: ey, size: 8.9, font: fontBold, color: C.red });
      ey -= 12.5;
    }
    y -= errH + 12;
  }

  drawSectionHeading('Detailed Score Breakdown', {
    minBodySpace: 78,
    subtitleTag: 'DETAILED EVALUATION & SCORE BREAKDOWN',
  });

  const colCatW = 108;
  const colReqW = 160;
  const colScoreW = 70.28;
  const colEvidW = CONTENT_WIDTH - colCatW - colReqW - colScoreW;
  const tableCols = [
    { label: 'CATEGORY', x: MARGIN_X, w: colCatW },
    { label: 'JOB REQUIREMENT', x: MARGIN_X + colCatW, w: colReqW },
    { label: 'RESUME EVIDENCE / EXPLANATION', x: MARGIN_X + colCatW + colReqW, w: colEvidW },
    { label: 'SCORE', x: MARGIN_X + colCatW + colReqW + colEvidW, w: colScoreW },
  ];

  const drawVerticalColLines = (topY, bottomY) => {
    // Crisp outer left/right border & subtle inner column dividers
    for (let c = 0; c <= tableCols.length; c += 1) {
      const lx = c === tableCols.length ? PAGE_WIDTH - MARGIN_X : tableCols[c].x;
      const isOuter = c === 0 || c === tableCols.length;
      page.drawLine({
        start: { x: lx, y: topY },
        end: { x: lx, y: bottomY },
        thickness: isOuter ? 0.6 : 0.45,
        color: isOuter ? C.border : C.borderSoft,
      });
    }
  };

  const drawDetailedHeader = () => {
    const hdrH = 27;
    page.drawRectangle({ x: MARGIN_X, y: y - hdrH, width: CONTENT_WIDTH, height: hdrH, color: C.tableHdr });
    page.drawLine({ start: { x: MARGIN_X, y }, end: { x: PAGE_WIDTH - MARGIN_X, y }, thickness: 0.6, color: C.border });
    page.drawLine({ start: { x: MARGIN_X, y: y - hdrH }, end: { x: PAGE_WIDTH - MARGIN_X, y: y - hdrH }, thickness: 1.1, color: C.primary });
    drawVerticalColLines(y, y - hdrH);
    for (const col of tableCols) {
      page.drawText(col.label, { x: col.x + 8, y: y - 16.5, size: 7.8, font: fontBold, color: C.ink });
    }
    y -= hdrH;
  };
  drawDetailedHeader();

  for (let i = 0; i < rubricRows.length; i += 1) {
    const row = rubricRows[i];
    const pct = row.max > 0 ? Math.min(100, Math.max(0, Math.round((row.score / row.max) * 100))) : 0;
    const tone = scoreTone(pct);
    const tblFont = 9.0;
    const tblLH = 12.4;
    const catLines = wrapTextLines(row.label, fontBold, 9.2, colCatW - 16);
    const reqLines = wrapTextLines(row.requirement, fontRegular, tblFont, colReqW - 16);
    const evidLines = wrapTextLines(row.evidence, fontRegular, tblFont, colEvidW - 16);
    const maxLines = Math.max(catLines.length + 1, reqLines.length, evidLines.length, 3);
    const fullRowH = Math.max(44, maxLines * tblLH + 12);
    const rowBg = i % 2 === 0 ? C.white : C.zebra;

    if (fullRowH <= PAGE_HEIGHT - MARGIN_TOP - MARGIN_BOTTOM - 70) {
      if (y - fullRowH < MARGIN_BOTTOM) {
        addPage(true, 'DETAILED EVALUATION & SCORE BREAKDOWN');
        drawDetailedHeader();
      }
      const rowTop = y;
      const rowBot = y - fullRowH;
      page.drawRectangle({ x: MARGIN_X, y: rowBot, width: CONTENT_WIDTH, height: fullRowH, color: rowBg });
      page.drawLine({ start: { x: MARGIN_X, y: rowBot }, end: { x: PAGE_WIDTH - MARGIN_X, y: rowBot }, thickness: 0.55, color: C.border });
      drawVerticalColLines(rowTop, rowBot);

      const textStartY = rowTop - 16;
      let cy = textStartY;
      for (const ln of catLines) {
        page.drawText(ln, { x: tableCols[0].x + 8, y: cy, size: 9.2, font: fontBold, color: C.ink });
        cy -= tblLH;
      }
      page.drawText(`Max: ${row.max} pts`, { x: tableCols[0].x + 8, y: cy, size: 7.9, font: fontRegular, color: C.muted });

      let ry = textStartY;
      for (const ln of reqLines) {
        page.drawText(ln, { x: tableCols[1].x + 8, y: ry, size: tblFont, font: fontRegular, color: C.body });
        ry -= tblLH;
      }
      let evy = textStartY;
      for (const ln of evidLines) {
        page.drawText(ln, { x: tableCols[2].x + 8, y: evy, size: tblFont, font: fontRegular, color: C.body });
        evy -= tblLH;
      }

      const sx = tableCols[3].x + 8;
      page.drawText(`${row.score} / ${row.max}`, { x: sx, y: textStartY, size: 9.8, font: fontBold, color: C.ink });
      drawPill(page, `${pct}%`, sx, textStartY - 19, fontBold, 8.0, tone.fg, tone.bg, {
        padX: 6.5,
        height: 14,
      });
      const miniBarW = colScoreW - 16;
      drawRoundedRect(page, sx, textStartY - 27, miniBarW, 3.8, 1.9, C.track);
      if (pct > 0) {
        drawRoundedRect(page, sx, textStartY - 27, (miniBarW * pct) / 100, 3.8, 1.9, tone.bar);
      }
      y -= fullRowH;
    } else {
      let lineIdx = 0;
      const totalLineCount = Math.max(catLines.length, reqLines.length, evidLines.length, 1);
      while (lineIdx < totalLineCount) {
        if (y - 34 < MARGIN_BOTTOM) {
          addPage(true, 'DETAILED EVALUATION & SCORE BREAKDOWN');
          drawDetailedHeader();
        }
        const availLines = Math.max(1, Math.floor((y - MARGIN_BOTTOM - 16) / tblLH));
        const endIdx = Math.min(totalLineCount, lineIdx + availLines);
        const chunkH = (endIdx - lineIdx) * tblLH + 16;
        const chunkTop = y;
        const chunkBot = y - chunkH;
        page.drawRectangle({ x: MARGIN_X, y: chunkBot, width: CONTENT_WIDTH, height: chunkH, color: rowBg });
        page.drawLine({ start: { x: MARGIN_X, y: chunkBot }, end: { x: PAGE_WIDTH - MARGIN_X, y: chunkBot }, thickness: 0.45, color: C.border });
        drawVerticalColLines(chunkTop, chunkBot);
        let ly = chunkTop - 15;
        for (let l = lineIdx; l < endIdx; l += 1) {
          if (catLines[l]) page.drawText(catLines[l], { x: tableCols[0].x + 8, y: ly, size: 9.2, font: fontBold, color: C.ink });
          if (reqLines[l]) page.drawText(reqLines[l], { x: tableCols[1].x + 8, y: ly, size: tblFont, font: fontRegular, color: C.body });
          if (evidLines[l]) page.drawText(evidLines[l], { x: tableCols[2].x + 8, y: ly, size: tblFont, font: fontRegular, color: C.body });
          if (l === 0) page.drawText(`${row.score} / ${row.max}`, { x: tableCols[3].x + 8, y: ly, size: 9.8, font: fontBold, color: C.ink });
          if (l === 1) {
            drawPill(page, `${pct}%`, tableCols[3].x + 8, ly - 2.5, fontBold, 8.0, tone.fg, tone.bg, {
              padX: 6.5,
              height: 14,
            });
          }
          ly -= tblLH;
        }
        y -= chunkH;
        lineIdx = endIdx;
      }
    }
  }

  // Clean Soft-Blue TOTAL EVALUATION SCORE Row
  const totalRowH = 34;
  if (y - totalRowH < MARGIN_BOTTOM) {
    addPage(true, 'DETAILED EVALUATION & SCORE BREAKDOWN');
    drawDetailedHeader();
  }
  page.drawRectangle({ x: MARGIN_X, y: y - totalRowH, width: CONTENT_WIDTH, height: totalRowH, color: C.primarySoft });
  page.drawLine({ start: { x: MARGIN_X, y }, end: { x: PAGE_WIDTH - MARGIN_X, y }, thickness: 1.0, color: C.primary });
  page.drawLine({ start: { x: MARGIN_X, y: y - totalRowH }, end: { x: PAGE_WIDTH - MARGIN_X, y: y - totalRowH }, thickness: 0.9, color: C.primaryBorder });
  page.drawLine({ start: { x: MARGIN_X, y }, end: { x: MARGIN_X, y: y - totalRowH }, thickness: 0.6, color: C.primaryBorder });
  page.drawLine({ start: { x: PAGE_WIDTH - MARGIN_X, y }, end: { x: PAGE_WIDTH - MARGIN_X, y: y - totalRowH }, thickness: 0.6, color: C.primaryBorder });

  const totalLbl = 'TOTAL EVALUATION SCORE';
  page.drawText(totalLbl, { x: tableCols[0].x + 8, y: y - 21, size: 10.0, font: fontBold, color: C.primaryDark });
  const totalLblEnd = tableCols[0].x + 8 + fontBold.widthOfTextAtSize(totalLbl, 10.0) + 10;
  page.drawText(`(${totalPct}% overall across ${rubricRows.length} criteria)`, {
    x: totalLblEnd,
    y: y - 20.5,
    size: 8.8,
    font: fontRegular,
    color: C.muted,
  });
  page.drawText(`${totalScoreSum} / ${totalMaxSum}`, {
    x: tableCols[3].x + 8,
    y: y - 21.5,
    size: 11.4,
    font: fontBold,
    color: C.primary,
  });
  y -= totalRowH + 12;

  // AI Evaluation Summary
  drawSectionHeading('AI Evaluation Summary', {
    minBodySpace: 42,
    subtitleTag: 'DETAILED EVALUATION & SCORE BREAKDOWN',
  });
  const aiSummaryText =
    candidate.aiSummary ||
    'No narrative AI evaluation summary recorded. Final hiring decision remains with the human recruiter.';
  const aiLines = wrapTextLines(aiSummaryText, fontRegular, 9.4, CONTENT_WIDTH - 28);
  const aiBoxH = aiLines.length * 13.4 + 16;
  if (aiBoxH <= 220) {
    ensureSpace(aiBoxH + 18, 'DETAILED EVALUATION & SCORE BREAKDOWN');
    drawRoundedRect(page, MARGIN_X, y - aiBoxH, CONTENT_WIDTH, aiBoxH, 7, C.bgSoft, {
      borderColor: C.border,
      borderWidth: 0.65,
    });
    page.drawRectangle({ x: MARGIN_X, y: y - aiBoxH + 4, width: 3, height: aiBoxH - 8, color: C.primary });
    let ay = y - 14.5;
    for (const al of aiLines) {
      page.drawText(al, { x: MARGIN_X + 14, y: ay, size: 9.4, font: fontRegular, color: C.body });
      ay -= 13.4;
    }
    y -= aiBoxH + 6;
  } else {
    drawParagraph(aiSummaryText, { fontSize: 9.4, lineHeight: 13.6, subtitleTag: 'DETAILED EVALUATION & SCORE BREAKDOWN' });
  }
  ensureSpace(28, 'DETAILED EVALUATION & SCORE BREAKDOWN');
  drawParagraph(
    'Note: Scores are evidence-based decision support computed from the 100-point rubric (40 skills, 25 hands-on experience, 20 depth, 10 transferable, 5 qualifications). A human recruiter makes the final hiring decision.',
    { fontSize: 8.1, lineHeight: 11.6, color: C.muted, gapAfter: 8, subtitleTag: 'DETAILED EVALUATION & SCORE BREAKDOWN' }
  );

  // Key Strengths & Missing Evidence / Weaknesses — Clean 2-Column Side-by-Side Layout
  // (Saves significant vertical height so normal AND detailed reports complete in 3 pages!)
  const strengths = Array.isArray(candidate.keyStrengths)
    ? candidate.keyStrengths.filter((s) => String(s || '').trim())
    : [];
  const gaps = Array.isArray(candidate.missingEvidence)
    ? candidate.missingEvidence.filter((s) => String(s || '').trim())
    : [];

  const sgGap = 20;
  const sgColW = (CONTENT_WIDTH - sgGap) / 2;
  const sgLeftX = MARGIN_X;
  const sgRightX = MARGIN_X + sgColW + sgGap;
  const sgFont = 9.0;
  const sgLH = 12.2;
  const sgTextW = sgColW - 21;

  const drawSideBySideHeaders = (showLeft = true, showRight = true) => {
    if (showLeft) {
      page.drawRectangle({ x: sgLeftX, y: y - 12, width: 3, height: 12, color: C.greenBar });
      page.drawText('Key Strengths', { x: sgLeftX + 9, y: y - 10, size: 11.0, font: fontBold, color: C.ink });
      page.drawLine({ start: { x: sgLeftX, y: y - 16.5 }, end: { x: sgLeftX + sgColW, y: y - 16.5 }, thickness: 0.65, color: C.border });
    }
    if (showRight) {
      page.drawRectangle({ x: sgRightX, y: y - 12, width: 3, height: 12, color: C.amberBar });
      page.drawText('Missing Evidence / Weaknesses', { x: sgRightX + 9, y: y - 10, size: 11.0, font: fontBold, color: C.ink });
      page.drawLine({ start: { x: sgRightX, y: y - 16.5 }, end: { x: sgRightX + sgColW, y: y - 16.5 }, thickness: 0.65, color: C.border });
    }
    y -= 23;
  };

  ensureSpace(60, 'DETAILED EVALUATION & SCORE BREAKDOWN');
  drawSideBySideHeaders(true, true);

  const leftItems = strengths.length > 0 ? strengths : [null];
  const rightItems = gaps.length > 0 ? gaps : [null];
  const maxPairs = Math.max(leftItems.length, rightItems.length);

  for (let i = 0; i < maxPairs; i += 1) {
    const lRaw = i < leftItems.length ? leftItems[i] : undefined;
    const rRaw = i < rightItems.length ? rightItems[i] : undefined;
    const lLines =
      lRaw === undefined
        ? []
        : lRaw === null
          ? ['No matched strength evidence recorded.']
          : wrapTextLines(lRaw, fontRegular, sgFont, sgTextW);
    const rLines =
      rRaw === undefined
        ? []
        : rRaw === null
          ? ['No missing or unverified evidence gaps flagged.']
          : wrapTextLines(rRaw, fontRegular, sgFont, sgTextW);
    const pairLines = Math.max(lLines.length, rLines.length, 1);
    const pairH = pairLines * sgLH + 4.5;

    if (pairH <= PAGE_HEIGHT - MARGIN_TOP - MARGIN_BOTTOM - 90 && y - pairH < MARGIN_BOTTOM) {
      addPage(true, 'SKILLS & FINAL RECOMMENDATION');
      drawSideBySideHeaders(i < leftItems.length, i < rightItems.length);
    }

    const rowTop = y;
    if (lRaw !== undefined) {
      if (lRaw !== null) {
        drawRoundedRect(page, sgLeftX, rowTop - 11.5, 12.5, 12.5, 3, C.greenSoft);
        drawCheckmark(page, sgLeftX + 2.6, rowTop - 9.4, 6.8, C.green);
      }
      let ly = rowTop - 9.2;
      for (const ln of lLines) {
        page.drawText(ln, {
          x: lRaw === null ? sgLeftX : sgLeftX + 19,
          y: ly,
          size: sgFont,
          font: fontRegular,
          color: lRaw === null ? C.muted : C.body,
        });
        ly -= sgLH;
      }
    }
    if (rRaw !== undefined) {
      if (rRaw !== null) {
        drawRoundedRect(page, sgRightX, rowTop - 11.5, 12.5, 12.5, 3, C.bgSoft, {
          borderColor: C.border,
          borderWidth: 0.5,
        });
        page.drawCircle({ x: sgRightX + 6.25, y: rowTop - 5.25, size: 2.1, color: C.amberBar });
      }
      let ry = rowTop - 9.2;
      for (const ln of rLines) {
        page.drawText(ln, {
          x: rRaw === null ? sgRightX : sgRightX + 19,
          y: ry,
          size: sgFont,
          font: fontRegular,
          color: rRaw === null ? C.muted : C.body,
        });
        ry -= sgLH;
      }
    }
    y -= pairH;
  }

  // =========================================================================
  // PAGE 3 — SKILLS, JOB DESCRIPTION, NOTES & FINAL RECOMMENDATION
  // =========================================================================
  if (pages.length < 3 || y < 380) {
    addPage(true, 'SKILLS & FINAL RECOMMENDATION');
  } else {
    y -= 10;
  }

  // Skills Overlap Matrix
  drawSectionHeading('Skills Overlap', {
    minBodySpace: 70,
    subtitleTag: 'SKILLS & FINAL RECOMMENDATION',
  });
  const matched = Array.isArray(candidate.matchedSkills) ? candidate.matchedSkills : [];
  const partial = Array.isArray(candidate.partialSkills) ? candidate.partialSkills : [];
  const missing = Array.isArray(candidate.missingSkills) ? candidate.missingSkills : [];

  const drawSkillHeader = () => {
    page.drawRectangle({ x: MARGIN_X, y: y - 25, width: CONTENT_WIDTH, height: 25, color: C.tableHdr });
    page.drawLine({ start: { x: MARGIN_X, y }, end: { x: PAGE_WIDTH - MARGIN_X, y }, thickness: 0.6, color: C.border });
    page.drawLine({ start: { x: MARGIN_X, y: y - 25 }, end: { x: PAGE_WIDTH - MARGIN_X, y: y - 25 }, thickness: 1.2, color: C.primary });
    page.drawText('MATCH STATUS', { x: MARGIN_X + 10, y: y - 16, size: 8.8, font: fontBold, color: C.ink });
    page.drawText('SKILLS IDENTIFIED', { x: MARGIN_X + 148, y: y - 16, size: 8.8, font: fontBold, color: C.ink });
    y -= 25;
  };
  drawSkillHeader();

  const skillGroups = [
    { label: 'Matched Skills', items: matched, fg: C.green, bg: C.greenSoft },
    { label: 'Partial Skills', items: partial, fg: C.amber, bg: C.amberSoft },
    { label: 'Missing Skills', items: missing, fg: C.red, bg: C.redSoft },
  ];

  for (const grp of skillGroups) {
    const maxChipAreaW = CONTENT_WIDTH - 158;
    const chipRows = [];
    let curRow = [];
    let curW = 0;
    for (const s of grp.items) {
      const clean = sanitizePdfText(s);
      const cw = Math.min(fontBold.widthOfTextAtSize(clean, 9.5) + 17, maxChipAreaW);
      if (curRow.length > 0 && curW + cw + 6 > maxChipAreaW) {
        chipRows.push(curRow);
        curRow = [];
        curW = 0;
      }
      curRow.push({ label: clean, w: cw });
      curW += cw + 6;
    }
    if (curRow.length > 0) chipRows.push(curRow);
    const rh = Math.max(36, (chipRows.length || 1) * 24 + 14);

    if (y - rh < MARGIN_BOTTOM) {
      addPage(true, 'SKILLS & FINAL RECOMMENDATION');
      drawSkillHeader();
    }
    page.drawRectangle({ x: MARGIN_X, y: y - rh, width: CONTENT_WIDTH, height: rh, color: C.white });
    page.drawLine({ start: { x: MARGIN_X, y: y - rh }, end: { x: PAGE_WIDTH - MARGIN_X, y: y - rh }, thickness: 0.55, color: C.border });
    page.drawText(`${grp.label} (${grp.items.length})`, { x: MARGIN_X + 12, y: y - 22, size: 10.2, font: fontBold, color: grp.fg });

    if (chipRows.length === 0) {
      page.drawText('None recorded', { x: MARGIN_X + 148, y: y - 22, size: 10.0, font: fontRegular, color: C.muted });
    } else {
      let cy = y - 27;
      for (const crow of chipRows) {
        let cx = MARGIN_X + 148;
        for (const chip of crow) {
          drawPill(page, chip.label, cx, cy, fontBold, 9.3, grp.fg, grp.bg, {
            padX: 9,
            height: 19,
          });
          cx += chip.w + 8;
        }
        cy -= 24;
      }
    }
    y -= rh;
  }
  y -= 10;

  // Job Description & Requirements
  drawSectionHeading('Job Description & Requirements', {
    minBodySpace: 56,
    subtitleTag: 'SKILLS & FINAL RECOMMENDATION',
  });
  const jdTitle = candidate.job?.title || displayRole;
  const errStr = String(candidate.analysisError || '');
  const isJdMissing =
    candidate.status === 'failed' &&
    Boolean(
      candidate.jobNotConfigured ||
        candidate.jobId === 'unconfigured' ||
        errStr.startsWith('Role Requirements Not Configured') ||
        errStr.startsWith('Job Description Not Configured')
    );
  const reqSourceLabel =
    candidate.requirementSource === 'company_jd'
      ? 'Company Job Description'
      : candidate.requirementSource === 'system_baseline'
        ? 'System Baseline Profile'
        : candidate.requirementSource === 'placeholder_jd'
          ? 'Brief Job Stub'
          : null;

  const jdTW = fontBold.widthOfTextAtSize(sanitizePdfText(jdTitle), 11.4);
  page.drawText(sanitizePdfText(jdTitle), { x: MARGIN_X, y: y - 11, size: 11.4, font: fontBold, color: C.ink });
  if (reqSourceLabel) {
    drawPill(page, reqSourceLabel, MARGIN_X + Math.min(jdTW + 10, CONTENT_WIDTH - 165), y - 15, fontBold, 8.4, C.primaryDark, C.primarySoft, {
      padX: 8,
      height: 17,
      borderColor: C.primaryBorder,
    });
  }
  y -= 22;

  if (isJdMissing) {
    drawParagraph(
      `Role Requirements Not Configured for "${displayRole}". Add a matching role profile or job opening and click Retry to generate a role-accurate score.`,
      { fontSize: 10.4, lineHeight: 14.8, color: C.amber, subtitleTag: 'SKILLS & FINAL RECOMMENDATION' }
    );
  } else if (candidate.job?.description) {
    drawParagraph(candidate.job.description, { fontSize: 10.4, lineHeight: 14.8, subtitleTag: 'SKILLS & FINAL RECOMMENDATION' });
  } else {
    drawParagraph('No separate job description text attached to this evaluation.', {
      fontSize: 10.2,
      lineHeight: 14.4,
      color: C.muted,
      subtitleTag: 'SKILLS & FINAL RECOMMENDATION',
    });
  }
  if (Array.isArray(candidate.job?.requiredSkills) && candidate.job.requiredSkills.length > 0) {
    drawParagraph(`Required Skills: ${candidate.job.requiredSkills.join(', ')}`, {
      fontSize: 10.2,
      lineHeight: 14.4,
      subtitleTag: 'SKILLS & FINAL RECOMMENDATION',
    });
  }
  if (candidate.job?.experienceRequirement) {
    drawParagraph(`Experience Requirement: ${candidate.job.experienceRequirement}`, {
      fontSize: 10.2,
      lineHeight: 14.4,
      subtitleTag: 'SKILLS & FINAL RECOMMENDATION',
    });
  }
  y -= 4;

  // Recruiter Notes (Clean Neutral Card — no heavy yellow fill)
  const notesText =
    (candidate.recruiterNotes && String(candidate.recruiterNotes).trim()) ||
    'No recruiter notes recorded yet.';
  const nLines = wrapTextLines(notesText, fontRegular, 9.3, CONTENT_WIDTH - 28);
  const nH = Math.max(40, nLines.length * 13.4 + 18);
  drawSectionHeading('Recruiter Notes', {
    minBodySpace: Math.min(nH + 8, 120),
    subtitleTag: 'SKILLS & FINAL RECOMMENDATION',
  });
  if (nH <= 220) {
    ensureSpace(nH + 8, 'SKILLS & FINAL RECOMMENDATION');
    drawRoundedRect(page, MARGIN_X, y - nH, CONTENT_WIDTH, nH, 7, C.bgSoft, {
      borderColor: C.border,
      borderWidth: 0.65,
    });
    page.drawRectangle({ x: MARGIN_X, y: y - nH + 4, width: 3, height: nH - 8, color: C.muted });
    let ny = y - 16;
    for (const ln of nLines) {
      page.drawText(ln, { x: MARGIN_X + 14, y: ny, size: 9.3, font: fontRegular, color: C.ink });
      ny -= 13.4;
    }
    y -= nH + 10;
  } else {
    drawParagraph(notesText, { fontSize: 9.3, lineHeight: 13.6, subtitleTag: 'SKILLS & FINAL RECOMMENDATION' });
  }

  // Similar Evaluated Candidates
  if (Array.isArray(similarCandidates) && similarCandidates.length > 0) {
    drawSectionHeading('Similar Evaluated Candidates', {
      minBodySpace: 48,
      subtitleTag: 'SKILLS & FINAL RECOMMENDATION',
    });
    const drawSimHeader = () => {
      page.drawRectangle({ x: MARGIN_X, y: y - 25, width: CONTENT_WIDTH, height: 25, color: C.tableHdr });
      page.drawLine({ start: { x: MARGIN_X, y: y - 25 }, end: { x: PAGE_WIDTH - MARGIN_X, y: y - 25 }, thickness: 1.0, color: C.border });
      page.drawText('CANDIDATE', { x: MARGIN_X + 10, y: y - 16, size: 8.8, font: fontBold, color: C.ink });
      page.drawText('ROLE', { x: MARGIN_X + 185, y: y - 16, size: 8.8, font: fontBold, color: C.ink });
      page.drawText('SCORE / STATUS', { x: PAGE_WIDTH - MARGIN_X - 155, y: y - 16, size: 8.8, font: fontBold, color: C.ink });
      y -= 25;
    };
    drawSimHeader();
    for (let i = 0; i < similarCandidates.length; i += 1) {
      const sim = similarCandidates[i];
      if (y - 23 < MARGIN_BOTTOM) {
        addPage(true, 'SKILLS & FINAL RECOMMENDATION');
        drawSimHeader();
      }
      page.drawRectangle({ x: MARGIN_X, y: y - 23, width: CONTENT_WIDTH, height: 23, color: i % 2 === 0 ? C.white : C.zebra });
      page.drawLine({ start: { x: MARGIN_X, y: y - 23 }, end: { x: PAGE_WIDTH - MARGIN_X, y: y - 23 }, thickness: 0.45, color: C.borderSoft });
      page.drawText(sanitizePdfText(sim.fullName || 'Candidate').slice(0, 26), { x: MARGIN_X + 10, y: y - 15, size: 9.6, font: fontBold, color: C.ink });
      page.drawText(sanitizePdfText(sim.roleLabel || '—').slice(0, 28), { x: MARGIN_X + 185, y: y - 15, size: 9.3, font: fontRegular, color: C.body });
      page.drawText(`${Math.round(Number(sim.matchScore) || 0)}%  -  ${formatStatusLabel(sim.status)}`, {
        x: PAGE_WIDTH - MARGIN_X - 155,
        y: y - 15,
        size: 9.2,
        font: fontBold,
        color: C.primaryDark,
      });
      y -= 23;
    }
    y -= 8;
  }

  // Final Recommendation & Match Summary Card (Clean Light Card)
  const finalCardH = 74;
  ensureSpace(finalCardH + 8, 'SKILLS & FINAL RECOMMENDATION');
  drawRoundedRect(page, MARGIN_X, y - finalCardH, CONTENT_WIDTH, finalCardH, 7, C.bgSoft, {
    borderColor: C.border,
    borderWidth: 0.75,
  });
  page.drawRectangle({ x: MARGIN_X, y: y - 2.5, width: CONTENT_WIDTH, height: 2.5, color: C.primary });
  page.drawText('FINAL RECOMMENDATION & MATCH SUMMARY', {
    x: MARGIN_X + 14,
    y: y - 18,
    size: 8.4,
    font: fontBold,
    color: C.muted,
  });
  const finRecW = drawPill(page, `${cls.label}  (${cls.isFailed ? 'N/A' : `${rawScore}%`})`, MARGIN_X + 14, y - 41, fontBold, 9.2, cls.fg, cls.bg, {
    padX: 10,
    height: 18.5,
  });
  drawPill(page, `Status: ${formatStatusLabel(candidate.status)}`, MARGIN_X + 22 + finRecW, y - 41, fontBold, 9.0, C.body, C.white, {
    padX: 9,
    height: 18.5,
    borderColor: C.border,
  });
  page.drawLine({
    start: { x: MARGIN_X + 14, y: y - 49 },
    end: { x: PAGE_WIDTH - MARGIN_X - 14, y: y - 49 },
    thickness: 0.5,
    color: C.border,
  });
  page.drawText('Reviewed By: AI Shortlister Engine', {
    x: MARGIN_X + 14,
    y: y - 62,
    size: 9.2,
    font: fontBold,
    color: C.body,
  });
  const approvalTxt =
    candidate.status === 'shortlisted' || candidate.status === 'rejected'
      ? `Final Decision: ${formatStatusLabel(candidate.status)}`
      : 'Human Recruiter Approval: [ __________________ ]';
  const apw = fontBold.widthOfTextAtSize(approvalTxt, 9.2);
  page.drawText(approvalTxt, {
    x: PAGE_WIDTH - MARGIN_X - 14 - apw,
    y: y - 62,
    size: 9.2,
    font: fontBold,
    color: candidate.status === 'shortlisted' ? C.green : candidate.status === 'rejected' ? C.red : C.ink,
  });

  // =========================================================================
  // FINAL PASS: CLEAN LIGHT FOOTER & PAGE X OF Y
  // =========================================================================
  const totalPages = pages.length;
  for (let i = 0; i < totalPages; i += 1) {
    const p = pages[i];
    p.drawLine({
      start: { x: MARGIN_X, y: 36 },
      end: { x: PAGE_WIDTH - MARGIN_X, y: 36 },
      thickness: 0.7,
      color: C.border,
    });
    const leftTxt = sanitizePdfText(`Gnanesh AI  |  Resume Shortlister  |  ${displayName}  |  Confidential Evaluation`);
    p.drawText(leftTxt, { x: MARGIN_X, y: 19, size: 8.8, font: fontRegular, color: C.muted });
    const pageTxt = `Page ${i + 1} of ${totalPages}`;
    const pw = fontBold.widthOfTextAtSize(pageTxt, 9.3);
    p.drawText(pageTxt, { x: PAGE_WIDTH - MARGIN_X - pw, y: 19, size: 9.3, font: fontBold, color: C.ink });
  }

  const bytes = await pdfDoc.save();
  return Buffer.from(bytes);
}
