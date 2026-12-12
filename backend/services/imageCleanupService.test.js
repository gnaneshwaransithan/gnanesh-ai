import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AUTO_CLEANUP_ENABLED,
  cleanupOrphanedChatUploads,
  clearActiveUploadRefs,
  markUploadImageActive,
  unmarkUploadImageActive,
} from './imageCleanupService.js';

function createTempDirWithFiles(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-img-cleanup-'));
  for (const f of files) {
    const p = path.join(dir, f.name);
    fs.writeFileSync(p, f.content || 'img');
    const mtime = new Date(f.mtimeMs);
    fs.utimesSync(p, mtime, mtime);
  }
  return dir;
}

test('AUTO_CLEANUP_ENABLED is false by default', () => {
  assert.equal(AUTO_CLEANUP_ENABLED, false);
});

test('cleanupOrphanedChatUploads dry-run reports candidates without deleting anything', async () => {
  clearActiveUploadRefs();
  const nowMs = Date.now();
  const oldMs = nowMs - 48 * 3600 * 1000;
  const dir = createTempDirWithFiles([
    { name: 'upload-orphan.png', mtimeMs: oldMs },
    { name: 'upload-fresh.png', mtimeMs: nowMs - 1000 },
  ]);

  try {
    const deletedDbRows = [];
    const mockDb = {
      async query(sql) {
        if (sql.includes('FROM generated_images')) {
          return [{ filename: 'upload-orphan.png', created_at: new Date(oldMs).toISOString() }];
        }
        return [];
      },
      async execute(sql, params) {
        deletedDbRows.push(params[0]);
      },
    };

    const res = await cleanupOrphanedChatUploads({
      storageDir: dir,
      dbClient: mockDb,
      dryRun: true,
      nowMs,
    });

    assert.equal(res.dryRun, true);
    assert.equal(res.aborted, false);
    assert.equal(res.candidates.length, 1);
    assert.equal(res.candidates[0].filename, 'upload-orphan.png');
    assert.equal(res.deleted.length, 0);
    assert.equal(deletedDbRows.length, 0);
    assert.equal(fs.existsSync(path.join(dir, 'upload-orphan.png')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanupOrphanedChatUploads deletes only expired unreferenced upload-* files and preserves referenced, active, fresh, and non-upload files', async () => {
  clearActiveUploadRefs();
  const nowMs = Date.now();
  const oldMs = nowMs - 48 * 3600 * 1000;
  const dir = createTempDirWithFiles([
    { name: 'upload-expired-orphan.png', mtimeMs: oldMs },
    { name: 'upload-referenced-msg.png', mtimeMs: oldMs },
    { name: 'upload-referenced-proj.png', mtimeMs: oldMs },
    { name: 'upload-active.png', mtimeMs: oldMs },
    { name: 'upload-fresh-db.png', mtimeMs: oldMs }, // file old, DB created_at fresh -> must keep!
    { name: 'generated-legacy-123.png', mtimeMs: oldMs },
  ]);

  markUploadImageActive('upload-active.png');

  try {
    const deletedDbRows = [];
    const mockDb = {
      async query(sql) {
        if (sql.includes('FROM messages')) {
          return [
            { attachments_json: JSON.stringify([{ type: 'uploaded-image', filename: 'upload-referenced-msg.png' }]) },
          ];
        }
        if (sql.includes('FROM projects')) {
          return [
            { files_json: JSON.stringify([{ name: 'ref.txt', content: 'upload-referenced-proj.png' }]) },
          ];
        }
        if (sql.includes('FROM generated_images')) {
          return [
            { filename: 'upload-expired-orphan.png', created_at: new Date(oldMs).toISOString() },
            { filename: 'upload-fresh-db.png', created_at: new Date(nowMs - 60000).toISOString() },
          ];
        }
        return [];
      },
      async execute(_sql, params) {
        deletedDbRows.push(params[0]);
      },
    };

    const res = await cleanupOrphanedChatUploads({
      storageDir: dir,
      dbClient: mockDb,
      dryRun: false,
      nowMs,
    });

    assert.equal(res.aborted, false);
    assert.deepEqual(res.deleted, ['upload-expired-orphan.png']);
    assert.deepEqual(deletedDbRows, ['upload-expired-orphan.png']);
    assert.equal(fs.existsSync(path.join(dir, 'upload-expired-orphan.png')), false);
    assert.equal(fs.existsSync(path.join(dir, 'upload-referenced-msg.png')), true);
    assert.equal(fs.existsSync(path.join(dir, 'upload-referenced-proj.png')), true);
    assert.equal(fs.existsSync(path.join(dir, 'upload-active.png')), true);
    assert.equal(fs.existsSync(path.join(dir, 'upload-fresh-db.png')), true);
    assert.equal(fs.existsSync(path.join(dir, 'generated-legacy-123.png')), true);
  } finally {
    unmarkUploadImageActive('upload-active.png');
    clearActiveUploadRefs();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanupOrphanedChatUploads handles malformed JSON safely and protects filenames inside malformed text', async () => {
  clearActiveUploadRefs();
  const nowMs = Date.now();
  const oldMs = nowMs - 48 * 3600 * 1000;
  const dir = createTempDirWithFiles([
    { name: 'upload-in-malformed.png', mtimeMs: oldMs },
    { name: 'upload-true-orphan.png', mtimeMs: oldMs },
  ]);

  try {
    const mockDb = {
      async query(sql) {
        if (sql.includes('FROM messages')) {
          return [{ attachments_json: '{bad json "filename":"upload-in-malformed.png"' }];
        }
        return [];
      },
      async execute() {},
    };

    const res = await cleanupOrphanedChatUploads({
      storageDir: dir,
      dbClient: mockDb,
      dryRun: false,
      nowMs,
    });

    assert.equal(res.malformedJsonCount, 1);
    assert.deepEqual(res.deleted, ['upload-true-orphan.png']);
    assert.equal(fs.existsSync(path.join(dir, 'upload-in-malformed.png')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanupOrphanedChatUploads aborts safely when DB reference verification fails', async () => {
  clearActiveUploadRefs();
  const nowMs = Date.now();
  const oldMs = nowMs - 48 * 3600 * 1000;
  const dir = createTempDirWithFiles([{ name: 'upload-orphan.png', mtimeMs: oldMs }]);

  try {
    let executeCalled = false;
    const mockDb = {
      async query() {
        throw new Error('DB connection lost');
      },
      async execute() {
        executeCalled = true;
      },
    };

    const res = await cleanupOrphanedChatUploads({
      storageDir: dir,
      dbClient: mockDb,
      dryRun: false,
      nowMs,
    });

    assert.equal(res.aborted, true);
    assert.match(res.abortReason, /Reference verification failed/i);
    assert.equal(res.deleted.length, 0);
    assert.equal(executeCalled, false);
    assert.equal(fs.existsSync(path.join(dir, 'upload-orphan.png')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanupOrphanedChatUploads does not delete DB record if file unlink fails', async () => {
  clearActiveUploadRefs();
  const nowMs = Date.now();
  const oldMs = nowMs - 48 * 3600 * 1000;
  const dir = createTempDirWithFiles([{ name: 'upload-locked.png', mtimeMs: oldMs }]);

  const origUnlink = fs.promises.unlink;
  fs.promises.unlink = async () => {
    throw new Error('EACCES: permission denied');
  };

  try {
    let dbDeleteCalled = false;
    const mockDb = {
      async query() {
        return [];
      },
      async execute() {
        dbDeleteCalled = true;
      },
    };

    const res = await cleanupOrphanedChatUploads({
      storageDir: dir,
      dbClient: mockDb,
      dryRun: false,
      nowMs,
    });

    assert.equal(res.deleted.length, 0);
    assert.equal(dbDeleteCalled, false);
    assert.equal(res.errors.length, 1);
    assert.match(res.errors[0].error, /permission denied/i);
    assert.equal(fs.existsSync(path.join(dir, 'upload-locked.png')), true);
  } finally {
    fs.promises.unlink = origUnlink;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
