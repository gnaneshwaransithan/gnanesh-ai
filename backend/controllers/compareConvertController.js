import path from 'node:path';
import {
  compareDocuments,
  comparePdfs,
  compressPdf,
  convertDocxToPdf,
  convertImagesToPdf,
  convertPdfToDocx,
  createZipArchive,
  extractZipArchiveSafely,
  mergePdfs,
  sanitizeFilename,
  splitPdf,
  validateMagicBytes,
} from '../services/compareConvertService.js';

function assertFilesValid(files, allowedExts) {
  if (!Array.isArray(files) || files.length === 0) {
    const err = new Error('Please upload at least one file.');
    err.status = 400;
    throw err;
  }
  for (const f of files) {
    const ext = path.extname(sanitizeFilename(f.originalname)).toLowerCase();
    if (allowedExts && !allowedExts.has(ext)) {
      const err = new Error(`Unsupported file "${f.originalname}".`);
      err.status = 400;
      throw err;
    }
    if (allowedExts && !validateMagicBytes(ext, f.buffer)) {
      const err = new Error(`File "${f.originalname}" failed magic-byte validation for ${ext}.`);
      err.status = 400;
      throw err;
    }
  }
}

export async function comparePdfsHandler(req, res, next) {
  try {
    const files = req.files || [];
    if (files.length !== 2) {
      return res.status(400).json({ error: 'Please upload exactly 2 PDF files to compare.' });
    }
    assertFilesValid(files, new Set(['.pdf']));
    const result = await comparePdfs(files[0], files[1]);
    return res.json({ comparison: result });
  } catch (err) {
    return next(err);
  }
}

export async function compareDocumentsHandler(req, res, next) {
  try {
    const files = req.files || [];
    if (files.length !== 2) {
      return res.status(400).json({ error: 'Please upload exactly 2 documents to compare.' });
    }
    assertFilesValid(files, new Set(['.txt', '.md', '.csv', '.docx', '.pdf']));
    const result = await compareDocuments(files[0], files[1]);
    return res.json({ comparison: result });
  } catch (err) {
    return next(err);
  }
}

export async function convertFilesHandler(req, res, next) {
  try {
    const action = String(req.body?.action || '').trim();
    const files = req.files || [];

    if (action === 'pdf-to-docx') {
      assertFilesValid(files, new Set(['.pdf']));
      const buf = await convertPdfToDocx(files[0].buffer);
      const outName = `${path.basename(sanitizeFilename(files[0].originalname), '.pdf')}.docx`;
      return res.json({
        filename: outName,
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        base64: buf.toString('base64'),
        sizeBytes: buf.length,
      });
    }

    if (action === 'docx-to-pdf') {
      assertFilesValid(files, new Set(['.docx']));
      const buf = await convertDocxToPdf(files[0].buffer);
      const outName = `${path.basename(sanitizeFilename(files[0].originalname), '.docx')}.pdf`;
      return res.json({
        filename: outName,
        mimeType: 'application/pdf',
        base64: buf.toString('base64'),
        sizeBytes: buf.length,
      });
    }

    if (action === 'images-to-pdf') {
      assertFilesValid(files, new Set(['.png', '.jpg', '.jpeg']));
      const buf = await convertImagesToPdf(files);
      return res.json({
        filename: `images-combined-${Date.now()}.pdf`,
        mimeType: 'application/pdf',
        base64: buf.toString('base64'),
        sizeBytes: buf.length,
      });
    }

    if (action === 'merge-pdfs') {
      assertFilesValid(files, new Set(['.pdf']));
      const buf = await mergePdfs(files);
      return res.json({
        filename: `merged-${Date.now()}.pdf`,
        mimeType: 'application/pdf',
        base64: buf.toString('base64'),
        sizeBytes: buf.length,
      });
    }

    if (action === 'split-pdf') {
      assertFilesValid(files, new Set(['.pdf']));
      const pageRange = String(req.body?.pageRange || '1').trim();
      const splitRes = await splitPdf(files[0].buffer, pageRange);
      return res.json({
        filename: `split-${Date.now()}.pdf`,
        mimeType: 'application/pdf',
        base64: splitRes.buffer.toString('base64'),
        sizeBytes: splitRes.buffer.length,
        meta: { extractedPages: splitRes.extractedPages, totalPages: splitRes.totalPages },
      });
    }

    if (action === 'compress-pdf') {
      assertFilesValid(files, new Set(['.pdf']));
      const compRes = await compressPdf(files[0].buffer);
      return res.json({
        filename: `compressed-${sanitizeFilename(files[0].originalname)}`,
        mimeType: 'application/pdf',
        base64: compRes.buffer.toString('base64'),
        sizeBytes: compRes.compressedBytes,
        meta: {
          originalBytes: compRes.originalBytes,
          compressedBytes: compRes.compressedBytes,
        },
      });
    }

    if (action === 'pdf-to-zip') {
      assertFilesValid(files, new Set(['.pdf']));
      const buf = await createZipArchive([files[0]]);
      const outName = `${path.basename(sanitizeFilename(files[0].originalname), '.pdf')}.zip`;
      return res.json({
        filename: outName,
        mimeType: 'application/zip',
        base64: buf.toString('base64'),
        sizeBytes: buf.length,
      });
    }

    if (action === 'docx-to-zip') {
      assertFilesValid(files, new Set(['.docx']));
      const buf = await createZipArchive([files[0]]);
      const outName = `${path.basename(sanitizeFilename(files[0].originalname), '.docx')}.zip`;
      return res.json({
        filename: outName,
        mimeType: 'application/zip',
        base64: buf.toString('base64'),
        sizeBytes: buf.length,
      });
    }

    if (action === 'create-zip') {
      if (!files.length) return res.status(400).json({ error: 'Upload at least 1 file.' });
      const buf = await createZipArchive(files);
      return res.json({
        filename: `archive-${Date.now()}.zip`,
        mimeType: 'application/zip',
        base64: buf.toString('base64'),
        sizeBytes: buf.length,
      });
    }

    if (action === 'extract-zip') {
      assertFilesValid(files, new Set(['.zip']));
      const entries = await extractZipArchiveSafely(files[0].buffer);
      return res.json({ entries });
    }

    return res.status(400).json({ error: 'Unsupported conversion action.' });
  } catch (err) {
    return next(err);
  }
}
