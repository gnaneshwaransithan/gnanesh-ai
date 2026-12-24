#!/usr/bin/env node
/**
 * Production-safe Cloudflare R2 resume migration tool for Gnanesh AI.
 *
 * Modes:
 *   (default)       Dry-run: READ ONLY transaction, zero R2 calls, zero DB writes.
 *   --upload-only   Pre-upload eligible PDFs to R2, verify byte size + ETag/MD5,
 *                   preserve overwrite protection, ZERO PostgreSQL updates.
 *   --execute       Full migration: pre-check HEAD, upload if missing, verify byte
 *                   size + ETag/MD5, transaction-safe optimistic-lock DB update.
 *
 * Options:
 *   --storage-root=<localDir>       Root containing <userId>/<candidateId>.pdf
 *   --source-path-prefix=<prefix>   Remap DB path prefix (e.g. /app/uploads/resumes)
 *                                   safely onto --storage-root (traversal-protected)
 *   --overwrite-mismatch            Explicitly permit overwriting an existing R2 object
 *                                   when size or MD5 differs (default: refuse)
 *   --progress-log=<path.jsonl>     Durable fsynced per-row JSONL progress/rollback log
 *   --report=<path.json>            Write final summary JSON report to disk
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  buildObjectKey,
  getR2Config,
  isR2Ref,
  r2DeleteObject,
  r2HeadObject,
  r2PutObject,
  sanitizeKeySegment,
  toR2Ref,
} from '../services/objectStorageService.js';

const { Pool } = pg;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_STORAGE_ROOT = path.resolve(__dirname, '../uploads/resumes');
export const MIGRATION_MAX_RESUME_BYTES = 5 * 1024 * 1024; // 5 MB
const MD5_HEX_RE = /^[a-f0-9]{32}$/;

function isPdfMagicBytes(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-';
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function md5Hex(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

function isSinglePartMd5Etag(etag) {
  return typeof etag === 'string' && MD5_HEX_RE.test(etag);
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

export function buildResumeObjectKey(userId, candidateId) {
  const safeUser = sanitizeKeySegment(userId);
  const safeCand = sanitizeKeySegment(candidateId);
  if (!safeUser || !safeCand) {
    throw new Error('Missing user_id or candidate id for resume object key.');
  }
  return buildObjectKey('resumes', safeUser, `${safeCand}.pdf`);
}

/**
 * Safely map a DB resume path (e.g. /app/uploads/resumes/u1/c1.pdf) onto a local
 * extracted archive root (--storage-root) when --source-path-prefix is supplied.
 * Strictly blocks traversal, backslashes, null bytes, and paths outside prefix/root.
 */
export function resolveSourceLocalPath(storagePath, storageRoot, sourcePathPrefix = '') {
  const resolvedRoot = path.resolve(storageRoot);
  const rawPath = String(storagePath || '').trim();
  if (!rawPath || rawPath.includes('\0') || rawPath.includes('\\')) {
    return { ok: false, reason: 'invalid_source_path' };
  }

  const cleanPrefix = String(sourcePathPrefix || '').trim();
  if (!cleanPrefix) {
    const resolvedPath = path.resolve(rawPath);
    if (!resolvedPath.startsWith(resolvedRoot + path.sep)) {
      return { ok: false, reason: 'path_outside_storage_root' };
    }
    return { ok: true, resolvedPath, remapped: false };
  }

  if (cleanPrefix.includes('\0') || cleanPrefix.includes('\\') || !cleanPrefix.startsWith('/')) {
    throw new Error('Invalid --source-path-prefix: must be an absolute POSIX path without backslashes or null bytes.');
  }
  const normalizedPrefix = path.posix.normalize(cleanPrefix).replace(/\/+$/, '');
  if (!normalizedPrefix || normalizedPrefix === '/') {
    throw new Error('Invalid --source-path-prefix: cannot be root "/".');
  }

  if (!rawPath.startsWith('/')) {
    return { ok: false, reason: 'source_path_not_absolute' };
  }
  // Reject explicit traversal segments before normalization as well
  const rawSegments = rawPath.split('/');
  if (rawSegments.includes('..') || rawSegments.includes('.')) {
    return { ok: false, reason: 'path_traversal_rejected' };
  }
  const normalizedRaw = path.posix.normalize(rawPath);
  if (!normalizedRaw.startsWith(`${normalizedPrefix}/`)) {
    return { ok: false, reason: 'path_outside_source_prefix' };
  }

  const relativePosix = normalizedRaw.slice(normalizedPrefix.length + 1);
  if (!relativePosix || relativePosix.startsWith('/') || relativePosix.includes('..')) {
    return { ok: false, reason: 'path_traversal_rejected' };
  }

  const mappedPath = path.resolve(resolvedRoot, ...relativePosix.split('/'));
  if (!mappedPath.startsWith(resolvedRoot + path.sep)) {
    return { ok: false, reason: 'path_outside_storage_root' };
  }
  return { ok: true, resolvedPath: mappedPath, remapped: true, relativePath: relativePosix };
}

function appendDurableJsonl(logPath, entry) {
  if (!logPath) return;
  const dir = path.dirname(logPath);
  fs.mkdirSync(dir, { recursive: true });
  const line = `${JSON.stringify(entry)}\n`;
  const fd = fs.openSync(logPath, 'a', 0o600);
  try {
    fs.writeSync(fd, line, undefined, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

async function safeRollbackDeleteR2({ key, candidateId, env, fetchImpl, onWarn, report }) {
  try {
    await r2DeleteObject({ key, env, fetchImpl });
    return { rolledBack: true };
  } catch (delErr) {
    const warning = {
      candidateId,
      key,
      code: delErr?.code || 'ROLLBACK_DELETE_FAILED',
      status: delErr?.status || null,
    };
    report.rollbackWarnings.push(warning);
    onWarn?.('[R2 Migration] Failed to roll back uploaded object (manual cleanup required)', warning);
    return { rolledBack: false, warning };
  }
}

/**
 * Core migration runner. Safe to test with mocked pgClient & fetchImpl.
 */
export async function runResumeR2Migration({
  pgClient,
  storageRoot = DEFAULT_STORAGE_ROOT,
  sourcePathPrefix = '',
  execute = false,
  uploadOnly = false,
  overwriteMismatch = false,
  progressLogPath = '',
  onProgress = null,
  onWarn = null,
  env = process.env,
  fetchImpl = fetch,
  maxBytes = MIGRATION_MAX_RESUME_BYTES,
  logger = null,
} = {}) {
  if (!pgClient || typeof pgClient.query !== 'function') {
    throw new Error('A valid PostgreSQL client (pgClient) is required.');
  }
  if (execute && uploadOnly) {
    throw new Error('Flags --execute and --upload-only are mutually exclusive.');
  }

  const mode = uploadOnly ? 'upload-only' : execute ? 'execute' : 'dry-run';
  const r2Cfg = getR2Config(env);
  if ((execute || uploadOnly) && !r2Cfg.configured) {
    throw new Error(
      `Cannot run --${mode}: Cloudflare R2 is not configured (missing: ${r2Cfg.missing.join(', ')}).`
    );
  }

  const resolvedRoot = path.resolve(storageRoot);
  const resolvedProgressLog = progressLogPath ? path.resolve(progressLogPath) : '';
  const startedAt = new Date().toISOString();

  const report = {
    mode,
    startedAt,
    finishedAt: null,
    storageRoot: resolvedRoot,
    sourcePathPrefix: sourcePathPrefix || null,
    progressLogPath: resolvedProgressLog || null,
    r2Configured: r2Cfg.configured,
    counts: {
      totalDbRecords: 0,
      alreadyInR2: 0,
      eligible: 0,
      uploadedOnly: 0,
      migrated: 0,
      missing: 0,
      skipped: 0,
      failed: 0,
      ignoredOrphanFiles: 0,
      rollbackWarnings: 0,
    },
    eligible: [],
    alreadyInR2: [],
    uploadedOnly: [],
    migrated: [],
    missing: [],
    skipped: [],
    failed: [],
    ignoredOrphanFiles: [],
    rollbackNotes: [],
    rollbackWarnings: [],
  };

  const emitProgress = (entry) => {
    const record = {
      timestamp: new Date().toISOString(),
      mode,
      candidateId: entry.candidateId || null,
      userId: entry.userId || null,
      objectKey: entry.objectKey || null,
      targetRef: entry.targetRef || null,
      uploadStatus: entry.uploadStatus || 'none',
      verificationStatus: entry.verificationStatus || 'none',
      dbUpdateStatus: entry.dbUpdateStatus || 'skipped',
      sizeBytes: entry.sizeBytes ?? null,
      md5Match: entry.md5Match ?? null,
      reason: entry.reason || null,
      rollback: entry.rollback || null,
    };
    if (resolvedProgressLog) {
      appendDurableJsonl(resolvedProgressLog, record);
    }
    onProgress?.(record);
  };

  // Validate --source-path-prefix early even if DB returns 0 rows
  if (sourcePathPrefix) {
    resolveSourceLocalPath(`${String(sourcePathPrefix).replace(/\/+$/, '')}/probe/probe.pdf`, resolvedRoot, sourcePathPrefix);
  }

  // Read ONLY DB-referenced resume records (strictly READ ONLY transaction during discovery)
  let rows = [];
  await pgClient.query('BEGIN READ ONLY');
  try {
    const res = await pgClient.query(
      `SELECT id, user_id, resume_filename, resume_storage_path, resume_sha256, resume_size_bytes
       FROM shortlist_candidates
       WHERE resume_storage_path IS NOT NULL AND resume_storage_path <> ''
       ORDER BY created_at ASC, id ASC`
    );
    rows = res.rows || [];
    await pgClient.query('ROLLBACK');
  } catch (err) {
    try {
      await pgClient.query('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  }

  report.counts.totalDbRecords = rows.length;
  const referencedLocalPaths = new Set();

  for (const row of rows) {
    const candidateId = String(row.id || '').trim();
    const userId = String(row.user_id || '').trim();
    const storagePath = String(row.resume_storage_path || '').trim();

    if (!candidateId || !userId) {
      report.failed.push({
        candidateId: candidateId || null,
        userId: userId || null,
        reason: 'missing_owner_or_candidate_id',
      });
      report.counts.failed += 1;
      emitProgress({ candidateId, userId, reason: 'missing_owner_or_candidate_id' });
      continue;
    }

    if (isR2Ref(storagePath)) {
      report.alreadyInR2.push({ candidateId, userId, r2Ref: storagePath });
      report.counts.alreadyInR2 += 1;
      emitProgress({
        candidateId,
        userId,
        targetRef: storagePath,
        uploadStatus: 'already_in_r2',
        verificationStatus: 'skipped',
        dbUpdateStatus: 'already_r2',
      });
      continue;
    }

    const mapped = resolveSourceLocalPath(storagePath, resolvedRoot, sourcePathPrefix);
    if (!mapped.ok) {
      const targetBucket = mapped.reason === 'path_traversal_rejected' ? 'failed' : 'skipped';
      report[targetBucket].push({
        candidateId,
        userId,
        sourcePath: storagePath,
        reason: mapped.reason,
      });
      report.counts[targetBucket] += 1;
      emitProgress({ candidateId, userId, reason: mapped.reason });
      continue;
    }

    const resolvedPath = mapped.resolvedPath;
    referencedLocalPaths.add(resolvedPath);

    // Ownership check: verify the path lives under the owner's user directory
    const expectedUserDir = path.join(resolvedRoot, sanitizeKeySegment(userId));
    if (!resolvedPath.startsWith(expectedUserDir + path.sep)) {
      report.failed.push({
        candidateId,
        userId,
        sourcePath: resolvedPath,
        reason: 'ownership_directory_mismatch',
      });
      report.counts.failed += 1;
      emitProgress({ candidateId, userId, reason: 'ownership_directory_mismatch' });
      continue;
    }

    if (!fs.existsSync(resolvedPath)) {
      report.missing.push({
        candidateId,
        userId,
        sourcePath: resolvedPath,
        reason: 'local_file_not_found',
      });
      report.counts.missing += 1;
      emitProgress({ candidateId, userId, reason: 'local_file_not_found' });
      continue;
    }

    if (path.extname(resolvedPath).toLowerCase() !== '.pdf') {
      report.failed.push({
        candidateId,
        userId,
        sourcePath: resolvedPath,
        reason: 'invalid_extension_not_pdf',
      });
      report.counts.failed += 1;
      emitProgress({ candidateId, userId, reason: 'invalid_extension_not_pdf' });
      continue;
    }

    let buffer;
    try {
      buffer = await fs.promises.readFile(resolvedPath);
    } catch (readErr) {
      const reason = `read_error:${readErr?.code || 'UNKNOWN'}`;
      report.failed.push({ candidateId, userId, sourcePath: resolvedPath, reason });
      report.counts.failed += 1;
      emitProgress({ candidateId, userId, reason });
      continue;
    }

    if (buffer.length === 0) {
      report.failed.push({ candidateId, userId, sourcePath: resolvedPath, reason: 'empty_file' });
      report.counts.failed += 1;
      emitProgress({ candidateId, userId, reason: 'empty_file' });
      continue;
    }
    if (buffer.length > maxBytes) {
      const reason = `exceeds_max_size_${maxBytes}`;
      report.failed.push({ candidateId, userId, sourcePath: resolvedPath, sizeBytes: buffer.length, reason });
      report.counts.failed += 1;
      emitProgress({ candidateId, userId, sizeBytes: buffer.length, reason });
      continue;
    }
    if (!isPdfMagicBytes(buffer)) {
      report.failed.push({ candidateId, userId, sourcePath: resolvedPath, reason: 'invalid_pdf_magic_bytes' });
      report.counts.failed += 1;
      emitProgress({ candidateId, userId, sizeBytes: buffer.length, reason: 'invalid_pdf_magic_bytes' });
      continue;
    }

    const computedSha = sha256Hex(buffer);
    if (row.resume_sha256 && row.resume_sha256 !== computedSha) {
      report.failed.push({ candidateId, userId, sourcePath: resolvedPath, reason: 'sha256_mismatch' });
      report.counts.failed += 1;
      emitProgress({ candidateId, userId, sizeBytes: buffer.length, reason: 'sha256_mismatch' });
      continue;
    }

    const expectedMd5 = md5Hex(buffer);
    const objectKey = buildResumeObjectKey(userId, candidateId);
    const targetRef = toR2Ref(objectKey);

    if (mode === 'dry-run') {
      report.eligible.push({
        candidateId,
        userId,
        sourcePath: resolvedPath,
        ...(mapped.remapped ? { originalDbPath: storagePath } : {}),
        objectKey,
        targetRef,
        sizeBytes: buffer.length,
        sha256: computedSha,
        md5: expectedMd5,
      });
      report.counts.eligible += 1;
      emitProgress({
        candidateId,
        userId,
        objectKey,
        targetRef,
        uploadStatus: 'eligible',
        verificationStatus: 'local_validated',
        dbUpdateStatus: 'dry_run',
        sizeBytes: buffer.length,
      });
      continue;
    }

    // Active R2 phase (--upload-only or --execute): pre-check existing object first
    let uploadedByThisRun = false;
    let existedBeforeOverwrite = false;
    let uploadStatus = 'none';
    try {
      const existingHead = await r2HeadObject({ key: objectKey, env, fetchImpl });

      if (existingHead.exists) {
        const sizeMatches = existingHead.contentLength === buffer.length;
        const etagKnown = isSinglePartMd5Etag(existingHead.etag);
        const md5Matches = etagKnown ? existingHead.etag === expectedMd5 : null;
        const exactMatch = sizeMatches && md5Matches !== false;

        if (exactMatch) {
          uploadStatus = 'skipped_existing_verified';
          // In --upload-only mode, record as verified skip and move on (no double counting).
          if (mode === 'upload-only') {
            report.skipped.push({
              candidateId,
              userId,
              objectKey,
              targetRef,
              sizeBytes: buffer.length,
              md5Match: md5Matches,
              reason: 'already_present_verified_match',
            });
            report.counts.skipped += 1;
            emitProgress({
              candidateId,
              userId,
              objectKey,
              targetRef,
              uploadStatus,
              verificationStatus: 'verified',
              dbUpdateStatus: 'skipped_upload_only',
              sizeBytes: buffer.length,
              md5Match: md5Matches,
              reason: 'already_present_verified_match',
            });
            continue;
          }
          // In --execute mode, still fall through to HEAD verify + DB ref update without re-uploading.
        } else if (!overwriteMismatch) {
          const reason = !sizeMatches
            ? 'r2_object_exists_size_mismatch_refused_overwrite'
            : 'r2_object_exists_md5_mismatch_refused_overwrite';
          report.failed.push({
            candidateId,
            userId,
            objectKey,
            localSizeBytes: buffer.length,
            existingR2SizeBytes: existingHead.contentLength,
            md5Match: md5Matches,
            reason,
          });
          report.counts.failed += 1;
          emitProgress({
            candidateId,
            userId,
            objectKey,
            targetRef,
            uploadStatus: 'refused_overwrite',
            verificationStatus: 'mismatch',
            dbUpdateStatus: 'skipped',
            sizeBytes: buffer.length,
            md5Match: md5Matches,
            reason,
          });
          continue;
        } else {
          existedBeforeOverwrite = true;
          await r2PutObject({
            key: objectKey,
            buffer,
            contentType: 'application/pdf',
            maxBytes,
            env,
            fetchImpl,
          });
          uploadedByThisRun = true;
          uploadStatus = 'overwritten';
        }
      } else {
        await r2PutObject({
          key: objectKey,
          buffer,
          contentType: 'application/pdf',
          maxBytes,
          env,
          fetchImpl,
        });
        uploadedByThisRun = true;
        uploadStatus = 'uploaded';
      }

      // Mandatory post-upload HEAD verification matching exact byte size AND MD5/ETag when present
      const verifyHead = await r2HeadObject({ key: objectKey, env, fetchImpl });
      const headSizeOk = verifyHead.exists && verifyHead.contentLength === buffer.length;
      const headEtagKnown = isSinglePartMd5Etag(verifyHead.etag);
      const headMd5Match = headEtagKnown ? verifyHead.etag === expectedMd5 : null;
      const headVerified = headSizeOk && headMd5Match !== false;

      if (!headVerified) {
        let rollbackInfo = null;
        if (uploadedByThisRun && !existedBeforeOverwrite) {
          rollbackInfo = await safeRollbackDeleteR2({
            key: objectKey,
            candidateId,
            env,
            fetchImpl,
            onWarn,
            report,
          });
        } else if (existedBeforeOverwrite) {
          const warning = {
            candidateId,
            key: objectKey,
            code: 'OVERWRITE_VERIFICATION_FAILED_MANUAL_REVIEW',
            status: null,
          };
          report.rollbackWarnings.push(warning);
          onWarn?.('[R2 Migration] Overwrite failed HEAD verification; pre-existing key preserved for manual review', warning);
          rollbackInfo = { rolledBack: false, preservedExisting: true, warning };
        }
        const reason = !headSizeOk
          ? 'post_upload_head_verification_failed'
          : 'post_upload_md5_verification_failed';
        report.failed.push({
          candidateId,
          userId,
          objectKey,
          expectedBytes: buffer.length,
          actualR2Bytes: verifyHead.contentLength,
          md5Match: headMd5Match,
          reason,
        });
        report.counts.failed += 1;
        emitProgress({
          candidateId,
          userId,
          objectKey,
          targetRef,
          uploadStatus,
          verificationStatus: 'failed',
          dbUpdateStatus: 'skipped',
          sizeBytes: buffer.length,
          md5Match: headMd5Match,
          reason,
          rollback: rollbackInfo ? { deleteR2Key: objectKey, ...rollbackInfo } : null,
        });
        continue;
      }

      const rollbackNote = {
        candidateId,
        restoreDbPath: mode === 'execute' ? storagePath : null,
        deleteR2Key: uploadedByThisRun && !existedBeforeOverwrite ? objectKey : null,
      };

      // In --upload-only mode, NEVER modify PostgreSQL!
      if (mode === 'upload-only') {
        report.uploadedOnly.push({
          candidateId,
          userId,
          objectKey,
          targetRef,
          sizeBytes: buffer.length,
          verifiedHeadBytes: verifyHead.contentLength,
          md5Match: headMd5Match,
          uploadedNew: uploadedByThisRun,
        });
        report.counts.uploadedOnly += 1;
        if (uploadedByThisRun) report.rollbackNotes.push(rollbackNote);
        emitProgress({
          candidateId,
          userId,
          objectKey,
          targetRef,
          uploadStatus,
          verificationStatus: 'verified',
          dbUpdateStatus: 'skipped_upload_only',
          sizeBytes: buffer.length,
          md5Match: headMd5Match,
          rollback: rollbackNote,
        });
        logger?.(`Pre-uploaded ${candidateId} -> ${targetRef} (${buffer.length} bytes, md5Match=${headMd5Match})`);
        continue;
      }

      // Transaction-safe DB update comparing the original resume_storage_path (optimistic lock)
      await pgClient.query('BEGIN');
      try {
        const updateRes = await pgClient.query(
          `UPDATE shortlist_candidates
           SET resume_storage_path = $1,
               resume_size_bytes = $2,
               updated_at = $3
           WHERE id = $4 AND user_id = $5 AND resume_storage_path = $6`,
          [targetRef, buffer.length, new Date().toISOString(), candidateId, userId, storagePath]
        );
        if ((updateRes?.rowCount ?? 0) !== 1) {
          await pgClient.query('ROLLBACK');
          let rb = null;
          if (uploadedByThisRun && !existedBeforeOverwrite) {
            rb = await safeRollbackDeleteR2({ key: objectKey, candidateId, env, fetchImpl, onWarn, report });
          }
          report.failed.push({
            candidateId,
            userId,
            objectKey,
            reason: 'db_row_changed_during_migration_rolled_back',
          });
          report.counts.failed += 1;
          emitProgress({
            candidateId,
            userId,
            objectKey,
            targetRef,
            uploadStatus,
            verificationStatus: 'verified',
            dbUpdateStatus: 'rolled_back',
            sizeBytes: buffer.length,
            md5Match: headMd5Match,
            reason: 'db_row_changed_during_migration_rolled_back',
            rollback: rb ? { deleteR2Key: objectKey, ...rb } : null,
          });
          continue;
        }
        await pgClient.query('COMMIT');
      } catch (dbErr) {
        try {
          await pgClient.query('ROLLBACK');
        } catch {
          // ignore rollback error
        }
        let rb = null;
        if (uploadedByThisRun && !existedBeforeOverwrite) {
          rb = await safeRollbackDeleteR2({ key: objectKey, candidateId, env, fetchImpl, onWarn, report });
        }
        const reason = `db_update_failed_rolled_back:${dbErr?.code || 'DB_ERROR'}`;
        report.failed.push({ candidateId, userId, objectKey, reason });
        report.counts.failed += 1;
        emitProgress({
          candidateId,
          userId,
          objectKey,
          targetRef,
          uploadStatus,
          verificationStatus: 'verified',
          dbUpdateStatus: 'rolled_back',
          sizeBytes: buffer.length,
          md5Match: headMd5Match,
          reason,
          rollback: rb ? { deleteR2Key: objectKey, ...rb } : null,
        });
        continue;
      }

      report.migrated.push({
        candidateId,
        userId,
        previousPath: storagePath,
        objectKey,
        targetRef,
        sizeBytes: buffer.length,
        verifiedHeadBytes: verifyHead.contentLength,
        md5Match: headMd5Match,
        uploadedNew: uploadedByThisRun,
      });
      report.counts.migrated += 1;
      report.rollbackNotes.push(rollbackNote);
      emitProgress({
        candidateId,
        userId,
        objectKey,
        targetRef,
        uploadStatus,
        verificationStatus: 'verified',
        dbUpdateStatus: 'committed',
        sizeBytes: buffer.length,
        md5Match: headMd5Match,
        rollback: rollbackNote,
      });
      logger?.(`Migrated ${candidateId} -> ${targetRef} (${buffer.length} bytes, md5Match=${headMd5Match})`);
    } catch (err) {
      const reason = err?.code || 'MIGRATION_ERROR';
      report.failed.push({ candidateId, userId, objectKey, reason });
      report.counts.failed += 1;
      emitProgress({
        candidateId,
        userId,
        objectKey,
        targetRef,
        uploadStatus,
        verificationStatus: 'error',
        dbUpdateStatus: 'skipped',
        sizeBytes: buffer.length,
        reason,
      });
    }
  }

  // Detect and IGNORE orphaned files on disk with no matching DB record
  const diskFiles = collectDiskFiles(resolvedRoot);
  for (const filePath of diskFiles) {
    if (!referencedLocalPaths.has(filePath)) {
      report.ignoredOrphanFiles.push(filePath);
    }
  }
  report.counts.ignoredOrphanFiles = report.ignoredOrphanFiles.length;
  report.counts.rollbackWarnings = report.rollbackWarnings.length;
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
  const uploadOnly = process.argv.includes('--upload-only');
  const overwriteMismatch = process.argv.includes('--overwrite-mismatch');
  const storageRoot = getArgValue('storage-root') || DEFAULT_STORAGE_ROOT;
  const sourcePathPrefix = getArgValue('source-path-prefix');
  const progressLogPath = getArgValue('progress-log');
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
    const report = await runResumeR2Migration({
      pgClient: client,
      storageRoot,
      sourcePathPrefix,
      execute,
      uploadOnly,
      overwriteMismatch,
      progressLogPath,
      onWarn: (msg, details) => console.warn(msg, details),
      env: process.env,
      logger: (line) => console.error(`[R2 Migration] ${line}`),
    });

    const json = JSON.stringify(report, null, 2);
    if (reportPath) {
      fs.writeFileSync(path.resolve(reportPath), json, 'utf8');
    }
    console.log(json);

    if (report.counts.failed > 0 || report.counts.rollbackWarnings > 0) {
      process.exitCode = 1;
    }
  } finally {
    if (client) client.release();
    await pool.end().catch(() => {});
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main().catch((err) => {
    const safeCode = err?.code || err?.name || 'FATAL_ERROR';
    console.error('[R2 Migration Fatal]', { code: safeCode });
    process.exit(1);
  });
}
