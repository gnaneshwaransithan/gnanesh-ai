import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import mammoth from 'mammoth';
import db, { getAllSettings } from '../database/db.js';
import { safeJsonParse } from './projectController.js';
import { parseUploadedDocument } from '../services/documentParser.js';
import { runDocumentAi } from '../services/documentAiService.js';
import { sanitizeDocxPreviewHtml } from '../utils/htmlSanitizer.js';
import { assertSafeZipArchive } from '../services/zipSafety.js';
import {
  GENERATED_DOCS_DIR,
  SUPPORTED_OUTPUT_FORMATS,
  SUPPORTED_TEMPLATES,
  planDocumentContent,
  renderAndSaveDocument,
} from '../services/documentGenerator.js';
import {
  generateAdvancedDocument,
  regenerateDocumentSection,
} from '../services/advancedDocumentArchitect.js';
import {
  categoryFileExists,
  deleteCategoryFile,
  readCategoryFile,
  storeCategoryFile,
} from '../services/objectStorageService.js';

const DOWNLOAD_MIME_TYPES = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  txt: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
};

const UPLOADED_DOCS_DIR = path.resolve(path.dirname(GENERATED_DOCS_DIR), 'uploaded-docs');
fs.mkdirSync(UPLOADED_DOCS_DIR, { recursive: true });

function getUploadedDocPath(id, fileType) {
  const safeId = path.basename(String(id || '')).replace(/[^a-zA-Z0-9_-]/g, '');
  const safeExt = String(fileType || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!safeId || !safeExt) return null;
  return path.join(UPLOADED_DOCS_DIR, `${safeId}.${safeExt}`);
}

async function buildDocxHtmlPreview(buffer) {
  if (!buffer) return '';
  try {
    await assertSafeZipArchive(buffer, { label: 'DOCX preview' });
    const result = await mammoth.convertToHtml({ buffer });
    return sanitizeDocxPreviewHtml(String(result?.value || ''));
  } catch {
    return '';
  }
}

export async function uploadDocument(req, res, next) {
  try {
    const parsed = await parseUploadedDocument(req.file);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    const filePath = getUploadedDocPath(id, parsed.fileType);
    const uploadFileName = filePath ? path.basename(filePath) : '';
    let storedObject = null;

    // Store object BEFORE inserting DB record to prevent orphan DB rows on storage failure
    if (uploadFileName && req.file?.buffer) {
      storedObject = await storeCategoryFile({
        category: 'uploaded-docs',
        filename: uploadFileName,
        buffer: req.file.buffer,
        contentType: DOWNLOAD_MIME_TYPES[parsed.fileType] || 'application/octet-stream',
        maxBytes: 10 * 1024 * 1024,
        localDir: UPLOADED_DOCS_DIR,
        ownerUserId: req.user.id,
      });
    }

    try {
      await db.execute(
        `INSERT INTO documents (id, user_id, filename, file_type, size_bytes, extracted_text, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          req.user.id,
          parsed.filename,
          parsed.fileType,
          parsed.sizeBytes,
          parsed.extractedText,
          JSON.stringify(parsed.metadata),
          now,
        ]
      );
    } catch (dbErr) {
      // Roll back stored object if DB insert fails so no orphan R2/local file remains
      if (storedObject && uploadFileName) {
        await deleteCategoryFile({
          category: 'uploaded-docs',
          filename: uploadFileName,
          localDir: UPLOADED_DOCS_DIR,
          ownerUserId: req.user.id,
        }).catch((rollbackErr) => {
          console.warn('[Storage] Rollback delete failed after DB insert error:', {
            key: `uploaded-docs/${uploadFileName}`,
            code: rollbackErr?.code || 'DELETE_FAILED',
          });
        });
      }
      throw dbErr;
    }

    const htmlPreview =
      parsed.fileType === 'docx' && req.file?.buffer
        ? await buildDocxHtmlPreview(req.file.buffer)
        : '';

    return res.status(201).json({
      document: {
        id,
        filename: parsed.filename,
        fileType: parsed.fileType,
        sizeBytes: parsed.sizeBytes,
        metadata: parsed.metadata,
        preview: parsed.extractedText.slice(0, 1200),
        hasOriginalFile: Boolean(filePath),
        fileUrl: filePath ? `/api/documents/${id}/file` : '',
        htmlPreview,
        createdAt: now,
      },
    });
  } catch (err) {
    return next(err);
  }
}

export async function listDocuments(req, res, next) {
  try {
    const rows = await db.query(
      `SELECT id, filename, file_type, size_bytes, metadata_json, substr(extracted_text, 1, 500) as preview, created_at
       FROM documents
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT 50`,
      [req.user.id]
    );

    const documents = rows.map((r) => ({
      id: r.id,
      filename: r.filename,
      fileType: r.file_type,
      sizeBytes: r.size_bytes,
      metadata: safeJsonParse(r.metadata_json, {}, `documents:${r.id}`),
      preview: r.preview || '',
      createdAt: r.created_at,
    }));

    return res.json({ documents });
  } catch (err) {
    return next(err);
  }
}

export async function getDocument(req, res, next) {
  try {
    const row = await db.queryOne(
      `SELECT id, filename, file_type, size_bytes, extracted_text, metadata_json, created_at
       FROM documents
       WHERE id = ? AND user_id = ?`,
      [req.params.id, req.user.id]
    );
    if (!row) {
      return res.status(404).json({ error: 'Document not found.' });
    }
    const filePath = getUploadedDocPath(row.id, row.file_type);
    const uploadFileName = filePath ? path.basename(filePath) : '';
    const hasOriginalFile = uploadFileName
      ? await categoryFileExists({
          category: 'uploaded-docs',
          filename: uploadFileName,
          localDir: UPLOADED_DOCS_DIR,
          ownerUserId: req.user.id,
        })
      : false;
    let htmlPreview = '';
    if (row.file_type === 'docx' && hasOriginalFile) {
      try {
        const stored = await readCategoryFile({
          category: 'uploaded-docs',
          filename: uploadFileName,
          localDir: UPLOADED_DOCS_DIR,
          ownerUserId: req.user.id,
        });
        if (stored?.buffer) {
          htmlPreview = await buildDocxHtmlPreview(stored.buffer);
        }
      } catch {
        htmlPreview = '';
      }
    }

    return res.json({
      document: {
        id: row.id,
        filename: row.filename,
        fileType: row.file_type,
        sizeBytes: row.size_bytes,
        extractedText: row.extracted_text,
        metadata: safeJsonParse(row.metadata_json, {}, `document:${row.id}`),
        hasOriginalFile,
        fileUrl: hasOriginalFile ? `/api/documents/${row.id}/file` : '',
        htmlPreview,
        createdAt: row.created_at,
      },
    });
  } catch (err) {
    return next(err);
  }
}

export async function getDocumentFile(req, res, next) {
  try {
    const row = await db.queryOne(
      `SELECT id, filename, file_type
       FROM documents
       WHERE id = ? AND user_id = ?`,
      [req.params.id, req.user.id]
    );
    if (!row) {
      return res.status(404).json({ error: 'Document not found.' });
    }
    const filePath = getUploadedDocPath(row.id, row.file_type);
    const uploadFileName = filePath ? path.basename(filePath) : '';
    if (!uploadFileName) {
      return res.status(404).json({ error: 'Original document file is not available.' });
    }
    const stored = await readCategoryFile({
      category: 'uploaded-docs',
      filename: uploadFileName,
      localDir: UPLOADED_DOCS_DIR,
      ownerUserId: req.user.id,
    });
    if (!stored?.buffer) {
      return res.status(404).json({ error: 'Original document file is not available.' });
    }
    const mimeType = DOWNLOAD_MIME_TYPES[row.file_type] || 'application/octet-stream';
    const safeFilename = path.basename(String(row.filename || `document.${row.file_type}`)).replace(/["\r\n]/g, '_');
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${safeFilename}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(stored.buffer);
  } catch (err) {
    return next(err);
  }
}

export async function deleteDocument(req, res, next) {
  try {
    const existing = await db.queryOne(
      'SELECT id, file_type FROM documents WHERE id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );
    const result = await db.execute('DELETE FROM documents WHERE id = ? AND user_id = ?', [
      req.params.id,
      req.user.id,
    ]);
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Document not found.' });
    }
    if (existing) {
      const filePath = getUploadedDocPath(existing.id, existing.file_type);
      const uploadFileName = filePath ? path.basename(filePath) : '';
      if (uploadFileName) {
        deleteCategoryFile({
          category: 'uploaded-docs',
          filename: uploadFileName,
          localDir: UPLOADED_DOCS_DIR,
          ownerUserId: req.user.id,
        }).catch(() => {});
      }
    }
    return res.json({ deleted: true, id: req.params.id });
  } catch (err) {
    return next(err);
  }
}

export async function askDocument(req, res, next) {
  try {
    const settings = await getAllSettings(req.user.id);
    const {
      documentId,
      secondDocumentId = null,
      action = 'ask',
      question = '',
      history = [],
      model: requestedModel,
      stream = settings.streamResponses,
    } = req.body || {};

    if (!documentId) {
      return res.status(400).json({ error: 'documentId is required.' });
    }

    const docA = await db.queryOne(
      'SELECT id, filename, file_type, extracted_text, metadata_json FROM documents WHERE id = ? AND user_id = ?',
      [documentId, req.user.id]
    );
    if (!docA) {
      return res.status(404).json({ error: 'Document not found.' });
    }

    const metaA = safeJsonParse(docA.metadata_json, {}, `askDocument:${docA.id}`);
    if (metaA.isScannedPdf && !docA.extracted_text) {
      return res.status(400).json({
        error:
          metaA.warning ||
          'This PDF contains no extractable text (scanned PDF OCR is not supported yet).',
      });
    }

    let docB = null;
    if (action === 'compare' || secondDocumentId) {
      if (!secondDocumentId) {
        return res.status(400).json({ error: 'Select a second document to compare.' });
      }
      docB = await db.queryOne(
        'SELECT id, filename, file_type, extracted_text FROM documents WHERE id = ? AND user_id = ?',
        [secondDocumentId, req.user.id]
      );
      if (!docB) {
        return res.status(404).json({ error: 'Second document not found.' });
      }
    }

    if (!stream) {
      const answer = await runDocumentAi({
        settings,
        requestedModel,
        action,
        question,
        docA,
        docB,
        history,
        stream: false,
      });
      return res.json({ answer });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    req.socket?.setNoDelay?.(true);
    res.flushHeaders?.();

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abortController.abort();
    });

    const sendEvent = (event, payload) => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
      }
    };

    try {
      const fullAnswer = await runDocumentAi({
        settings,
        requestedModel,
        action,
        question,
        docA,
        docB,
        history,
        stream: true,
        signal: abortController.signal,
        onToken: (token) => sendEvent('token', { token }),
      });

      sendEvent('done', { answer: fullAnswer });
      return res.end();
    } catch (streamErr) {
      if (abortController.signal.aborted) {
        return res.end();
      }
      sendEvent('error', { error: streamErr.message || 'Document AI failed.' });
      return res.end();
    }
  } catch (err) {
    return next(err);
  }
}

export async function planGeneratedDocument(req, res, next) {
  try {
    const settings = await getAllSettings(req.user.id);
    const {
      instructions = '',
      format = 'pdf',
      template = 'professional',
      model: requestedModel,
    } = req.body || {};

    const cleanInstructions = String(instructions || '').trim();
    if (!cleanInstructions) {
      return res.status(400).json({ error: 'Instructions or source text are required.' });
    }
    if (!SUPPORTED_OUTPUT_FORMATS.has(format)) {
      return res.status(400).json({ error: `Unsupported output format: ${format}` });
    }
    const cleanTemplate = SUPPORTED_TEMPLATES.has(template) ? template : 'professional';

    const contentJson = await planDocumentContent({
      instructions: cleanInstructions,
      format,
      template: cleanTemplate,
      settings,
      requestedModel,
    });

    return res.json({ contentJson, format, template: cleanTemplate });
  } catch (err) {
    return next(err);
  }
}

export async function exportGeneratedDocument(req, res, next) {
  try {
    const { format = 'pdf', template = 'professional', contentJson } = req.body || {};
    if (!contentJson || typeof contentJson !== 'object') {
      return res.status(400).json({ error: 'contentJson is required to export a document.' });
    }
    if (!SUPPORTED_OUTPUT_FORMATS.has(format)) {
      return res.status(400).json({ error: `Unsupported output format: ${format}` });
    }

    const rendered = await renderAndSaveDocument({
      contentJson,
      format,
      template,
    });

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const title = String(contentJson.title || 'Generated Document').slice(0, 140);

    await db.execute(
      `INSERT INTO generated_documents (id, user_id, title, format, template, content_json, filename, size_bytes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        req.user.id,
        title,
        rendered.format,
        rendered.template,
        JSON.stringify(contentJson),
        rendered.filename,
        rendered.sizeBytes,
        now,
      ]
    );

    return res.status(201).json({
      generated: {
        id,
        title,
        format: rendered.format,
        template: rendered.template,
        sizeBytes: rendered.sizeBytes,
        downloadUrl: `/api/documents/generated/${id}/download`,
        createdAt: now,
      },
    });
  } catch (err) {
    return next(err);
  }
}

export async function listGeneratedDocuments(req, res, next) {
  try {
    const rows = await db.query(
      `SELECT id, title, format, template, size_bytes, content_json, created_at
       FROM generated_documents
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT 50`,
      [req.user.id]
    );

    const generated = rows.map((r) => ({
      id: r.id,
      title: r.title,
      format: r.format,
      template: r.template,
      sizeBytes: r.size_bytes,
      contentJson: safeJsonParse(r.content_json, null, `generated_documents:${r.id}`),
      downloadUrl: `/api/documents/generated/${r.id}/download`,
      createdAt: r.created_at,
    }));

    return res.json({ generated });
  } catch (err) {
    return next(err);
  }
}

export async function downloadGeneratedDocument(req, res, next) {
  try {
    const row = await db.queryOne(
      `SELECT id, title, format, template, content_json, filename
       FROM generated_documents
       WHERE id = ? AND user_id = ?`,
      [req.params.id, req.user.id]
    );
    if (!row) {
      return res.status(404).json({ error: 'Generated document not found.' });
    }

    let safeFile = path.basename(row.filename);
    let stored = await readCategoryFile({
      category: 'generated-docs',
      filename: safeFile,
      localDir: GENERATED_DOCS_DIR,
      ownerUserId: req.user.id,
    });

    // Recovery if missing in storage (e.g. legacy ephemeral disk restarts): re-render from persisted DB content_json
    if (!stored?.buffer) {
      if (!row.content_json) {
        return res.status(404).json({ error: 'Generated file is no longer available.' });
      }
      const parsedContent = safeJsonParse(row.content_json, null, `downloadGeneratedDocument:${row.id}`);
      if (!parsedContent) {
        return res.status(404).json({ error: 'Generated document content is unavailable.' });
      }
      const recovered = await renderAndSaveDocument({
        contentJson: parsedContent,
        format: row.format,
        template: row.template || 'professional',
      });
      safeFile = path.basename(recovered.filename);
      await db.execute(
        'UPDATE generated_documents SET filename = ?, size_bytes = ? WHERE id = ? AND user_id = ?',
        [safeFile, recovered.sizeBytes, row.id, req.user.id]
      );
      stored = recovered.buffer
        ? { buffer: recovered.buffer }
        : await readCategoryFile({
            category: 'generated-docs',
            filename: safeFile,
            localDir: GENERATED_DOCS_DIR,
            ownerUserId: req.user.id,
          });
    }

    if (!stored?.buffer) {
      return res.status(404).json({ error: 'Generated file is unavailable.' });
    }

    const downloadName = `${row.title.replace(/[^\w.\- ]+/g, '_') || 'document'}.${row.format}`;
    res.setHeader('Content-Type', DOWNLOAD_MIME_TYPES[row.format] || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(stored.buffer);
  } catch (err) {
    return next(err);
  }
}

export async function deleteGeneratedDocument(req, res, next) {
  try {
    const row = await db.queryOne(
      'SELECT id, filename FROM generated_documents WHERE id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );
    if (!row) {
      return res.status(404).json({ error: 'Generated document not found.' });
    }

    await db.execute('DELETE FROM generated_documents WHERE id = ? AND user_id = ?', [
      req.params.id,
      req.user.id,
    ]);

    const safeFile = path.basename(row.filename);
    await deleteCategoryFile({
      category: 'generated-docs',
      filename: safeFile,
      localDir: GENERATED_DOCS_DIR,
      ownerUserId: req.user.id,
    }).catch(() => {});

    return res.json({ deleted: true, id: req.params.id });
  } catch (err) {
    return next(err);
  }
}

export async function generateAdvancedDocumentHandler(req, res, next) {
  try {
    const settings = await getAllSettings(req.user.id);
    const {
      instructions = '',
      documentType = 'auto',
      requestedPages = 5,
      language = 'auto',
      detailLevel = 'detailed',
      designStyle = 'auto',
      includeDiagrams = true,
      includeMindMaps = true,
      includeRoadmaps = true,
      includeIllustrations = true,
      model: requestedModel,
      stream = true,
    } = req.body || {};

    const cleanInstructions = String(instructions || '').trim();
    if (!cleanInstructions) {
      return res.status(400).json({ error: 'Topic or instructions are required.' });
    }

    if (!stream) {
      const documentData = await generateAdvancedDocument({
        instructions: cleanInstructions,
        documentType,
        requestedPages,
        language,
        detailLevel,
        designStyle,
        includeDiagrams,
        includeMindMaps,
        includeRoadmaps,
        includeIllustrations,
        settings,
        requestedModel,
      });
      return res.json({ document: documentData });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    req.socket?.setNoDelay?.(true);
    res.flushHeaders?.();

    const abortController = new AbortController();
    const sendEvent = (event, payload) => {
      if (!res.writableEnded) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
      }
    };

    const heartbeatTimer = setInterval(() => {
      if (!res.writableEnded && !abortController.signal.aborted) {
        res.write(': keepalive\n\n');
      }
    }, 15000);

    res.on('close', () => {
      clearInterval(heartbeatTimer);
      if (!res.writableEnded) abortController.abort();
    });

    try {
      const documentData = await generateAdvancedDocument({
        instructions: cleanInstructions,
        documentType,
        requestedPages,
        language,
        detailLevel,
        designStyle,
        includeDiagrams,
        includeMindMaps,
        includeRoadmaps,
        includeIllustrations,
        settings,
        requestedModel,
        signal: abortController.signal,
        onProgress: (progress) => sendEvent('progress', progress),
      });

      sendEvent('done', { document: documentData });
      return res.end();
    } catch (genErr) {
      if (abortController.signal.aborted) {
        return res.end();
      }
      sendEvent('error', {
        error: genErr.message || 'Advanced document generation failed.',
        status: genErr.status || 500,
      });
      return res.end();
    } finally {
      clearInterval(heartbeatTimer);
    }
  } catch (err) {
    return next(err);
  }
}

export async function regenerateDocumentSectionHandler(req, res, next) {
  try {
    const settings = await getAllSettings(req.user.id);
    const { documentData, sectionIndex, customInstruction = '', model: requestedModel } = req.body || {};

    const result = await regenerateDocumentSection({
      documentData,
      sectionIndex,
      customInstruction,
      settings,
      requestedModel,
    });

    return res.json(result);
  } catch (err) {
    return next(err);
  }
}
