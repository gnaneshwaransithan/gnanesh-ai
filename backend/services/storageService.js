import fs from 'node:fs';
import path from 'node:path';
import db from '../database/db.js';
import { GENERATED_IMAGES_DIR } from './imageService.js';
import { GENERATED_DOCS_DIR } from './documentGenerator.js';
import { getActiveStorageProvider, getCategoryFileSize } from './objectStorageService.js';

const UPLOADED_DOCS_DIR = path.resolve(path.dirname(GENERATED_DOCS_DIR), 'uploaded-docs');
const STORAGE_HEAD_CONCURRENCY = 5;

function utf8Bytes(str) {
  if (!str) return 0;
  return Buffer.byteLength(String(str), 'utf8');
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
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
 * Uses bounded-concurrency R2 HEAD requests in R2 mode and local stat in local mode.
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
    env = process.env,
    fetchImpl = fetch,
  } = {}
) {
  if (!userId) {
    const err = new Error('User ID is required for storage calculation.');
    err.status = 400;
    throw err;
  }

  const storageProvider = getActiveStorageProvider(env);
  const useR2 = storageProvider === 'r2';
  const usePgBlob = storageProvider === 'postgres';
  const useRemoteBlob = useR2 || usePgBlob;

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
  const docItems = [];
  for (const row of documentRows || []) {
    documentsDbBytes += utf8Bytes(row.extracted_text) + utf8Bytes(row.metadata_json);
    const docPath = resolveUploadedDocPath(row.id, row.file_type, uploadedDocsDir);
    if (docPath) docItems.push({ docPath, filename: path.basename(docPath) });
  }
  const docSizes = await mapWithConcurrency(docItems, STORAGE_HEAD_CONCURRENCY, (item) =>
    useRemoteBlob
      ? getCategoryFileSize({
          category: 'uploaded-docs',
          filename: item.filename,
          localDir: uploadedDocsDir,
          ownerUserId: userId,
          dbClient,
          env,
          fetchImpl,
        })
      : safeFileSize(item.docPath, fsPromises)
  );
  const documentsFileBytes = docSizes.reduce((a, b) => a + b, 0);

  let generatedDocsDbBytes = 0;
  const genNames = [];
  for (const row of generatedDocRows || []) {
    generatedDocsDbBytes += utf8Bytes(row.content_json);
    const safeName = path.basename(String(row.filename || ''));
    if (safeName) genNames.push(safeName);
  }
  const genSizes = await mapWithConcurrency(genNames, STORAGE_HEAD_CONCURRENCY, (safeName) =>
    useRemoteBlob
      ? getCategoryFileSize({
          category: 'generated-docs',
          filename: safeName,
          localDir: generatedDocsDir,
          ownerUserId: userId,
          dbClient,
          env,
          fetchImpl,
        })
      : safeFileSize(path.join(generatedDocsDir, safeName), fsPromises)
  );
  const generatedDocsFileBytes = genSizes.reduce((a, b) => a + b, 0);

  const imgNames = (imageRows || [])
    .map((r) => path.basename(String(r.filename || '')))
    .filter(Boolean);
  const imgSizes = await mapWithConcurrency(imgNames, STORAGE_HEAD_CONCURRENCY, (safeName) =>
    useRemoteBlob
      ? getCategoryFileSize({
          category: 'generated-images',
          filename: safeName,
          localDir: generatedImagesDir,
          ownerUserId: userId,
          dbClient,
          env,
          fetchImpl,
        })
      : safeFileSize(path.join(generatedImagesDir, safeName), fsPromises)
  );
  const imagesFileBytes = imgSizes.reduce((a, b) => a + b, 0);

  const databaseBytes = projectsDbBytes + documentsDbBytes + generatedDocsDbBytes;
  const fileBytes = documentsFileBytes + generatedDocsFileBytes + imagesFileBytes;
  const totalBytes = databaseBytes + fileBytes;
  const isPostgres = Boolean(dbClient.isPostgres);
  const dbLabel = isPostgres ? 'Cloud PostgreSQL' : 'Local SQLite';

  return {
    totalBytes,
    databaseBytes,
    fileBytes,
    quotaBytes: null,
    databaseType: isPostgres ? 'postgresql' : 'sqlite',
    storageProvider,
    storageLocation: useR2
      ? `${dbLabel} + Cloudflare R2`
      : usePgBlob
        ? `${dbLabel} (Persistent Blobs)`
        : dbLabel,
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
