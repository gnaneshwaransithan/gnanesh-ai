import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MIGRATION_MAX_RESUME_BYTES,
  buildResumeObjectKey,
  resolveSourceLocalPath,
  runResumeR2Migration,
} from './migrateResumesToR2.js';

const MOCK_R2_ENV = {
  NODE_ENV: 'production',
  STORAGE_PROVIDER: 'r2',
  R2_ACCOUNT_ID: '0123456789abcdef',
  R2_BUCKET_NAME: 'gnanesh-ai-private-test',
  R2_ACCESS_KEY_ID: 'mock-access-key',
  R2_SECRET_ACCESS_KEY: 'mock-secret-key-never-logged',
  R2_REGION: 'auto',
};

function makePdf(tag = 'ok') {
  return Buffer.from(`%PDF-1.7\n% ${tag}\n1 0 obj <<>> endobj\n%%EOF\n`);
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function md5(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

function createMockPgClient(initialRows, { failUpdateForId = null, rowCountOverride = null } = {}) {
  const rows = initialRows.map((r) => ({ ...r }));
  const txLog = [];
  let pendingUpdate = null;

  return {
    rows,
    txLog,
    async query(sql, params = []) {
      const clean = sql.trim().toUpperCase();
      if (clean.startsWith('BEGIN')) {
        txLog.push(clean);
        pendingUpdate = null;
        return { rows: [], rowCount: 0 };
      }
      if (clean === 'ROLLBACK') {
        txLog.push('ROLLBACK');
        pendingUpdate = null;
        return { rows: [], rowCount: 0 };
      }
      if (clean === 'COMMIT') {
        txLog.push('COMMIT');
        if (pendingUpdate) {
          const target = rows.find((r) => r.id === pendingUpdate.id);
          if (target) {
            target.resume_storage_path = pendingUpdate.ref;
            target.resume_size_bytes = pendingUpdate.sizeBytes;
          }
          pendingUpdate = null;
        }
        return { rows: [], rowCount: 0 };
      }
      if (clean.startsWith('SELECT')) {
        return {
          rows: rows.filter((r) => r.resume_storage_path),
          rowCount: rows.length,
        };
      }
      if (clean.startsWith('UPDATE')) {
        const [ref, sizeBytes, _updatedAt, id, userId, prevPath] = params;
        if (failUpdateForId && id === failUpdateForId) {
          const err = new Error('Simulated DB error');
          err.code = '40001';
          throw err;
        }
        if (rowCountOverride !== null) {
          return { rows: [], rowCount: rowCountOverride };
        }
        const match = rows.find(
          (r) => r.id === id && r.user_id === userId && r.resume_storage_path === prevPath
        );
        if (!match) return { rows: [], rowCount: 0 };
        pendingUpdate = { id, ref, sizeBytes };
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

function createMockR2({
  headSizeOverride = null,
  etagOverride = null,
  failDeleteStatus = null,
  failDeleteForSuffix = null,
} = {}) {
  const objects = new Map();
  const ops = [];
  const fetchImpl = async (url, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    const keyPath = new URL(url).pathname;
    ops.push({ method, keyPath });
    if (method === 'PUT') {
      const bodyBuf = Buffer.from(options.body);
      objects.set(keyPath, bodyBuf);
      const etag =
        typeof etagOverride === 'function'
          ? etagOverride(keyPath, bodyBuf, 'PUT')
          : etagOverride ?? md5(bodyBuf);
      return new Response(null, {
        status: 200,
        headers: etag ? { etag: `"${etag}"` } : {},
      });
    }
    if (method === 'HEAD') {
      const buf = objects.get(keyPath);
      if (!buf) return new Response(null, { status: 404 });
      const reportedSize = headSizeOverride !== null ? headSizeOverride : buf.length;
      const etag =
        typeof etagOverride === 'function'
          ? etagOverride(keyPath, buf, 'HEAD')
          : etagOverride ?? md5(buf);
      const headers = {
        'content-length': String(reportedSize),
        'content-type': 'application/pdf',
      };
      if (etag) headers.etag = `"${etag}"`;
      return new Response(null, { status: 200, headers });
    }
    if (method === 'DELETE') {
      if (
        failDeleteStatus &&
        (!failDeleteForSuffix || keyPath.endsWith(failDeleteForSuffix))
      ) {
        return new Response(null, { status: failDeleteStatus });
      }
      const deleted = objects.delete(keyPath);
      return new Response(null, { status: deleted ? 204 : 404 });
    }
    return new Response(null, { status: 405 });
  };
  return { objects, ops, fetchImpl };
}

test('buildResumeObjectKey preserves exact resumes/<userId>/<candidateId>.pdf format', () => {
  assert.equal(
    buildResumeObjectKey('user-123', 'cand_456'),
    'resumes/user-123/cand_456.pdf'
  );
});

test('dry-run reads only DB records, identifies eligible/missing/invalid/orphan files, and makes zero writes', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-mig-dry-'));
  try {
    const u1Dir = path.join(tmpRoot, 'user_1');
    const u2Dir = path.join(tmpRoot, 'user_2');
    fs.mkdirSync(u1Dir, { recursive: true });
    fs.mkdirSync(u2Dir, { recursive: true });

    const validBuf = makePdf('valid');
    const validPath = path.join(u1Dir, 'cand_valid.pdf');
    fs.writeFileSync(validPath, validBuf);

    const badMagicPath = path.join(u1Dir, 'cand_badmagic.pdf');
    fs.writeFileSync(badMagicPath, Buffer.from('NOT_A_PDF'));

    const bigPath = path.join(u1Dir, 'cand_big.pdf');
    fs.writeFileSync(bigPath, Buffer.concat([Buffer.from('%PDF-1.7'), Buffer.alloc(MIGRATION_MAX_RESUME_BYTES + 10)]));

    const wrongOwnerPath = path.join(u2Dir, 'cand_wrongowner.pdf');
    fs.writeFileSync(wrongOwnerPath, makePdf('wrongowner'));

    const shaMismatchPath = path.join(u1Dir, 'cand_shamismatch.pdf');
    fs.writeFileSync(shaMismatchPath, makePdf('actual'));

    // Orphan file NOT in DB — MUST be ignored
    const orphanPath = path.join(u2Dir, 'cand_orphan.pdf');
    fs.writeFileSync(orphanPath, makePdf('orphan'));

    const pgClient = createMockPgClient([
      { id: 'cand_valid', user_id: 'user_1', resume_storage_path: validPath, resume_sha256: sha256(validBuf) },
      { id: 'cand_already', user_id: 'user_1', resume_storage_path: 'r2://resumes/user_1/cand_already.pdf' },
      { id: 'cand_missing', user_id: 'user_1', resume_storage_path: path.join(u1Dir, 'cand_missing.pdf') },
      { id: 'cand_outside', user_id: 'user_1', resume_storage_path: '/etc/passwd' },
      { id: 'cand_badmagic', user_id: 'user_1', resume_storage_path: badMagicPath },
      { id: 'cand_big', user_id: 'user_1', resume_storage_path: bigPath },
      { id: 'cand_wrongowner', user_id: 'user_1', resume_storage_path: wrongOwnerPath },
      { id: 'cand_shamismatch', user_id: 'user_1', resume_storage_path: shaMismatchPath, resume_sha256: 'deadbeef' },
    ]);
    const r2 = createMockR2();

    const report = await runResumeR2Migration({
      pgClient,
      storageRoot: tmpRoot,
      env: MOCK_R2_ENV,
      fetchImpl: r2.fetchImpl,
      // execute defaults to false (dry-run)
    });

    assert.equal(report.mode, 'dry-run');
    assert.equal(report.counts.totalDbRecords, 8);
    assert.equal(report.counts.eligible, 1);
    assert.equal(report.eligible[0].objectKey, 'resumes/user_1/cand_valid.pdf');
    assert.equal(report.counts.alreadyInR2, 1);
    assert.equal(report.counts.missing, 1);
    assert.equal(report.counts.skipped, 1);
    assert.equal(report.counts.failed, 4);
    assert.equal(report.counts.ignoredOrphanFiles, 1);
    assert.deepEqual(report.ignoredOrphanFiles, [orphanPath]);

    // Zero R2 calls and zero DB updates during dry-run
    assert.equal(r2.ops.length, 0);
    assert.equal(pgClient.rows[0].resume_storage_path, validPath);
    assert.deepEqual(pgClient.txLog, ['BEGIN READ ONLY', 'ROLLBACK']);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('execute mode uploads, verifies byte size via HEAD, updates DB transactionally, and refuses mismatched overwrites', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-mig-exec-'));
  try {
    const u1Dir = path.join(tmpRoot, 'user_1');
    fs.mkdirSync(u1Dir, { recursive: true });

    const buf1 = makePdf('cand1');
    const path1 = path.join(u1Dir, 'cand_1.pdf');
    fs.writeFileSync(path1, buf1);

    const buf2 = makePdf('cand2-different-size');
    const path2 = path.join(u1Dir, 'cand_2.pdf');
    fs.writeFileSync(path2, buf2);

    const buf3 = makePdf('cand3-already-matched');
    const path3 = path.join(u1Dir, 'cand_3.pdf');
    fs.writeFileSync(path3, buf3);

    const r2 = createMockR2();
    // Pre-seed cand_2 with different byte size (must refuse overwrite!)
    r2.objects.set('/gnanesh-ai-private-test/resumes/user_1/cand_2.pdf', Buffer.from('%PDF-1.7 short'));
    // Pre-seed cand_3 with exact matching byte size (skip upload, update DB ref safely!)
    r2.objects.set('/gnanesh-ai-private-test/resumes/user_1/cand_3.pdf', buf3);

    const pgClient = createMockPgClient([
      { id: 'cand_1', user_id: 'user_1', resume_storage_path: path1, resume_sha256: sha256(buf1) },
      { id: 'cand_2', user_id: 'user_1', resume_storage_path: path2, resume_sha256: sha256(buf2) },
      { id: 'cand_3', user_id: 'user_1', resume_storage_path: path3, resume_sha256: sha256(buf3) },
    ]);

    const report = await runResumeR2Migration({
      pgClient,
      storageRoot: tmpRoot,
      execute: true,
      env: MOCK_R2_ENV,
      fetchImpl: r2.fetchImpl,
    });

    assert.equal(report.mode, 'execute');
    assert.equal(report.counts.migrated, 2); // cand_1 uploaded + cand_3 verified existing (no double count)
    assert.equal(report.counts.skipped, 0);
    assert.equal(report.counts.failed, 1);   // cand_2 refused overwrite due to size mismatch

    // Verify DB refs updated safely
    assert.equal(pgClient.rows[0].resume_storage_path, 'r2://resumes/user_1/cand_1.pdf');
    assert.equal(pgClient.rows[1].resume_storage_path, path2); // untouched!
    assert.equal(pgClient.rows[2].resume_storage_path, 'r2://resumes/user_1/cand_3.pdf');

    // Verify cand_2 existing R2 object was NOT overwritten
    assert.equal(
      r2.objects.get('/gnanesh-ai-private-test/resumes/user_1/cand_2.pdf').toString('utf8'),
      '%PDF-1.7 short'
    );
    assert.equal(
      r2.ops.filter((o) => o.method === 'PUT' && o.keyPath.endsWith('cand_3.pdf')).length,
      0
    );
    // Rollback notes include uploaded object key for cand_1 only
    const note1 = report.rollbackNotes.find((n) => n.candidateId === 'cand_1');
    const note3 = report.rollbackNotes.find((n) => n.candidateId === 'cand_3');
    assert.equal(note1.deleteR2Key, 'resumes/user_1/cand_1.pdf');
    assert.equal(note3.deleteR2Key, null);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('execute mode rolls back uploaded R2 object when DB update fails', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-mig-rb-'));
  try {
    const u1Dir = path.join(tmpRoot, 'user_1');
    fs.mkdirSync(u1Dir, { recursive: true });
    const buf = makePdf('rollback');
    const p = path.join(u1Dir, 'cand_rb.pdf');
    fs.writeFileSync(p, buf);

    const r2 = createMockR2();
    const pgClient = createMockPgClient(
      [{ id: 'cand_rb', user_id: 'user_1', resume_storage_path: p, resume_sha256: sha256(buf) }],
      { failUpdateForId: 'cand_rb' }
    );

    const report = await runResumeR2Migration({
      pgClient,
      storageRoot: tmpRoot,
      execute: true,
      env: MOCK_R2_ENV,
      fetchImpl: r2.fetchImpl,
    });

    assert.equal(report.counts.migrated, 0);
    assert.equal(report.counts.failed, 1);
    assert.match(report.failed[0].reason, /db_update_failed_rolled_back/);
    // DB row untouched AND uploaded R2 object rolled back (deleted)!
    assert.equal(pgClient.rows[0].resume_storage_path, p);
    assert.equal(r2.objects.has('/gnanesh-ai-private-test/resumes/user_1/cand_rb.pdf'), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('execute mode rolls back uploaded R2 object when post-upload HEAD size mismatches', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-mig-head-'));
  try {
    const u1Dir = path.join(tmpRoot, 'user_1');
    fs.mkdirSync(u1Dir, { recursive: true });
    const buf = makePdf('head-mismatch');
    const p = path.join(u1Dir, 'cand_hm.pdf');
    fs.writeFileSync(p, buf);

    const r2 = createMockR2({ headSizeOverride: 1 });
    const pgClient = createMockPgClient([
      { id: 'cand_hm', user_id: 'user_1', resume_storage_path: p, resume_sha256: sha256(buf) },
    ]);

    const report = await runResumeR2Migration({
      pgClient,
      storageRoot: tmpRoot,
      execute: true,
      env: MOCK_R2_ENV,
      fetchImpl: r2.fetchImpl,
    });

    assert.equal(report.counts.migrated, 0);
    assert.equal(report.counts.failed, 1);
    assert.equal(report.failed[0].reason, 'post_upload_head_verification_failed');
    assert.equal(pgClient.rows[0].resume_storage_path, p);
    assert.equal(r2.objects.has('/gnanesh-ai-private-test/resumes/user_1/cand_hm.pdf'), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('resolveSourceLocalPath maps --source-path-prefix safely and blocks traversal/invalid paths', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-mig-prefix-'));
  try {
    const ok = resolveSourceLocalPath(
      '/app/uploads/resumes/user_1/cand_1.pdf',
      tmpRoot,
      '/app/uploads/resumes'
    );
    assert.equal(ok.ok, true);
    assert.equal(ok.remapped, true);
    assert.equal(ok.relativePath, 'user_1/cand_1.pdf');
    assert.equal(ok.resolvedPath, path.join(path.resolve(tmpRoot), 'user_1', 'cand_1.pdf'));

    const trailing = resolveSourceLocalPath(
      '/app/uploads/resumes/user_1/cand_2.pdf',
      tmpRoot,
      '/app/uploads/resumes/'
    );
    assert.equal(trailing.ok, true);
    assert.equal(trailing.resolvedPath, path.join(path.resolve(tmpRoot), 'user_1', 'cand_2.pdf'));

    assert.deepEqual(
      resolveSourceLocalPath('/app/uploads/resumes/../../etc/passwd', tmpRoot, '/app/uploads/resumes'),
      { ok: false, reason: 'path_traversal_rejected' }
    );
    assert.deepEqual(
      resolveSourceLocalPath('/app/uploads/resumes/user_1/./cand_1.pdf', tmpRoot, '/app/uploads/resumes'),
      { ok: false, reason: 'path_traversal_rejected' }
    );
    assert.deepEqual(
      resolveSourceLocalPath('/app/uploads/resumes-evil/user_1/cand_1.pdf', tmpRoot, '/app/uploads/resumes'),
      { ok: false, reason: 'path_outside_source_prefix' }
    );
    assert.deepEqual(
      resolveSourceLocalPath('/app/uploads/resumes/user_1\\cand_1.pdf', tmpRoot, '/app/uploads/resumes'),
      { ok: false, reason: 'invalid_source_path' }
    );
    assert.deepEqual(
      resolveSourceLocalPath('/app/uploads/resumes/user_1/cand_1.pdf\0.png', tmpRoot, '/app/uploads/resumes'),
      { ok: false, reason: 'invalid_source_path' }
    );
    assert.deepEqual(
      resolveSourceLocalPath('relative/user_1/cand_1.pdf', tmpRoot, '/app/uploads/resumes'),
      { ok: false, reason: 'source_path_not_absolute' }
    );

    assert.throws(
      () => resolveSourceLocalPath('/user_1/c.pdf', tmpRoot, '/'),
      /cannot be root/i
    );
    assert.throws(
      () => resolveSourceLocalPath('/app/user_1/c.pdf', tmpRoot, 'relative/prefix'),
      /absolute POSIX path/i
    );
    assert.throws(
      () => resolveSourceLocalPath('/app/user_1/c.pdf', tmpRoot, '/app\\uploads'),
      /absolute POSIX path/i
    );
    assert.throws(
      () => resolveSourceLocalPath('/app/user_1/c.pdf', tmpRoot, '/app/\0uploads'),
      /absolute POSIX path/i
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('dry-run remaps exported Render paths via sourcePathPrefix and rejects traversal rows', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-mig-remap-'));
  try {
    const u1Dir = path.join(tmpRoot, 'user_1');
    fs.mkdirSync(u1Dir, { recursive: true });
    const buf = makePdf('remapped-pdf');
    const localFile = path.join(u1Dir, 'cand_r.pdf');
    fs.writeFileSync(localFile, buf);

    const pgClient = createMockPgClient([
      {
        id: 'cand_r',
        user_id: 'user_1',
        resume_storage_path: '/app/uploads/resumes/user_1/cand_r.pdf',
        resume_sha256: sha256(buf),
      },
      {
        id: 'cand_trav',
        user_id: 'user_1',
        resume_storage_path: '/app/uploads/resumes/../../etc/passwd',
      },
      {
        id: 'cand_other_prefix',
        user_id: 'user_1',
        resume_storage_path: '/other/dir/user_1/cand_o.pdf',
      },
    ]);
    const r2 = createMockR2();

    const report = await runResumeR2Migration({
      pgClient,
      storageRoot: tmpRoot,
      sourcePathPrefix: '/app/uploads/resumes',
      env: MOCK_R2_ENV,
      fetchImpl: r2.fetchImpl,
    });

    assert.equal(report.mode, 'dry-run');
    assert.equal(report.sourcePathPrefix, '/app/uploads/resumes');
    assert.equal(report.counts.eligible, 1);
    assert.equal(report.eligible[0].sourcePath, localFile);
    assert.equal(report.eligible[0].originalDbPath, '/app/uploads/resumes/user_1/cand_r.pdf');
    assert.equal(report.counts.failed, 1);
    assert.equal(report.failed[0].reason, 'path_traversal_rejected');
    assert.equal(report.counts.skipped, 1);
    assert.equal(report.skipped[0].reason, 'path_outside_source_prefix');
    assert.equal(r2.ops.length, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('upload-only mode verifies byte size + MD5, preserves overwrite protection, and never updates PostgreSQL', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-mig-uo-'));
  try {
    const u1Dir = path.join(tmpRoot, 'user_1');
    fs.mkdirSync(u1Dir, { recursive: true });

    const bufNew = makePdf('upload-only-new');
    const pathNew = path.join(u1Dir, 'cand_new.pdf');
    fs.writeFileSync(pathNew, bufNew);

    const bufSame = makePdf('upload-only-same');
    const pathSame = path.join(u1Dir, 'cand_same.pdf');
    fs.writeFileSync(pathSame, bufSame);

    const bufMd5Mismatch = makePdf('AAAA-same-length');
    const pathMd5Mismatch = path.join(u1Dir, 'cand_md5mm.pdf');
    fs.writeFileSync(pathMd5Mismatch, bufMd5Mismatch);

    // Same exact byte length, different bytes => different MD5
    const existingDifferentBytes = makePdf('BBBB-same-length');
    assert.equal(existingDifferentBytes.length, bufMd5Mismatch.length);
    assert.notEqual(md5(existingDifferentBytes), md5(bufMd5Mismatch));

    const r2 = createMockR2();
    r2.objects.set('/gnanesh-ai-private-test/resumes/user_1/cand_same.pdf', bufSame);
    r2.objects.set('/gnanesh-ai-private-test/resumes/user_1/cand_md5mm.pdf', existingDifferentBytes);

    const pgClient = createMockPgClient([
      { id: 'cand_new', user_id: 'user_1', resume_storage_path: pathNew, resume_sha256: sha256(bufNew) },
      { id: 'cand_same', user_id: 'user_1', resume_storage_path: pathSame, resume_sha256: sha256(bufSame) },
      { id: 'cand_md5mm', user_id: 'user_1', resume_storage_path: pathMd5Mismatch, resume_sha256: sha256(bufMd5Mismatch) },
    ]);

    // Mutually exclusive with --execute
    await assert.rejects(
      () =>
        runResumeR2Migration({
          pgClient,
          storageRoot: tmpRoot,
          execute: true,
          uploadOnly: true,
          env: MOCK_R2_ENV,
          fetchImpl: r2.fetchImpl,
        }),
      /mutually exclusive/i
    );

    const report = await runResumeR2Migration({
      pgClient,
      storageRoot: tmpRoot,
      uploadOnly: true,
      env: MOCK_R2_ENV,
      fetchImpl: r2.fetchImpl,
    });

    assert.equal(report.mode, 'upload-only');
    assert.equal(report.counts.uploadedOnly, 1); // cand_new uploaded (no double count with skipped)
    assert.equal(report.counts.skipped, 1);      // cand_same already verified match
    assert.equal(report.counts.migrated, 0);
    assert.equal(report.counts.failed, 1);       // cand_md5mm refused overwrite due to MD5 mismatch
    assert.equal(report.failed[0].reason, 'r2_object_exists_md5_mismatch_refused_overwrite');

    const newRec = report.uploadedOnly.find((r) => r.candidateId === 'cand_new');
    assert.equal(newRec.md5Match, true);
    assert.equal(newRec.uploadedNew, true);
    assert.equal(newRec.verifiedHeadBytes, bufNew.length);

    // Zero PostgreSQL writes — strictly read-only transaction!
    assert.deepEqual(pgClient.txLog, ['BEGIN READ ONLY', 'ROLLBACK']);
    assert.equal(pgClient.rows[0].resume_storage_path, pathNew);
    assert.equal(pgClient.rows[1].resume_storage_path, pathSame);
    assert.equal(pgClient.rows[2].resume_storage_path, pathMd5Mismatch);

    // Existing mismatched R2 object was NOT overwritten
    assert.deepEqual(
      r2.objects.get('/gnanesh-ai-private-test/resumes/user_1/cand_md5mm.pdf'),
      existingDifferentBytes
    );
    // cand_same was NOT re-uploaded
    assert.equal(
      r2.ops.filter((o) => o.method === 'PUT' && o.keyPath.endsWith('cand_same.pdf')).length,
      0
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('post-upload ETag/MD5 mismatch rolls back uploaded object; multipart ETag does not false-fail', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-mig-md5-'));
  try {
    const u1Dir = path.join(tmpRoot, 'user_1');
    fs.mkdirSync(u1Dir, { recursive: true });
    const buf = makePdf('md5-verify');
    const p = path.join(u1Dir, 'cand_bad_md5.pdf');
    fs.writeFileSync(p, buf);

    const wrongMd5 = '00000000000000000000000000000000';
    const r2Bad = createMockR2({ etagOverride: wrongMd5 });
    const pgBad = createMockPgClient([
      { id: 'cand_bad_md5', user_id: 'user_1', resume_storage_path: p, resume_sha256: sha256(buf) },
    ]);

    const badReport = await runResumeR2Migration({
      pgClient: pgBad,
      storageRoot: tmpRoot,
      uploadOnly: true,
      env: MOCK_R2_ENV,
      fetchImpl: r2Bad.fetchImpl,
    });

    assert.equal(badReport.counts.uploadedOnly, 0);
    assert.equal(badReport.counts.failed, 1);
    assert.equal(badReport.failed[0].reason, 'post_upload_md5_verification_failed');
    assert.equal(badReport.failed[0].md5Match, false);
    assert.equal(r2Bad.objects.has('/gnanesh-ai-private-test/resumes/user_1/cand_bad_md5.pdf'), false);
    assert.equal(pgBad.rows[0].resume_storage_path, p);

    // Multipart ETag (e.g. "<hex>-2") is not a single-part MD5 => md5Match is null, size verified
    const r2Mp = createMockR2({ etagOverride: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-2' });
    const pgMp = createMockPgClient([
      { id: 'cand_bad_md5', user_id: 'user_1', resume_storage_path: p, resume_sha256: sha256(buf) },
    ]);
    const mpReport = await runResumeR2Migration({
      pgClient: pgMp,
      storageRoot: tmpRoot,
      uploadOnly: true,
      env: MOCK_R2_ENV,
      fetchImpl: r2Mp.fetchImpl,
    });
    assert.equal(mpReport.counts.uploadedOnly, 1);
    assert.equal(mpReport.counts.failed, 0);
    assert.equal(mpReport.uploadedOnly[0].md5Match, null);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('durable JSONL progress log records per-row statuses and rollback info with zero secrets', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-mig-log-'));
  const logPath = path.join(tmpRoot, 'logs', 'progress.jsonl');
  try {
    const u1Dir = path.join(tmpRoot, 'user_1');
    fs.mkdirSync(u1Dir, { recursive: true });
    const bufOk = makePdf('log-ok');
    const pathOk = path.join(u1Dir, 'cand_ok.pdf');
    fs.writeFileSync(pathOk, bufOk);

    const bufFail = makePdf('log-fail');
    const pathFail = path.join(u1Dir, 'cand_fail.pdf');
    fs.writeFileSync(pathFail, bufFail);

    const r2 = createMockR2();
    const pgClient = createMockPgClient(
      [
        { id: 'cand_ok', user_id: 'user_1', resume_storage_path: pathOk, resume_sha256: sha256(bufOk) },
        { id: 'cand_fail', user_id: 'user_1', resume_storage_path: pathFail, resume_sha256: sha256(bufFail) },
      ],
      { failUpdateForId: 'cand_fail' }
    );

    const emitted = [];
    const report = await runResumeR2Migration({
      pgClient,
      storageRoot: tmpRoot,
      execute: true,
      progressLogPath: logPath,
      onProgress: (rec) => emitted.push(rec),
      env: MOCK_R2_ENV,
      fetchImpl: r2.fetchImpl,
    });

    assert.equal(report.progressLogPath, path.resolve(logPath));
    assert.equal(fs.existsSync(logPath), true);

    const rawText = fs.readFileSync(logPath, 'utf8');
    // Zero secrets or signed URLs in log output
    assert.equal(rawText.includes(MOCK_R2_ENV.R2_SECRET_ACCESS_KEY), false);
    assert.equal(rawText.includes(MOCK_R2_ENV.R2_ACCESS_KEY_ID), false);
    assert.equal(rawText.includes('X-Amz-Signature'), false);

    const lines = rawText.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(emitted.length, 2);

    const okLine = lines.find((l) => l.candidateId === 'cand_ok');
    assert.equal(okLine.mode, 'execute');
    assert.equal(okLine.userId, 'user_1');
    assert.equal(okLine.objectKey, 'resumes/user_1/cand_ok.pdf');
    assert.equal(okLine.uploadStatus, 'uploaded');
    assert.equal(okLine.verificationStatus, 'verified');
    assert.equal(okLine.dbUpdateStatus, 'committed');
    assert.equal(okLine.md5Match, true);
    assert.equal(okLine.rollback.deleteR2Key, 'resumes/user_1/cand_ok.pdf');
    assert.ok(okLine.timestamp);

    const failLine = lines.find((l) => l.candidateId === 'cand_fail');
    assert.equal(failLine.uploadStatus, 'uploaded');
    assert.equal(failLine.verificationStatus, 'verified');
    assert.equal(failLine.dbUpdateStatus, 'rolled_back');
    assert.equal(failLine.md5Match, true);
    assert.equal(failLine.rollback.rolledBack, true);
    assert.equal(failLine.rollback.deleteR2Key, 'resumes/user_1/cand_fail.pdf');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('sanitized rollback delete failure warning logs only key/code/status with zero secrets', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-mig-rbwarn-'));
  const logPath = path.join(tmpRoot, 'rbwarn.jsonl');
  try {
    const u1Dir = path.join(tmpRoot, 'user_1');
    fs.mkdirSync(u1Dir, { recursive: true });
    const buf = makePdf('rb-delete-fail');
    const p = path.join(u1Dir, 'cand_rbwarn.pdf');
    fs.writeFileSync(p, buf);

    const r2 = createMockR2({ failDeleteStatus: 500, failDeleteForSuffix: 'cand_rbwarn.pdf' });
    const pgClient = createMockPgClient(
      [{ id: 'cand_rbwarn', user_id: 'user_1', resume_storage_path: p, resume_sha256: sha256(buf) }],
      { failUpdateForId: 'cand_rbwarn' }
    );

    const warnings = [];
    const report = await runResumeR2Migration({
      pgClient,
      storageRoot: tmpRoot,
      execute: true,
      progressLogPath: logPath,
      onWarn: (msg, details) => warnings.push({ msg, details }),
      env: MOCK_R2_ENV,
      fetchImpl: r2.fetchImpl,
    });

    assert.equal(report.counts.failed, 1);
    assert.equal(report.counts.rollbackWarnings, 1);
    assert.equal(report.rollbackWarnings.length, 1);
    assert.equal(warnings.length, 1);

    const w = report.rollbackWarnings[0];
    assert.equal(w.candidateId, 'cand_rbwarn');
    assert.equal(w.key, 'resumes/user_1/cand_rbwarn.pdf');
    assert.ok(w.code);
    assert.equal(w.status, 502); // sanitized R2 500 mapped to 502 STORAGE_ERROR

    const serialized = JSON.stringify({ warnings, report, log: fs.readFileSync(logPath, 'utf8') });
    assert.equal(serialized.includes(MOCK_R2_ENV.R2_SECRET_ACCESS_KEY), false);
    assert.equal(serialized.includes(MOCK_R2_ENV.R2_ACCESS_KEY_ID), false);
    assert.equal(serialized.includes('X-Amz-Signature'), false);
    assert.equal(serialized.includes('Authorization'), false);

    const logEntry = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
    assert.equal(logEntry.rollback.rolledBack, false);
    assert.equal(logEntry.rollback.warning.key, 'resumes/user_1/cand_rbwarn.pdf');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('overwrite-mismatch preserves pre-existing R2 object if post-upload HEAD verification fails', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-mig-ow-'));
  try {
    const u1Dir = path.join(tmpRoot, 'user_1');
    fs.mkdirSync(u1Dir, { recursive: true });
    const buf = makePdf('new-overwrite-body');
    const p = path.join(u1Dir, 'cand_ow.pdf');
    fs.writeFileSync(p, buf);

    const existing = Buffer.from('%PDF-1.7 old');
    let headCount = 0;
    const r2 = createMockR2({
      etagOverride: (_key, _b, method) => {
        if (method === 'HEAD') {
          headCount += 1;
          return headCount === 1 ? md5(existing) : 'ffffffffffffffffffffffffffffffff';
        }
        return md5(buf);
      },
    });
    r2.objects.set('/gnanesh-ai-private-test/resumes/user_1/cand_ow.pdf', existing);

    const pgClient = createMockPgClient([
      { id: 'cand_ow', user_id: 'user_1', resume_storage_path: p, resume_sha256: sha256(buf) },
    ]);

    const warnings = [];
    const report = await runResumeR2Migration({
      pgClient,
      storageRoot: tmpRoot,
      uploadOnly: true,
      overwriteMismatch: true,
      onWarn: (msg, details) => warnings.push({ msg, details }),
      env: MOCK_R2_ENV,
      fetchImpl: r2.fetchImpl,
    });

    assert.equal(report.counts.failed, 1);
    assert.equal(report.counts.rollbackWarnings, 1);
    assert.equal(warnings.length, 1);
    assert.equal(report.rollbackWarnings[0].code, 'OVERWRITE_VERIFICATION_FAILED_MANUAL_REVIEW');
    // Must NOT delete the key when it existed before the overwrite attempt!
    assert.equal(r2.objects.has('/gnanesh-ai-private-test/resumes/user_1/cand_ow.pdf'), true);
    assert.equal(r2.ops.filter((o) => o.method === 'DELETE').length, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
