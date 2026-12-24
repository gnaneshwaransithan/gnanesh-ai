import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPostgresBlobMigration } from './migrateResumesToPostgres.js';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createMockPg({
  resumes = [],
  docs = [],
  images = [],
  initialBlobs = [],
  failUpdateId = null,
} = {}) {
  const resumeRows = resumes.map((r) => ({ ...r }));
  const docRows = docs.map((d) => ({ ...d }));
  const imageRows = images.map((i) => ({ ...i }));
  const blobs = new Map(initialBlobs.map((b) => [b.object_key, { ...b }]));
  let txBlobOps = [];
  let pendingResumeUpd = null;
  const txLog = [];

  return {
    resumeRows,
    blobs,
    txLog,
    async query(sql, params = []) {
      const upper = sql.trim().toUpperCase();
      if (upper.startsWith('BEGIN')) {
        txLog.push(upper);
        txBlobOps = [];
        pendingResumeUpd = null;
        return { rows: [], rowCount: 0 };
      }
      if (upper === 'ROLLBACK') {
        txLog.push('ROLLBACK');
        txBlobOps = [];
        pendingResumeUpd = null;
        return { rows: [], rowCount: 0 };
      }
      if (upper === 'COMMIT') {
        txLog.push('COMMIT');
        for (const op of txBlobOps) blobs.set(op.object_key, op);
        if (pendingResumeUpd) {
          const target = resumeRows.find((r) => r.id === pendingResumeUpd.id);
          if (target) {
            target.resume_storage_path = pendingResumeUpd.ref;
            target.resume_size_bytes = pendingResumeUpd.size;
            target.resume_sha256 = pendingResumeUpd.sha;
          }
        }
        txBlobOps = [];
        pendingResumeUpd = null;
        return { rows: [], rowCount: 0 };
      }
      if (/FROM\s+SHORTLIST_CANDIDATES/i.test(sql)) {
        return { rows: resumeRows.filter((r) => r.resume_storage_path), rowCount: resumeRows.length };
      }
      if (/FROM\s+DOCUMENTS/i.test(sql)) {
        return { rows: docRows, rowCount: docRows.length };
      }
      if (/FROM\s+GENERATED_IMAGES/i.test(sql)) {
        return { rows: imageRows, rowCount: imageRows.length };
      }
      if (/SELECT\s+OBJECT_KEY,\s*SHA256,\s*SIZE_BYTES\s+FROM\s+FILE_BLOBS/i.test(sql)) {
        return { rows: [...blobs.values()], rowCount: blobs.size };
      }
      if (/SELECT\s+SIZE_BYTES,\s*SHA256\s+FROM\s+FILE_BLOBS/i.test(sql)) {
        const key = params[0];
        const pending = txBlobOps.find((o) => o.object_key === key);
        const found = pending || blobs.get(key);
        return { rows: found ? [{ size_bytes: found.size_bytes, sha256: found.sha256 }] : [], rowCount: found ? 1 : 0 };
      }
      if (/INSERT\s+INTO\s+FILE_BLOBS/i.test(sql)) {
        const [object_key, user_id, category, content_type, size_bytes, sha, data] = params;
        txBlobOps.push({ object_key, user_id, category, content_type, size_bytes, sha256: sha, data });
        return { rows: [], rowCount: 1 };
      }
      if (/UPDATE\s+SHORTLIST_CANDIDATES/i.test(sql)) {
        const [ref, size, sha, _updatedAt, id, userId, prevPath] = params;
        if (failUpdateId && id === failUpdateId) {
          const err = new Error('Simulated DB update failure');
          err.code = '40001';
          throw err;
        }
        const match = resumeRows.find(
          (r) => r.id === id && r.user_id === userId && r.resume_storage_path === prevPath
        );
        if (!match) return { rows: [], rowCount: 0 };
        pendingResumeUpd = { id, ref, size, sha };
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

test('dry-run reports eligible, missing, already-in-pg, invalid, and orphan files with zero writes', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-pgmig-dry-'));
  try {
    const resumesDir = path.join(tmp, 'resumes');
    const docsDir = path.join(tmp, 'uploaded-docs');
    const imgsDir = path.join(tmp, 'generated-images');
    fs.mkdirSync(path.join(resumesDir, 'u1'), { recursive: true });
    fs.mkdirSync(docsDir, { recursive: true });
    fs.mkdirSync(imgsDir, { recursive: true });

    const pdfBuf = Buffer.from('%PDF-1.7\n% ok\n%%EOF\n');
    const pdfFile = path.join(resumesDir, 'u1', 'cand_ok.pdf');
    fs.writeFileSync(pdfFile, pdfBuf);
    const orphanPdf = path.join(resumesDir, 'u1', 'cand_orphan.pdf');
    fs.writeFileSync(orphanPdf, pdfBuf);

    const docBuf = Buffer.from('Sample document body');
    fs.writeFileSync(path.join(docsDir, 'doc_1.txt'), docBuf);
    fs.writeFileSync(path.join(docsDir, 'doc_orphan.txt'), Buffer.from('orphan'));

    const imgBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    fs.writeFileSync(path.join(imgsDir, 'upload-1.png'), imgBuf);
    fs.writeFileSync(path.join(imgsDir, 'orphan.png'), imgBuf);

    const pgClient = createMockPg({
      resumes: [
        { id: 'cand_ok', user_id: 'u1', source: 'manual_pdf', resume_storage_path: '/app/uploads/resumes/u1/cand_ok.pdf', resume_sha256: sha256(pdfBuf) },
        { id: 'cand_pg', user_id: 'u1', source: 'manual_pdf', resume_storage_path: 'pg://resumes/u1/cand_pg.pdf' },
        { id: 'cand_missing', user_id: 'u1', source: 'manual_pdf', resume_storage_path: '/app/uploads/resumes/u1/cand_missing.pdf' },
      ],
      docs: [{ id: 'doc_1', user_id: 'u1', file_type: 'txt', filename: 'notes.txt', size_bytes: docBuf.length }],
      images: [{ filename: 'upload-1.png', user_id: 'u1', mime_type: 'image/png' }],
    });

    const report = await runPostgresBlobMigration({
      pgClient,
      resumesDir,
      uploadedDocsDir: docsDir,
      generatedImagesDir: imgsDir,
      sourcePathPrefix: '/app/uploads/resumes',
      // dry-run default
    });

    assert.equal(report.mode, 'dry-run');
    assert.equal(report.counts.resumes.eligible, 1);
    assert.equal(report.counts.resumes.alreadyInPg, 1);
    assert.equal(report.counts.resumes.missing, 1);
    assert.equal(report.counts.resumes.orphans, 1);
    assert.equal(report.counts.uploadedDocs.eligible, 1);
    assert.equal(report.counts.uploadedDocs.orphans, 1);
    assert.equal(report.counts.generatedImages.eligible, 1);
    assert.equal(report.counts.generatedImages.orphans, 1);
    assert.equal(pgClient.blobs.size, 0);
    assert.deepEqual(pgClient.txLog, ['BEGIN READ ONLY', 'ROLLBACK']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('execute mode migrates all categories, rolls back on DB failure, refuses hash mismatch, and preserves source files', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-pgmig-exec-'));
  try {
    const resumesDir = path.join(tmp, 'resumes');
    const docsDir = path.join(tmp, 'uploaded-docs');
    const imgsDir = path.join(tmp, 'generated-images');
    fs.mkdirSync(path.join(resumesDir, 'u1'), { recursive: true });
    fs.mkdirSync(docsDir, { recursive: true });
    fs.mkdirSync(imgsDir, { recursive: true });

    const pdfOk = Buffer.from('%PDF-1.7\n% ok-exec\n%%EOF\n');
    const pdfOkPath = path.join(resumesDir, 'u1', 'cand_ok.pdf');
    fs.writeFileSync(pdfOkPath, pdfOk);

    const pdfFail = Buffer.from('%PDF-1.7\n% fail-exec\n%%EOF\n');
    const pdfFailPath = path.join(resumesDir, 'u1', 'cand_fail.pdf');
    fs.writeFileSync(pdfFailPath, pdfFail);

    const pdfBadSha = Buffer.from('%PDF-1.7\n% bad-sha\n%%EOF\n');
    fs.writeFileSync(path.join(resumesDir, 'u1', 'cand_badsha.pdf'), pdfBadSha);

    const docBuf = Buffer.from('Persisted doc');
    const docPath = path.join(docsDir, 'doc_1.txt');
    fs.writeFileSync(docPath, docBuf);

    const imgBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]);
    const imgPath = path.join(imgsDir, 'upload-ref.png');
    fs.writeFileSync(imgPath, imgBuf);

    const pgClient = createMockPg({
      resumes: [
        { id: 'cand_ok', user_id: 'u1', resume_storage_path: pdfOkPath, resume_sha256: sha256(pdfOk) },
        { id: 'cand_fail', user_id: 'u1', resume_storage_path: pdfFailPath, resume_sha256: sha256(pdfFail) },
        { id: 'cand_badsha', user_id: 'u1', resume_storage_path: path.join(resumesDir, 'u1', 'cand_badsha.pdf'), resume_sha256: 'deadbeef' },
      ],
      docs: [{ id: 'doc_1', user_id: 'u1', file_type: 'txt', size_bytes: docBuf.length }],
      images: [{ filename: 'upload-ref.png', user_id: 'u1', mime_type: 'image/png' }],
      failUpdateId: 'cand_fail',
    });

    const report = await runPostgresBlobMigration({
      pgClient,
      resumesDir,
      uploadedDocsDir: docsDir,
      generatedImagesDir: imgsDir,
      execute: true,
    });

    assert.equal(report.mode, 'execute');
    assert.equal(report.counts.resumes.migrated, 1);
    assert.equal(report.counts.resumes.failed, 2);
    assert.equal(report.counts.uploadedDocs.migrated, 1);
    assert.equal(report.counts.generatedImages.migrated, 1);

    // Rolled-back candidate stays untouched in both DB and file_blobs!
    assert.equal(pgClient.resumeRows[0].resume_storage_path, 'pg://resumes/u1/cand_ok.pdf');
    assert.equal(pgClient.resumeRows[1].resume_storage_path, pdfFailPath);
    assert.equal(pgClient.blobs.has('resumes/u1/cand_fail.pdf'), false);
    assert.equal(pgClient.blobs.has('resumes/u1/cand_ok.pdf'), true);
    assert.equal(pgClient.blobs.has('uploaded-docs/doc_1.txt'), true);
    assert.equal(pgClient.blobs.has('generated-images/upload-ref.png'), true);

    // Source files MUST never be deleted
    assert.equal(fs.existsSync(pdfOkPath), true);
    assert.equal(fs.existsSync(pdfFailPath), true);
    assert.equal(fs.existsSync(docPath), true);
    assert.equal(fs.existsSync(imgPath), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
