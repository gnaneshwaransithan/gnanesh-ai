import fs from 'node:fs';
import path from 'node:path';
import db from '../database/db.js';
import { GENERATED_IMAGES_DIR } from './imageService.js';
import { GENERATED_DOCS_DIR } from './documentGenerator.js';

const UPLOADED_DOCS_DIR = path.resolve(path.dirname(GENERATED_DOCS_DIR), 'uploaded-docs');

function utf8Bytes(str) {
  if (!str) return 0;
  return Buffer.byteLength(String(str), 'utf8');
}

async function safeFileSize(filePath, fsPromises = fs.promises) {
  if (!filePath) return 0;
  try {
    const stat = await fsPromises.stat(filePath);
    return stat.isFile() ? Number(stat.size || 0) : 0;
  } catch {
    return 0;
  }
}

function resolveUploadedDocPath(id, fileType, baseDir = UPLOADED_DOCS_DIR) {
  const safeId = path.basename(String(id || '')).replace(/[^a-zA-Z0-9_-]/g, '');
  const safeExt = String(fileType || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!safeId || !safeExt) return null;
  return path.join(baseDir, `${safeId}.${safeExt}`);
}

/**
 * Compute per-account database and physical file storage without double-counting.
 * Returns quotaBytes: null because no enforced account quota exists.
 */
export async function getUserStorageUsage(
  userId,
  {
    dbClient = db,
    fsPromises = fs.promises,
    uploadedDocsDir = UPLOADED_DOCS_DIR,
    generatedDocsDir = GENERATED_DOCS_DIR,
    generatedImagesDir = GENERATED_IMAGES_DIR,
  } = {}
) {
  if (!userId) {
    const err = new Error('User ID is required for storage calculation.');
    err.status = 400;
    throw err;
  }

  const [projectRows, documentRows, generatedDocRows, imageRows] = await Promise.all([
    dbClient.query('SELECT id, files_json FROM projects WHERE user_id = ?', [userId]),
    dbClient.query(
      'SELECT id, file_type, extracted_text, metadata_json FROM documents WHERE user_id = ?',
      [userId]
    ),
    dbClient.query(
      'SELECT id, filename, content_json FROM generated_documents WHERE user_id = ?',
      [userId]
    ),
    dbClient.query('SELECT filename FROM generated_images WHERE user_id = ?', [userId]),
  ]);

  let projectsDbBytes = 0;
  for (const row of projectRows || []) {
    projectsDbBytes += utf8Bytes(row.files_json);
  }

  let documentsDbBytes = 0;
  let documentsFileBytes = 0;
  for (const row of documentRows || []) {
    documentsDbBytes += utf8Bytes(row.extracted_text) + utf8Bytes(row.metadata_json);
    const docPath = resolveUploadedDocPath(row.id, row.file_type, uploadedDocsDir);
    documentsFileBytes += await safeFileSize(docPath, fsPromises);
  }

  let generatedDocsDbBytes = 0;
  let generatedDocsFileBytes = 0;
  for (const row of generatedDocRows || []) {
    generatedDocsDbBytes += utf8Bytes(row.content_json);
    const safeName = path.basename(String(row.filename || ''));
    if (safeName) {
      generatedDocsFileBytes += await safeFileSize(
        path.join(generatedDocsDir, safeName),
        fsPromises
      );
    }
  }

  let imagesFileBytes = 0;
  for (const row of imageRows || []) {
    const safeName = path.basename(String(row.filename || ''));
    if (safeName) {
      imagesFileBytes += await safeFileSize(
        path.join(generatedImagesDir, safeName),
        fsPromises
      );
    }
  }

  const databaseBytes = projectsDbBytes + documentsDbBytes + generatedDocsDbBytes;
  const fileBytes = documentsFileBytes + generatedDocsFileBytes + imagesFileBytes;
  const totalBytes = databaseBytes + fileBytes;
  const isPostgres = Boolean(dbClient.isPostgres);

  return {
    totalBytes,
    databaseBytes,
    fileBytes,
    quotaBytes: null,
    databaseType: isPostgres ? 'postgresql' : 'sqlite',
    storageLocation: isPostgres ? 'Cloud PostgreSQL' : 'Local SQLite',
    breakdown: {
      projects: {
        count: (projectRows || []).length,
        databaseBytes: projectsDbBytes,
        fileBytes: 0,
      },
      uploadedDocuments: {
        count: (documentRows || []).length,
        databaseBytes: documentsDbBytes,
        fileBytes: documentsFileBytes,
      },
      generatedDocuments: {
        count: (generatedDocRows || []).length,
        databaseBytes: generatedDocsDbBytes,
        fileBytes: generatedDocsFileBytes,
      },
      generatedImages: {
        count: (imageRows || []).length,
        databaseBytes: 0,
        fileBytes: imagesFileBytes,
      },
    },
  };
}
