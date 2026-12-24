import path from 'node:path';
import { createRequire } from 'node:module';
import mammoth from 'mammoth';
import JSZip from 'jszip';
import { Document, Packer, Paragraph, TextRun } from 'docx';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { assertSafePdfPageCount, assertSafeZipArchive } from './zipSafety.js';

const require = createRequire(import.meta.url);
const { PDFParse } = require('pdf-parse');

export const MAX_COMPARE_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_ZIP_EXTRACT_FILES = 50;
export const MAX_ZIP_EXTRACT_TOTAL_BYTES = 25 * 1024 * 1024; // 25 MB

export function sanitizeFilename(rawName = 'file') {
  const base = path.basename(String(rawName || 'file'));
  return base.replace(/[^\w.\-() ]+/g, '_').slice(0, 140) || 'file';
}

export function validateMagicBytes(ext, buffer) {
  if (!buffer || buffer.length === 0) return false;
  if (ext === '.pdf') return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  if (ext === '.docx' || ext === '.zip') return buffer[0] === 0x50 && buffer[1] === 0x4b;
  if (ext === '.png') {
    return (
      buffer.length >= 4 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    );
  }
  if (ext === '.jpg' || ext === '.jpeg') {
    return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (ext === '.txt' || ext === '.md' || ext === '.csv') {
    return !buffer.includes(0);
  }
  return false;
}

/**
 * LCS line-by-line diff for text and document comparisons.
 */
export function computeLineDiff(textA = '', textB = '') {
  const linesA = String(textA || '').split(/\r?\n/).slice(0, 1500);
  const linesB = String(textB || '').split(/\r?\n/).slice(0, 1500);
  const m = linesA.length;
  const n = linesB.length;

  // Bounded DP table
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (linesA[i] === linesB[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const hunks = [];
  let i = 0;
  let j = 0;
  let addedCount = 0;
  let removedCount = 0;
  let unchangedCount = 0;

  while (i < m && j < n) {
    if (linesA[i] === linesB[j]) {
      hunks.push({ type: 'same', lineA: i + 1, lineB: j + 1, text: linesA[i] });
      unchangedCount += 1;
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      hunks.push({ type: 'removed', lineA: i + 1, lineB: null, text: linesA[i] });
      removedCount += 1;
      i += 1;
    } else {
      hunks.push({ type: 'added', lineA: null, lineB: j + 1, text: linesB[j] });
      addedCount += 1;
      j += 1;
    }
  }
  while (i < m) {
    hunks.push({ type: 'removed', lineA: i + 1, lineB: null, text: linesA[i] });
    removedCount += 1;
    i += 1;
  }
  while (j < n) {
    hunks.push({ type: 'added', lineA: null, lineB: j + 1, text: linesB[j] });
    addedCount += 1;
    j += 1;
  }

  return {
    addedCount,
    removedCount,
    unchangedCount,
    hunks: hunks.slice(0, 2000),
  };
}

async function extractPdfTextAndPages(buffer) {
  try {
    const metaDoc = await PDFDocument.load(buffer, { ignoreEncryption: true, updateMetadata: false });
    assertSafePdfPageCount(metaDoc.getPageCount());
  } catch (metaErr) {
    if (metaErr?.status === 400) throw metaErr;
  }
  const parser = new PDFParse({ data: buffer });
  try {
    const data = await parser.getText();
    assertSafePdfPageCount(data?.total || 0);
    const rawText = String(data?.text || '').trim();
    const numPages = data?.total || 1;
    const isScanned = rawText.length < 30;
    const pages = Array.isArray(data?.pages) && data.pages.length > 0
      ? data.pages.map((p, idx) => ({
          page: p.num || idx + 1,
          text: String(p.text || '').trim(),
        }))
      : rawText
          .split(/\f/)
          .map((t, idx) => ({ page: idx + 1, text: t.trim() }));
    return { text: rawText, numPages, pages, isScanned };
  } finally {
    await parser.destroy().catch(() => {});
  }
}

export async function comparePdfs(fileA, fileB) {
  const [pdfA, pdfB] = await Promise.all([
    extractPdfTextAndPages(fileA.buffer),
    extractPdfTextAndPages(fileB.buffer),
  ]);

  const maxPages = Math.max(pdfA.pages.length, pdfB.pages.length, 1);
  const pageDiffs = [];
  for (let idx = 0; idx < maxPages; idx += 1) {
    const pA = pdfA.pages[idx]?.text || '';
    const pB = pdfB.pages[idx]?.text || '';
    pageDiffs.push({
      page: idx + 1,
      ...computeLineDiff(pA, pB),
    });
  }

  return {
    fileA: { name: sanitizeFilename(fileA.originalname), pages: pdfA.numPages, isScanned: pdfA.isScanned },
    fileB: { name: sanitizeFilename(fileB.originalname), pages: pdfB.numPages, isScanned: pdfB.isScanned },
    scannedWarning:
      pdfA.isScanned || pdfB.isScanned
        ? 'One or both PDFs appear to be scanned/image-only with minimal extractable text. Built-in OCR is unavailable.'
        : null,
    summary: computeLineDiff(pdfA.text, pdfB.text),
    pageDiffs,
  };
}

export async function compareDocuments(fileA, fileB) {
  const readDocText = async (file) => {
    const name = sanitizeFilename(file.originalname);
    const ext = path.extname(name).toLowerCase();
    if (ext === '.docx') {
      await assertSafeZipArchive(file.buffer, { label: name });
      const res = await mammoth.extractRawText({ buffer: file.buffer });
      return { name, ext, text: String(res.value || '').trim() };
    }
    if (ext === '.txt' || ext === '.md' || ext === '.csv') {
      return { name, ext, text: file.buffer.toString('utf8').trim() };
    }
    if (ext === '.pdf') {
      const pdf = await extractPdfTextAndPages(file.buffer);
      return { name, ext, text: pdf.text };
    }
    const err = new Error(`Unsupported document comparison format "${ext}". Use TXT, MD, CSV, DOCX, or PDF.`);
    err.status = 400;
    throw err;
  };

  const [docA, docB] = await Promise.all([readDocText(fileA), readDocText(fileB)]);
  return {
    fileA: { name: docA.name, length: docA.text.length },
    fileB: { name: docB.name, length: docB.text.length },
    diff: computeLineDiff(docA.text, docB.text),
  };
}

export async function convertPdfToDocx(pdfBuffer) {
  const pdf = await extractPdfTextAndPages(pdfBuffer);
  if (pdf.isScanned) {
    const err = new Error('This PDF appears to be scanned/image-only with no extractable text for DOCX conversion.');
    err.status = 400;
    throw err;
  }
  const paragraphs = pdf.text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map(
      (line) =>
        new Paragraph({
          children: [new TextRun({ text: line, size: 22 })],
          spacing: { after: 120 },
        })
    );

  const doc = new Document({
    sections: [{ children: paragraphs.length > 0 ? paragraphs : [new Paragraph('')] }],
  });
  return Packer.toBuffer(doc);
}

export async function convertDocxToPdf(docxBuffer) {
  await assertSafeZipArchive(docxBuffer, { label: 'DOCX document' });
  const res = await mammoth.extractRawText({ buffer: docxBuffer });
  const text = String(res.value || '').trim() || '(Empty document)';

  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontSize = 11;
  const lineHeight = 16;
  const margin = 50;
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const maxWidth = pageWidth - margin * 2;

  let page = pdfDoc.addPage([pageWidth, pageHeight]);
  let y = pageHeight - margin;

  const paragraphs = text.split(/\r?\n/);
  for (const para of paragraphs) {
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      y -= lineHeight;
      if (y < margin) {
        page = pdfDoc.addPage([pageWidth, pageHeight]);
        y = pageHeight - margin;
      }
      continue;
    }
    let line = '';
    for (const w of words) {
      const testLine = line ? `${line} ${w}` : w;
      const width = font.widthOfTextAtSize(testLine, fontSize);
      if (width > maxWidth && line) {
        page.drawText(line, { x: margin, y, size: fontSize, font, color: rgb(0.1, 0.1, 0.1) });
        y -= lineHeight;
        if (y < margin) {
          page = pdfDoc.addPage([pageWidth, pageHeight]);
          y = pageHeight - margin;
        }
        line = w;
      } else {
        line = testLine;
      }
    }
    if (line) {
      page.drawText(line, { x: margin, y, size: fontSize, font, color: rgb(0.1, 0.1, 0.1) });
      y -= lineHeight;
      if (y < margin) {
        page = pdfDoc.addPage([pageWidth, pageHeight]);
        y = pageHeight - margin;
      }
    }
  }

  return Buffer.from(await pdfDoc.save());
}

export async function convertImagesToPdf(files = []) {
  if (!files.length) {
    const err = new Error('At least one PNG or JPEG image is required.');
    err.status = 400;
    throw err;
  }
  const pdfDoc = await PDFDocument.create();
  for (const f of files) {
    const ext = path.extname(sanitizeFilename(f.originalname)).toLowerCase();
    let embedded;
    if (ext === '.png') {
      embedded = await pdfDoc.embedPng(f.buffer);
    } else if (ext === '.jpg' || ext === '.jpeg') {
      embedded = await pdfDoc.embedJpg(f.buffer);
    } else {
      const err = new Error(`Unsupported image format "${ext}" for PDF conversion. Use PNG or JPEG.`);
      err.status = 400;
      throw err;
    }
    const page = pdfDoc.addPage([embedded.width, embedded.height]);
    page.drawImage(embedded, { x: 0, y: 0, width: embedded.width, height: embedded.height });
  }
  return Buffer.from(await pdfDoc.save());
}

export async function mergePdfs(files = []) {
  if (files.length < 2) {
    const err = new Error('Select at least 2 PDF files to merge.');
    err.status = 400;
    throw err;
  }
  const merged = await PDFDocument.create();
  let totalPages = 0;
  for (const f of files) {
    const src = await PDFDocument.load(f.buffer);
    totalPages += src.getPageCount();
    assertSafePdfPageCount(totalPages);
    const pages = await merged.copyPages(src, src.getPageIndices());
    for (const p of pages) merged.addPage(p);
  }
  return Buffer.from(await merged.save());
}

export function parsePageRange(rangeStr = '', totalPages = 1) {
  const indices = new Set();
  const parts = String(rangeStr || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const part of parts) {
    const rangeMatch = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      const start = Math.max(1, Number(rangeMatch[1]));
      const end = Math.min(totalPages, Number(rangeMatch[2]));
      for (let p = start; p <= end; p += 1) indices.add(p - 1);
    } else if (/^\d+$/.test(part)) {
      const p = Number(part);
      if (p >= 1 && p <= totalPages) indices.add(p - 1);
    }
  }
  return [...indices].sort((a, b) => a - b);
}

export async function splitPdf(pdfBuffer, rangeStr) {
  const src = await PDFDocument.load(pdfBuffer);
  const totalPages = src.getPageCount();
  assertSafePdfPageCount(totalPages);
  const indices = parsePageRange(rangeStr, totalPages);
  if (indices.length === 0) {
    const err = new Error(`Invalid page range "${rangeStr}". PDF has ${totalPages} page(s).`);
    err.status = 400;
    throw err;
  }
  const out = await PDFDocument.create();
  const pages = await out.copyPages(src, indices);
  for (const p of pages) out.addPage(p);
  return {
    buffer: Buffer.from(await out.save()),
    extractedPages: indices.length,
    totalPages,
  };
}

export async function compressPdf(pdfBuffer) {
  const src = await PDFDocument.load(pdfBuffer, { updateMetadata: false });
  assertSafePdfPageCount(src.getPageCount());
  const compressed = Buffer.from(
    await src.save({ useObjectStreams: true, addDefaultPage: false })
  );
  return {
    buffer: compressed,
    originalBytes: pdfBuffer.length,
    compressedBytes: compressed.length,
  };
}

export async function createZipArchive(files = []) {
  if (!files.length) {
    const err = new Error('Upload at least one file to create a ZIP archive.');
    err.status = 400;
    throw err;
  }
  const zip = new JSZip();
  const usedNames = new Set();
  for (const f of files) {
    let name = sanitizeFilename(f.originalname);
    let counter = 1;
    while (usedNames.has(name)) {
      const ext = path.extname(name);
      const base = path.basename(name, ext);
      name = `${base}_${counter}${ext}`;
      counter += 1;
    }
    usedNames.add(name);
    zip.file(name, f.buffer);
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

export function isSafeZipEntryPath(entryName = '') {
  if (!entryName || typeof entryName !== 'string') return false;
  if (entryName.includes('\0') || entryName.includes('\\')) return false;
  if (entryName.startsWith('/') || /^[a-zA-Z]:/.test(entryName)) return false;
  const normalized = path.posix.normalize(entryName);
  if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    return false;
  }
  return true;
}

const MAX_ZIP_COMPRESSION_RATIO = 100;

async function readZipEntryWithLimit(entry, remainingBytes) {
  const declaredCompressed = Number(entry?._data?.compressedSize || 0);
  const declaredUncompressed = Number(entry?._data?.uncompressedSize || 0);
  if (declaredUncompressed > remainingBytes) {
    const err = new Error('ZIP archive exceeds the 25 MB uncompressed extraction limit.');
    err.status = 400;
    throw err;
  }
  if (
    declaredCompressed > 0 &&
    declaredUncompressed > 1024 * 1024 &&
    declaredUncompressed / declaredCompressed > MAX_ZIP_COMPRESSION_RATIO
  ) {
    const err = new Error('Suspicious ZIP compression ratio rejected (potential ZIP bomb).');
    err.status = 400;
    throw err;
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let readBytes = 0;
    let settled = false;
    const stream = entry.nodeStream('nodebuffer');
    stream.on('data', (chunk) => {
      if (settled) return;
      readBytes += chunk.length;
      if (readBytes > remainingBytes) {
        settled = true;
        stream.destroy();
        const err = new Error('ZIP archive exceeds the 25 MB uncompressed extraction limit.');
        err.status = 400;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    stream.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
  });
}

export async function extractZipArchiveSafely(zipBuffer) {
  const zip = await JSZip.loadAsync(zipBuffer);
  const extracted = [];
  let totalBytes = 0;

  for (const [entryPath, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    if (!isSafeZipEntryPath(entryPath)) {
      const err = new Error(`Unsafe ZIP entry path rejected: "${entryPath}"`);
      err.status = 400;
      throw err;
    }
    if (extracted.length >= MAX_ZIP_EXTRACT_FILES) {
      const err = new Error(`ZIP archive exceeds the ${MAX_ZIP_EXTRACT_FILES}-file extraction limit.`);
      err.status = 400;
      throw err;
    }
    const buf = await readZipEntryWithLimit(entry, MAX_ZIP_EXTRACT_TOTAL_BYTES - totalBytes);
    totalBytes += buf.length;
    extracted.push({
      path: entryPath,
      name: path.posix.basename(entryPath),
      sizeBytes: buf.length,
      base64: buf.toString('base64'),
    });
  }

  return extracted;
}
