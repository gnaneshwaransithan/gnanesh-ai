import fs from 'node:fs';
import path from 'node:path';
import db from '../database/db.js';
import { GENERATED_IMAGES_DIR } from './imageService.js';

export const UPLOAD_IMAGE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const UPLOAD_FILENAME_REGEX = /^upload-[a-zA-Z0-9._-]+$/;
export const AUTO_CLEANUP_ENABLED = false; // Explicitly disabled by default

const activeUploadRefs = new Map();

export function markUploadImageActive(filename) {
  const safeName = path.basename(String(filename || ''));
  if (!safeName || !UPLOAD_FILENAME_REGEX.test(safeName)) return;
  activeUploadRefs.set(safeName, (activeUploadRefs.get(safeName) || 0) + 1);
}

export function unmarkUploadImageActive(filename) {
  const safeName = path.basename(String(filename || ''));
  if (!safeName) return;
  const count = activeUploadRefs.get(safeName) || 0;
  if (count <= 1) {
    activeUploadRefs.delete(safeName);
  } else {
    activeUploadRefs.set(safeName, count - 1);
  }
}

export function isUploadImageActive(filename) {
  const safeName = path.basename(String(filename || ''));
  return (activeUploadRefs.get(safeName) || 0) > 0;
}

export function clearActiveUploadRefs() {
  activeUploadRefs.clear();
}

function collectUploadRefsFromJson(rawJson, referencedSet) {
  let malformed = false;
  if (!rawJson || typeof rawJson !== 'string') return { malformed };

  try {
    const parsed = JSON.parse(rawJson);
    const stack = [parsed];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node) continue;
      if (typeof node === 'string') {
        const matches = node.match(/upload-[a-zA-Z0-9._-]+/g);
        if (matches) {
          for (const m of matches) referencedSet.add(m);
        }
      } else if (Array.isArray(node)) {
        for (const item of node) stack.push(item);
      } else if (typeof node === 'object') {
        for (const val of Object.values(node)) stack.push(val);
      }
    }
  } catch {
    malformed = true;
    // Even if JSON is malformed, defensively protect any upload-* filenames present in the raw text
    const matches = rawJson.match(/upload-[a-zA-Z0-9._-]+/g);
    if (matches) {
      for (const m of matches) referencedSet.add(m);
    }
  }
  return { malformed };
}

/**
 * Safely inspect or clean up expired, unreferenced temporary chat upload files (`upload-*`).
 * Defaults to `dryRun: true` and never deletes files when reference verification fails.
 */
export async function cleanupOrphanedChatUploads({
  storageDir = GENERATED_IMAGES_DIR,
  dbClient = db,
  ttlMs = UPLOAD_IMAGE_TTL_MS,
  dryRun = true,
  nowMs = Date.now(),
} = {}) {
  const summary = {
    dryRun: Boolean(dryRun),
    aborted: false,
    abortReason: null,
    candidates: [],
    deleted: [],
    skippedActive: [],
    skippedReferenced: [],
    skippedFresh: [],
    skippedNonUpload: [],
    malformedJsonCount: 0,
    errors: [],
  };

  if (!dbClient || typeof dbClient.query !== 'function') {
    summary.aborted = true;
    summary.abortReason = 'Database client unavailable for reference verification.';
    return summary;
  }

  const referencedSet = new Set();
  const dbCreatedMap = new Map();

  try {
    const msgRows = await dbClient.query(
      'SELECT attachments_json FROM messages WHERE attachments_json IS NOT NULL'
    );
    for (const row of msgRows || []) {
      const { malformed } = collectUploadRefsFromJson(row.attachments_json, referencedSet);
      if (malformed) summary.malformedJsonCount += 1;
    }

    const projRows = await dbClient.query(
      'SELECT files_json FROM projects WHERE files_json IS NOT NULL'
    );
    for (const row of projRows || []) {
      const { malformed } = collectUploadRefsFromJson(row.files_json, referencedSet);
      if (malformed) summary.malformedJsonCount += 1;
    }

    const imgRows = await dbClient.query(
      "SELECT filename, created_at FROM generated_images WHERE filename LIKE 'upload-%'"
    );
    for (const row of imgRows || []) {
      if (row?.filename && row?.created_at) {
        const ts = new Date(row.created_at).getTime();
        if (Number.isFinite(ts)) {
          dbCreatedMap.set(path.basename(row.filename), ts);
        }
      }
    }
  } catch (err) {
    summary.aborted = true;
    summary.abortReason = `Reference verification failed: ${err?.message || 'Database error'}`;
    return summary;
  }

  let entries = [];
  try {
    entries = await fs.promises.readdir(storageDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return summary;
    }
    summary.errors.push({ file: storageDir, error: err?.message || 'Failed to read storage directory' });
    return summary;
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const filename = entry.name;

    if (!UPLOAD_FILENAME_REGEX.test(filename)) {
      summary.skippedNonUpload.push(filename);
      continue;
    }

    if (isUploadImageActive(filename)) {
      summary.skippedActive.push(filename);
      continue;
    }

    if (referencedSet.has(filename)) {
      summary.skippedReferenced.push(filename);
      continue;
    }

    const fullPath = path.join(storageDir, filename);
    let stat;
    try {
      stat = await fs.promises.stat(fullPath);
    } catch (err) {
      summary.errors.push({ file: filename, error: err?.message || 'Failed to stat file' });
      continue;
    }

    const fileAgeMs = nowMs - stat.mtimeMs;
    const dbCreatedMs = dbCreatedMap.has(filename) ? dbCreatedMap.get(filename) : null;
    const dbAgeMs = dbCreatedMs !== null ? nowMs - dbCreatedMs : fileAgeMs;
    const effectiveAgeMs = Math.min(fileAgeMs, dbAgeMs);

    if (effectiveAgeMs < ttlMs) {
      summary.skippedFresh.push(filename);
      continue;
    }

    summary.candidates.push({
      filename,
      sizeBytes: stat.size,
      fileAgeMs,
      dbAgeMs,
    });

    if (dryRun) {
      continue;
    }

    try {
      await fs.promises.unlink(fullPath);
    } catch (err) {
      summary.errors.push({ file: filename, error: err?.message || 'Failed to delete file' });
      continue;
    }

    try {
      await dbClient.execute('DELETE FROM generated_images WHERE filename = ?', [filename]);
    } catch (err) {
      summary.errors.push({
        file: filename,
        error: `File deleted, but DB record cleanup failed: ${err?.message || 'DB error'}`,
      });
    }

    summary.deleted.push(filename);
  }

  return summary;
}
