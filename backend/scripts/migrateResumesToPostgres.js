#!/usr/bin/env node
/**
 * Production-safe PostgreSQL BYTEA (file_blobs) migration tool for Gnanesh AI.
 *
 * Migrates DB-referenced local files into `file_blobs` WITHOUT deleting source files:
 *   1. Manual, legacy, and Google Form cached resume PDFs (`shortlist_candidates`)
 *   2. Uploaded Document Studio files (`documents`)
 *   3. Generated & chat reference images (`generated_images`)
 * *(Generated documents auto-regenerate from `generated_documents.content_json`.)*
 *
 * Modes:
 *   (default)   Dry-run: READ ONLY transaction, zero DB writes.
 *   --execute   Transactional inserts into `file_blobs` + optimistic-lock
 *               `shortlist_candidates.resume_storage_path = 'pg://resumes/...'`.
 *
 * Options:
 *   --resumes-dir=<localDir>        Root containing <userId>/<candidateId>.pdf
 *   --uploaded-docs-dir=<localDir>  Root containing <docId>.<ext>
 *   --generated-images-dir=<dir>    Root containing <filename>
 *   --source-path-prefix=<prefix>   Remap DB resume path prefix (e.g. /app/uploads/resumes)
 *                                   safely onto --resumes-dir (traversal-protected)
 *   --report=<path.json>            Write summary JSON report to disk
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  buildObjectKey,
  isPgRef,
  isR2Ref,
  sanitizeKeySegment,
  toPgRef,
} from '../services/objectStorageService.js';
import { resolveSourceLocalPath } from './migrateResumesToR2.js';

const { Pool } = pg;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_RESUMES_DIR = path.resolve(__dirname, '../uploads/resumes');
const DEFAULT_UPLOADED_DOCS_DIR = path.resolve(__dirname, '../data/uploaded-docs');
const DEFAULT_GENERATED_IMAGES_DIR = path.resolve(__dirname, '../data/generated-images');

const MAX_RESUME_BYTES = 5 * 1024 * 1024;
const MAX_DOC_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

const MIME_BY_EXT = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  txt: 'text/plain; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isPdfMagicBytes(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-';
}

function collectDiskFiles(rootDir) {
  const results = [];
  if (!rootDir || !fs.existsSync(rootDir)) return results;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) results.push(path.resolve(full));
    }
  };
  walk(rootDir);
  return results;
}

function safeChildPath(rootDir, filename) {
  const resolvedRoot = path.resolve(rootDir);
  const safeName = path.basename(String(filename || ''));
  if (!safeName || !/^[a-zA-Z0-9._-]+$/.test(safeName)) return null;
  const candidate = path.resolve(resolvedRoot, safeName);
  if (!candidate.startsWith(resolvedRoot + path.sep)) return null;
  return candidate;
}

async function upsertBlobAndVerify(pgClient, { objectKey, userId, category, contentType, buffer, sha256 }) {
  const now = new Date().toISOString();
  await pgClient.query(
    `INSERT INTO file_blobs (object_key, user_id, category, content_type, size_bytes, sha256, data, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (object_key) DO UPDATE SET
       user_id = COALESCE(EXCLUDED.user_id, file_blobs.user_id),
       category = EXCLUDED.category,
       content_type = EXCLUDED.content_type,
       size_bytes = EXCLUDED.size_bytes,
       sha256 = EXCLUDED.sha256,
       data = EXCLUDED.data,
       updated_at = EXCLUDED.updated_at`,
    [objectKey, userId || null, category, contentType, buffer.length, sha256, buffer, now, now]
  );
  const check = await pgClient.query(
    `SELECT size_bytes, sha256 FROM file_blobs WHERE object_key = $1`,
    [objectKey]
  );
  const stored = check.rows?.[0];
  if (!stored || Number(stored.size_bytes) !== buffer.length || stored.sha256 !== sha256) {
    const err = new Error('Stored blob failed post-insert size/SHA-256 verification.');
    err.code = 'BLOB_VERIFY_FAILED';
    throw err;
  }
}

/**
 * Core migration runner. Safe to test with mocked pgClient and temp directories.
 * Never deletes source files from disk.
 */
export async function runPostgresBlobMigration({
  pgClient,
  resumesDir = DEFAULT_RESUMES_DIR,
  uploadedDocsDir = DEFAULT_UPLOADED_DOCS_DIR,
  generatedImagesDir = DEFAULT_GENERATED_IMAGES_DIR,
  sourcePathPrefix = '',
  execute = false,
  logger = null,
} = {}) {
  if (!pgClient || typeof pgClient.query !== 'function') {
    throw new Error('A valid PostgreSQL client (pgClient) is required.');
  }

  const resolvedResumes = path.resolve(resumesDir);
  const resolvedDocs = path.resolve(uploadedDocsDir);
  const resolvedImgs = path.resolve(generatedImagesDir);

  // Validate --source-path-prefix early even if DB returns 0 rows
  if (sourcePathPrefix) {
    resolveSourceLocalPath(
      `${String(sourcePathPrefix).replace(/\/+$/, '')}/probe/probe.pdf`,
      resolvedResumes,
      sourcePathPrefix
    );
  }

  const report = {
    mode: execute ? 'execute' : 'dry-run',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    sourcePathPrefix: sourcePathPrefix || null,
    directories: {
      resumesDir: resolvedResumes,
      uploadedDocsDir: resolvedDocs,
      generatedImagesDir: resolvedImgs,
    },
    counts: {
      resumes: { total: 0, alreadyInPg: 0, inR2: 0, eligible: 0, migrated: 0, skipped: 0, missing: 0, failed: 0, orphans: 0 },
      uploadedDocs: { total: 0, alreadyInPg: 0, eligible: 0, migrated: 0, missing: 0, failed: 0, orphans: 0 },
      generatedImages: { total: 0, alreadyInPg: 0, eligible: 0, migrated: 0, missing: 0, failed: 0, orphans: 0 },
    },
    resumes: { eligible: [], migrated: [], missing: [], skipped: [], failed: [], orphans: [] },
    uploadedDocs: { eligible: [], migrated: [], missing: [], failed: [], orphans: [] },
    generatedImages: { eligible: [], migrated: [], missing: [], failed: [], orphans: [] },
  };

  // Strict read-only snapshot discovery
  let resumeRows = [];
  let docRows = [];
  let imageRows = [];
  await pgClient.query('BEGIN READ ONLY');
  try {
    const rRes = await pgClient.query(
      `SELECT id, user_id, source, resume_filename, resume_storage_path, resume_sha256, resume_size_bytes
       FROM shortlist_candidates
       WHERE resume_storage_path IS NOT NULL AND resume_storage_path <> ''
       ORDER BY created_at ASC, id ASC`
    );
    resumeRows = rRes.rows || [];

    const dRes = await pgClient.query(
      `SELECT id, user_id, filename, file_type, size_bytes
       FROM documents
       ORDER BY created_at ASC, id ASC`
    );
    docRows = dRes.rows || [];

    const iRes = await pgClient.query(
      `SELECT filename, user_id, mime_type
       FROM generated_images
       ORDER BY created_at ASC, filename ASC`
    );
    imageRows = iRes.rows || [];

    await pgClient.query('ROLLBACK');
  } catch (err) {
    await pgClient.query('ROLLBACK').catch(() => {});
    throw err;
  }

  // Track existing blob keys to detect duplicates/already-migrated items safely
  const existingBlobKeys = new Map();
  try {
    const bRes = await pgClient.query('SELECT object_key, sha256, size_bytes FROM file_blobs');
    for (const row of bRes.rows || []) {
      existingBlobKeys.set(row.object_key, { sha256: row.sha256, sizeBytes: Number(row.size_bytes || 0) });
    }
  } catch {
    // Table may not exist yet during dry-run prior to Migration 016
  }

  /* ---------------------- 1. RESUME PDFs ---------------------- */
  report.counts.resumes.total = resumeRows.length;
  const seenResumePaths = new Set();

  for (const row of resumeRows) {
    const candidateId = String(row.id || '').trim();
    const userId = String(row.user_id || '').trim();
    const storagePath = String(row.resume_storage_path || '').trim();

    if (!candidateId || !userId) {
      report.resumes.failed.push({ candidateId: candidateId || null, reason: 'missing_owner_or_candidate_id' });
      report.counts.resumes.failed += 1;
      continue;
    }
    if (isPgRef(storagePath)) {
      report.counts.resumes.alreadyInPg += 1;
      continue;
    }
    if (isR2Ref(storagePath)) {
      report.counts.resumes.inR2 += 1;
      continue;
    }

    const mapped = resolveSourceLocalPath(storagePath, resolvedResumes, sourcePathPrefix);
    if (!mapped.ok) {
      const bucket = mapped.reason === 'path_traversal_rejected' ? 'failed' : 'skipped';
      report.resumes[bucket].push({ candidateId, userId, sourcePath: storagePath, reason: mapped.reason });
      report.counts.resumes[bucket] += 1;
      continue;
    }

    const localPath = mapped.resolvedPath;
    seenResumePaths.add(localPath);

    const expectedUserDir = path.join(resolvedResumes, sanitizeKeySegment(userId));
    if (!localPath.startsWith(expectedUserDir + path.sep)) {
      report.resumes.failed.push({ candidateId, userId, reason: 'ownership_directory_mismatch' });
      report.counts.resumes.failed += 1;
      continue;
    }
    if (!fs.existsSync(localPath)) {
      report.resumes.missing.push({ candidateId, userId, sourcePath: localPath, reason: 'local_file_not_found' });
      report.counts.resumes.missing += 1;
      continue;
    }
    if (path.extname(localPath).toLowerCase() !== '.pdf') {
      report.resumes.failed.push({ candidateId, userId, reason: 'invalid_extension_not_pdf' });
      report.counts.resumes.failed += 1;
      continue;
    }

    const buffer = await fs.promises.readFile(localPath);
    if (buffer.length === 0 || buffer.length > MAX_RESUME_BYTES) {
      report.resumes.failed.push({ candidateId, userId, sizeBytes: buffer.length, reason: 'invalid_resume_size' });
      report.counts.resumes.failed += 1;
      continue;
    }
    if (!isPdfMagicBytes(buffer)) {
      report.resumes.failed.push({ candidateId, userId, reason: 'invalid_pdf_magic_bytes' });
      report.counts.resumes.failed += 1;
      continue;
    }

    const sha256 = sha256Hex(buffer);
    if (row.resume_sha256 && row.resume_sha256 !== sha256) {
      report.resumes.failed.push({ candidateId, userId, reason: 'sha256_mismatch' });
      report.counts.resumes.failed += 1;
      continue;
    }

    const objectKey = buildObjectKey('resumes', sanitizeKeySegment(userId), `${sanitizeKeySegment(candidateId)}.pdf`);
    const targetRef = toPgRef(objectKey);

    if (!execute) {
      report.resumes.eligible.push({
        candidateId,
        userId,
        source: row.source || null,
        objectKey,
        targetRef,
        sizeBytes: buffer.length,
        sha256,
        ...(mapped.remapped ? { originalDbPath: storagePath } : {}),
      });
      report.counts.resumes.eligible += 1;
      continue;
    }

    const existingBlob = existingBlobKeys.get(objectKey);
    if (existingBlob && (existingBlob.sha256 !== sha256 || existingBlob.sizeBytes !== buffer.length)) {
      report.resumes.failed.push({ candidateId, userId, objectKey, reason: 'existing_blob_hash_mismatch' });
      report.counts.resumes.failed += 1;
      continue;
    }

    await pgClient.query('BEGIN');
    try {
      if (!existingBlob) {
        await upsertBlobAndVerify(pgClient, {
          objectKey,
          userId,
          category: 'resumes',
          contentType: 'application/pdf',
          buffer,
          sha256,
        });
      }
      const upd = await pgClient.query(
        `UPDATE shortlist_candidates
         SET resume_storage_path = $1,
             resume_size_bytes = $2,
             resume_sha256 = COALESCE(NULLIF(resume_sha256, ''), $3),
             updated_at = $4
         WHERE id = $5 AND user_id = $6 AND resume_storage_path = $7`,
        [targetRef, buffer.length, sha256, new Date().toISOString(), candidateId, userId, storagePath]
      );
      if ((upd?.rowCount ?? 0) !== 1) {
        await pgClient.query('ROLLBACK');
        report.resumes.failed.push({ candidateId, userId, objectKey, reason: 'db_row_changed_rolled_back' });
        report.counts.resumes.failed += 1;
        continue;
      }
      await pgClient.query('COMMIT');
      existingBlobKeys.set(objectKey, { sha256, sizeBytes: buffer.length });
      report.resumes.migrated.push({ candidateId, userId, objectKey, targetRef, sizeBytes: buffer.length, sha256, reusedBlob: Boolean(existingBlob) });
      report.counts.resumes.migrated += 1;
      logger?.(`Migrated resume ${candidateId} -> ${targetRef} (${buffer.length} bytes)`);
    } catch (err) {
      await pgClient.query('ROLLBACK').catch(() => {});
      report.resumes.failed.push({ candidateId, userId, objectKey, reason: err?.code || 'DB_MIGRATION_ERROR' });
      report.counts.resumes.failed += 1;
    }
  }

  for (const filePath of collectDiskFiles(resolvedResumes)) {
    if (!seenResumePaths.has(filePath)) report.resumes.orphans.push(filePath);
  }
  report.counts.resumes.orphans = report.resumes.orphans.length;

  /* ---------------------- 2. UPLOADED DOCS ---------------------- */
  report.counts.uploadedDocs.total = docRows.length;
  const seenDocPaths = new Set();

  for (const row of docRows) {
    const safeId = sanitizeKeySegment(row.id);
    const safeExt = String(row.file_type || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const userId = String(row.user_id || '').trim() || null;
    if (!safeId || !safeExt) {
      report.uploadedDocs.failed.push({ id: row.id || null, reason: 'invalid_doc_metadata' });
      report.counts.uploadedDocs.failed += 1;
      continue;
    }
    const filename = `${safeId}.${safeExt}`;
    const objectKey = buildObjectKey('uploaded-docs', filename);
    const localPath = safeChildPath(resolvedDocs, filename);
    if (localPath) seenDocPaths.add(localPath);

    if (existingBlobKeys.has(objectKey)) {
      report.counts.uploadedDocs.alreadyInPg += 1;
      continue;
    }
    if (!localPath || !fs.existsSync(localPath)) {
      report.uploadedDocs.missing.push({ id: row.id, objectKey, reason: 'local_file_not_found' });
      report.counts.uploadedDocs.missing += 1;
      continue;
    }
    const buffer = await fs.promises.readFile(localPath);
    if (buffer.length === 0 || buffer.length > MAX_DOC_BYTES) {
      report.uploadedDocs.failed.push({ id: row.id, objectKey, sizeBytes: buffer.length, reason: 'invalid_doc_size' });
      report.counts.uploadedDocs.failed += 1;
      continue;
    }
    const sha256 = sha256Hex(buffer);

    if (!execute) {
      report.uploadedDocs.eligible.push({ id: row.id, userId, objectKey, sizeBytes: buffer.length, sha256 });
      report.counts.uploadedDocs.eligible += 1;
      continue;
    }
    await pgClient.query('BEGIN');
    try {
      await upsertBlobAndVerify(pgClient, {
        objectKey,
        userId,
        category: 'uploaded-docs',
        contentType: MIME_BY_EXT[safeExt] || 'application/octet-stream',
        buffer,
        sha256,
      });
      await pgClient.query('COMMIT');
      existingBlobKeys.set(objectKey, { sha256, sizeBytes: buffer.length });
      report.uploadedDocs.migrated.push({ id: row.id, userId, objectKey, sizeBytes: buffer.length, sha256 });
      report.counts.uploadedDocs.migrated += 1;
    } catch (err) {
      await pgClient.query('ROLLBACK').catch(() => {});
      report.uploadedDocs.failed.push({ id: row.id, objectKey, reason: err?.code || 'DB_MIGRATION_ERROR' });
      report.counts.uploadedDocs.failed += 1;
    }
  }
  for (const filePath of collectDiskFiles(resolvedDocs)) {
    if (!seenDocPaths.has(filePath)) report.uploadedDocs.orphans.push(filePath);
  }
  report.counts.uploadedDocs.orphans = report.uploadedDocs.orphans.length;

  /* ---------------------- 3. GENERATED & CHAT IMAGES ---------------------- */
  report.counts.generatedImages.total = imageRows.length;
  const seenImgPaths = new Set();

  for (const row of imageRows) {
    const safeName = path.basename(String(row.filename || ''));
    const userId = String(row.user_id || '').trim() || null;
    if (!safeName || !/^[a-zA-Z0-9._-]+$/.test(safeName)) {
      report.generatedImages.failed.push({ filename: row.filename || null, reason: 'invalid_image_filename' });
      report.counts.generatedImages.failed += 1;
      continue;
    }
    const objectKey = buildObjectKey('generated-images', safeName);
    const localPath = safeChildPath(resolvedImgs, safeName);
    if (localPath) seenImgPaths.add(localPath);

    if (existingBlobKeys.has(objectKey)) {
      report.counts.generatedImages.alreadyInPg += 1;
      continue;
    }
    if (!localPath || !fs.existsSync(localPath)) {
      report.generatedImages.missing.push({ filename: safeName, objectKey, reason: 'local_file_not_found' });
      report.counts.generatedImages.missing += 1;
      continue;
    }
    const buffer = await fs.promises.readFile(localPath);
    if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) {
      report.generatedImages.failed.push({ filename: safeName, objectKey, sizeBytes: buffer.length, reason: 'invalid_image_size' });
      report.counts.generatedImages.failed += 1;
      continue;
    }
    const sha256 = sha256Hex(buffer);
    const ext = path.extname(safeName).slice(1).toLowerCase();

    if (!execute) {
      report.generatedImages.eligible.push({ filename: safeName, userId, objectKey, sizeBytes: buffer.length, sha256 });
      report.counts.generatedImages.eligible += 1;
      continue;
    }
    await pgClient.query('BEGIN');
    try {
      await upsertBlobAndVerify(pgClient, {
        objectKey,
        userId,
        category: 'generated-images',
        contentType: row.mime_type || MIME_BY_EXT[ext] || 'image/png',
        buffer,
        sha256,
      });
      await pgClient.query('COMMIT');
      existingBlobKeys.set(objectKey, { sha256, sizeBytes: buffer.length });
      report.generatedImages.migrated.push({ filename: safeName, userId, objectKey, sizeBytes: buffer.length, sha256 });
      report.counts.generatedImages.migrated += 1;
    } catch (err) {
      await pgClient.query('ROLLBACK').catch(() => {});
      report.generatedImages.failed.push({ filename: safeName, objectKey, reason: err?.code || 'DB_MIGRATION_ERROR' });
      report.counts.generatedImages.failed += 1;
    }
  }
  for (const filePath of collectDiskFiles(resolvedImgs)) {
    if (!seenImgPaths.has(filePath)) report.generatedImages.orphans.push(filePath);
  }
  report.counts.generatedImages.orphans = report.generatedImages.orphans.length;

  report.finishedAt = new Date().toISOString();
  return report;
}

function getArgValue(name) {
  const prefix = `--${name}=`;
  const match = process.argv.find((a) => a.startsWith(prefix));
  return match ? match.slice(prefix.length) : '';
}

async function main() {
  const execute = process.argv.includes('--execute');
  const resumesDir = getArgValue('resumes-dir') || DEFAULT_RESUMES_DIR;
  const uploadedDocsDir = getArgValue('uploaded-docs-dir') || DEFAULT_UPLOADED_DOCS_DIR;
  const generatedImagesDir = getArgValue('generated-images-dir') || DEFAULT_GENERATED_IMAGES_DIR;
  const sourcePathPrefix = getArgValue('source-path-prefix');
  const reportPath = getArgValue('report');
  const databaseUrl = String(process.env.DATABASE_URL || '').trim();

  if (!databaseUrl) {
    console.error('Error: DATABASE_URL is required (read-only dry-run by default).');
    process.exit(1);
  }

  const ssl =
    process.env.PGSSLMODE === 'disable'
      ? false
      : process.env.PGSSLROOTCERT && fs.existsSync(process.env.PGSSLROOTCERT)
        ? { rejectUnauthorized: true, ca: fs.readFileSync(process.env.PGSSLROOTCERT, 'utf8') }
        : { rejectUnauthorized: process.env.PGSSL_REJECT_UNAUTHORIZED === 'true' };

  const pool = new Pool({ connectionString: databaseUrl, ssl, max: 2 });
  let client;
  try {
    client = await pool.connect();
    const report = await runPostgresBlobMigration({
      pgClient: client,
      resumesDir,
      uploadedDocsDir,
      generatedImagesDir,
      sourcePathPrefix,
      execute,
      logger: (line) => console.error(`[PG Blob Migration] ${line}`),
    });
    const json = JSON.stringify(report, null, 2);
    if (reportPath) fs.writeFileSync(path.resolve(reportPath), json, 'utf8');
    console.log(json);

    const totalFailed =
      report.counts.resumes.failed +
      report.counts.uploadedDocs.failed +
      report.counts.generatedImages.failed;
    if (totalFailed > 0) process.exitCode = 1;
  } finally {
    if (client) client.release();
    await pool.end().catch(() => {});
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main().catch((err) => {
    console.error('[PG Blob Migration Fatal]', { code: err?.code || err?.name || 'FATAL_ERROR' });
    process.exit(1);
  });
}
