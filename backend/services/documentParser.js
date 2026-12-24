import path from 'node:path';
import { createRequire } from 'node:module';
import mammoth from 'mammoth';
import ExcelJS from 'exceljs';
import { PDFDocument } from 'pdf-lib';
import { assertSafePdfPageCount, assertSafeZipArchive } from './zipSafety.js';

const require = createRequire(import.meta.url);
const { PDFParse } = require('pdf-parse');

export const MAX_DOCUMENT_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB
export const ALLOWED_DOCUMENT_EXTENSIONS = new Set(['.pdf', '.docx', '.txt', '.xlsx']);

export function sanitizeDocFilename(rawName) {
  const base = path.basename(String(rawName || 'document.txt'));
  return base.replace(/[^\w.\-() ]+/g, '_').slice(0, 140) || 'document.txt';
}

function validateMagicBytes(ext, buffer) {
  if (!buffer || buffer.length === 0) return false;
  if (ext === '.pdf') {
    return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  }
  if (ext === '.docx' || ext === '.xlsx') {
    // ZIP-based Office Open XML starts with PK\x03\x04 (or PK\x05\x06 for empty)
    return buffer[0] === 0x50 && buffer[1] === 0x4b;
  }
  if (ext === '.txt') {
    return !buffer.includes(0);
  }
  return false;
}

/**
 * Extract structured text and metadata from an uploaded PDF, DOCX, TXT, or XLSX buffer.
 */
export async function parseUploadedDocument(file) {
  if (!file || !file.buffer) {
    const err = new Error('No document file was uploaded.');
    err.status = 400;
    throw err;
  }

  const safeName = sanitizeDocFilename(file.originalname);
  const ext = path.extname(safeName).toLowerCase();

  if (!ALLOWED_DOCUMENT_EXTENSIONS.has(ext)) {
    const err = new Error(
      `Unsupported document format "${ext || 'unknown'}". Supported formats: PDF, DOCX, TXT, XLSX.`
    );
    err.status = 400;
    throw err;
  }

  if (file.size > MAX_DOCUMENT_SIZE_BYTES) {
    const err = new Error(`Document ${safeName} exceeds the 10 MB size limit.`);
    err.status = 400;
    throw err;
  }

  if (!validateMagicBytes(ext, file.buffer)) {
    const err = new Error(
      `File ${safeName} does not match the expected ${ext.toUpperCase()} file signature.`
    );
    err.status = 400;
    throw err;
  }

  if (ext === '.txt') {
    const text = file.buffer.toString('utf8').trim();
    if (!text) {
      const err = new Error(`File ${safeName} is empty.`);
      err.status = 400;
      throw err;
    }
    return {
      filename: safeName,
      fileType: 'txt',
      sizeBytes: file.size,
      extractedText: text,
      metadata: {
        charCount: text.length,
        lineCount: text.split(/\r?\n/).length,
      },
    };
  }

  if (ext === '.pdf') {
    try {
      const metaDoc = await PDFDocument.load(file.buffer, { ignoreEncryption: true, updateMetadata: false });
      assertSafePdfPageCount(metaDoc.getPageCount());
    } catch (metaErr) {
      if (metaErr?.status === 400) throw metaErr;
      // Fall through to pdf-parse if pdf-lib cannot inspect metadata header
    }
    const parser = new PDFParse({ data: file.buffer });
    try {
      const result = await parser.getText();
      assertSafePdfPageCount(result?.total || 0);
      const text = String(result?.text || '')
        .replace(/--\s*\d+\s+of\s+\d+\s*--/g, '')
        .trim();

      if (!text || text.length < 5) {
        return {
          filename: safeName,
          fileType: 'pdf',
          sizeBytes: file.size,
          extractedText: '',
          metadata: {
            pageCount: result?.total || 0,
            charCount: 0,
            isScannedPdf: true,
            warning:
              'This PDF appears to be a scanned or image-only PDF with no extractable text. Scanned PDF OCR is not supported yet.',
          },
        };
      }

      return {
        filename: safeName,
        fileType: 'pdf',
        sizeBytes: file.size,
        extractedText: text,
        metadata: {
          pageCount: result?.total || 1,
          charCount: text.length,
          isScannedPdf: false,
        },
      };
    } finally {
      await parser.destroy().catch(() => {});
    }
  }

  if (ext === '.docx') {
    await assertSafeZipArchive(file.buffer, { label: safeName });
    const result = await mammoth.extractRawText({ buffer: file.buffer });
    const text = String(result?.value || '').trim();
    if (!text) {
      const err = new Error(`No readable text found inside ${safeName}.`);
      err.status = 400;
      throw err;
    }
    return {
      filename: safeName,
      fileType: 'docx',
      sizeBytes: file.size,
      extractedText: text,
      metadata: {
        charCount: text.length,
        warnings: result?.messages?.length || 0,
      },
    };
  }

  // XLSX
  await assertSafeZipArchive(file.buffer, { label: safeName });
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(file.buffer);
  const sheetsSummary = [];
  const textSections = [];

  workbook.eachSheet((worksheet) => {
    const rows = [];
    worksheet.eachRow({ includeEmpty: false }, (row) => {
      const values = row.values
        .slice(1)
        .map((cell) => {
          if (cell === null || cell === undefined) return '';
          if (typeof cell === 'object') {
            if (cell.result !== undefined) return `${cell.result} (formula: =${cell.formula})`;
            if (cell.text !== undefined) return cell.text;
            if (cell instanceof Date) return cell.toISOString().split('T')[0];
            return JSON.stringify(cell);
          }
          return String(cell);
        });
      rows.push(values);
    });

    sheetsSummary.push({
      name: worksheet.name,
      rowCount: rows.length,
      columnCount: worksheet.columnCount,
    });

    const formattedRows = rows.map((r) => r.join(' | ')).join('\n');
    textSections.push(`### Worksheet: ${worksheet.name} (${rows.length} rows)\n${formattedRows}`);
  });

  const extractedText = textSections.join('\n\n').trim();
  if (!extractedText) {
    const err = new Error(`Workbook ${safeName} contains no readable cells.`);
    err.status = 400;
    throw err;
  }

  return {
    filename: safeName,
    fileType: 'xlsx',
    sizeBytes: file.size,
    extractedText,
    metadata: {
      sheetCount: sheetsSummary.length,
      sheets: sheetsSummary,
      charCount: extractedText.length,
    },
  };
}
