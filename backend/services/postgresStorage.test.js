import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  getDatabaseTargetCategory,
  resolvePgSslConfig,
  runMigration016FileBlobs,
} from '../database/db.js';
import {
  assertProductionStorageConfigured,
  categoryFileExists,
  deleteCategoryFile,
  deleteResumePdf,
  getActiveStorageProvider,
  getCategoryFileSize,
  getPostgresStorageUsage,
  getStorageHealth,
  readCategoryFile,
  readResumePdf,
  storeCategoryFile,
  storeResumePdf,
} from './objectStorageService.js';
import { getUserStorageUsage } from './storageService.js';
import { recoverDriveResumePdf } from './googleSheetSyncService.js';

const PG_ENV = {
  NODE_ENV: 'production',
  STORAGE_PROVIDER: 'postgres',
  DATABASE_URL: 'postgresql://mock@localhost:5432/mock',
  ALLOW_EPHEMERAL_STORAGE: 'false',
  POSTGRES_STORAGE_WARN_BYTES: '100',
};

function makeSqliteDb(dbPath) {
  const raw = new Database(dbPath);
  raw.pragma('journal_mode = WAL');
  raw.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, user_id TEXT, files_json TEXT);
    CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, user_id TEXT, file_type TEXT, extracted_text TEXT, metadata_json TEXT);
    CREATE TABLE IF NOT EXISTS generated_documents (id TEXT PRIMARY KEY, user_id TEXT, filename TEXT, content_json TEXT);
    CREATE TABLE IF NOT EXISTS generated_images (filename TEXT PRIMARY KEY, user_id TEXT, mime_type TEXT, created_at TEXT);
    CREATE TABLE IF NOT EXISTS shortlist_candidates (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      resume_storage_path TEXT,
      resume_sha256 TEXT,
      resume_size_bytes INTEGER,
      resume_filename TEXT,
      drive_file_id TEXT,
      updated_at TEXT
    );
  `);
  return {
    raw,
    isPostgres: false,
    async query(sql, params = []) {
      return raw.prepare(sql).all(...params);
    },
    async queryOne(sql, params = []) {
      return raw.prepare(sql).get(...params) || null;
    },
    async execute(sql, params = []) {
      const info = raw.prepare(sql).run(...params);
      return { changes: info.changes, rowCount: info.changes };
    },
    close() {
      raw.close();
    },
  };
}

test('STORAGE_PROVIDER=postgres passes production storage check with ALLOW_EPHEMERAL_STORAGE=false', () => {
  assert.equal(getActiveStorageProvider(PG_ENV), 'postgres');
  assert.equal(getActiveStorageProvider({ STORAGE_PROVIDER: 'pg' }), 'postgres');
  assert.deepEqual(assertProductionStorageConfigured(PG_ENV), {
    provider: 'postgres',
    persistent: true,
  });
  const health = getStorageHealth(PG_ENV);
  assert.equal(health.provider, 'postgres');
  assert.equal(health.persistent, true);
  assert.equal(health.configured, true);

  assert.throws(
    () =>
      assertProductionStorageConfigured({
        NODE_ENV: 'production',
        STORAGE_PROVIDER: 'postgres',
        DATABASE_URL: '',
      }),
    /DATABASE_URL/i
  );
  // Ephemeral local production still strictly rejected
  assert.throws(
    () =>
      assertProductionStorageConfigured({
        NODE_ENV: 'production',
        STORAGE_PROVIDER: 'local',
        ALLOW_EPHEMERAL_STORAGE: 'false',
      }),
    /persistent storage/i
  );
});

test('Migration 016 is idempotent; full upload/read/restart/delete/integrity/RBAC lifecycle works', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-pgblob-'));
  const dbPath = path.join(tmpDir, 'test.db');
  let dbClient = makeSqliteDb(dbPath);
  try {
    const first = await runMigration016FileBlobs(dbClient);
    assert.equal(first.applied, true);
    const second = await runMigration016FileBlobs(dbClient);
    assert.equal(second.alreadyApplied, true);

    const pdfBuf = Buffer.from('%PDF-1.7\n% persistent resume content\n%%EOF\n');
    const ref = await storeResumePdf({
      userId: 'user_a',
      candidateId: 'cand_1',
      buffer: pdfBuf,
      storageRoot: tmpDir,
      dbClient,
      env: PG_ENV,
    });
    assert.equal(ref, 'pg://resumes/user_a/cand_1.pdf');

    const imgBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    await storeCategoryFile({
      category: 'generated-images',
      filename: 'upload-1.png',
      buffer: imgBuf,
      contentType: 'image/png',
      ownerUserId: 'user_a',
      dbClient,
      env: PG_ENV,
    });
    await dbClient.execute(
      `INSERT INTO generated_images (filename, user_id, mime_type, created_at) VALUES (?, ?, ?, ?)`,
      ['upload-1.png', 'user_a', 'image/png', new Date().toISOString()]
    );

    const docBuf = Buffer.from('Hello uploaded document!');
    await storeCategoryFile({
      category: 'uploaded-docs',
      filename: 'doc_1.txt',
      buffer: docBuf,
      contentType: 'text/plain',
      ownerUserId: 'user_a',
      dbClient,
      env: PG_ENV,
    });
    await dbClient.execute(
      `INSERT INTO documents (id, user_id, file_type, extracted_text, metadata_json) VALUES (?, ?, ?, ?, ?)`,
      ['doc_1', 'user_a', 'txt', 'Hello', '{}']
    );

    // Simulate full backend restart by closing & reopening the DB!
    dbClient.close();
    dbClient = makeSqliteDb(dbPath);

    // All blobs MUST survive restart intact!
    const readPdf = await readResumePdf({
      storageRef: ref,
      storageRoot: tmpDir,
      ownerUserId: 'user_a',
      dbClient,
      env: PG_ENV,
    });
    assert.deepEqual(readPdf, pdfBuf);

    assert.equal(
      await categoryFileExists({ category: 'uploaded-docs', filename: 'doc_1.txt', ownerUserId: 'user_a', dbClient, env: PG_ENV }),
      true
    );
    assert.equal(
      await getCategoryFileSize({ category: 'uploaded-docs', filename: 'doc_1.txt', ownerUserId: 'user_a', dbClient, env: PG_ENV }),
      docBuf.length
    );
    const readDoc = await readCategoryFile({
      category: 'uploaded-docs',
      filename: 'doc_1.txt',
      ownerUserId: 'user_a',
      dbClient,
      env: PG_ENV,
    });
    assert.deepEqual(readDoc.buffer, docBuf);

    // Cross-user access MUST be strictly denied!
    await assert.rejects(
      () => readResumePdf({ storageRef: ref, storageRoot: tmpDir, ownerUserId: 'user_b', dbClient, env: PG_ENV }),
      (err) => err.status === 403
    );
    await assert.rejects(
      () => deleteResumePdf({ storageRef: ref, storageRoot: tmpDir, ownerUserId: 'user_b', dbClient, env: PG_ENV }),
      (err) => err.status === 403
    );
    await assert.rejects(
      () => readCategoryFile({ category: 'uploaded-docs', filename: 'doc_1.txt', ownerUserId: 'user_b', dbClient, env: PG_ENV }),
      (err) => err.status === 403
    );
    await assert.rejects(
      () => deleteCategoryFile({ category: 'uploaded-docs', filename: 'doc_1.txt', ownerUserId: 'user_b', dbClient, env: PG_ENV }),
      (err) => err.status === 403
    );

    // Storage usage & warning threshold
    const usage = await getPostgresStorageUsage({ dbClient, env: PG_ENV });
    assert.equal(usage.blobCount, 3);
    assert.equal(usage.blobBytes, pdfBuf.length + imgBuf.length + docBuf.length);
    assert.equal(usage.nearLimit, false);

    const overThreshold = await getPostgresStorageUsage({
      dbClient,
      env: { ...PG_ENV, POSTGRES_STORAGE_WARN_BYTES: '10' },
    });
    assert.equal(overThreshold.nearLimit, true);

    // Per-user storageService.js integration
    const userUsage = await getUserStorageUsage('user_a', { dbClient, env: PG_ENV });
    assert.equal(userUsage.storageProvider, 'postgres');
    assert.equal(userUsage.fileBytes, docBuf.length + imgBuf.length);
    const otherUsage = await getUserStorageUsage('user_b', { dbClient, env: PG_ENV });
    assert.equal(otherUsage.fileBytes, 0);

    // Corrupted blob data MUST trigger STORAGE_INTEGRITY_MISMATCH
    await dbClient.execute(`UPDATE file_blobs SET data = ? WHERE object_key = ?`, [
      Buffer.from('CORRUPTED'),
      'uploaded-docs/doc_1.txt',
    ]);
    await assert.rejects(
      () => readCategoryFile({ category: 'uploaded-docs', filename: 'doc_1.txt', ownerUserId: 'user_a', dbClient, env: PG_ENV }),
      (err) => err.code === 'STORAGE_INTEGRITY_MISMATCH'
    );

    // Clean delete by owner
    assert.equal(
      await deleteResumePdf({ storageRef: ref, storageRoot: tmpDir, ownerUserId: 'user_a', dbClient, env: PG_ENV }),
      true
    );
    assert.equal(
      await readResumePdf({ storageRef: ref, storageRoot: tmpDir, ownerUserId: 'user_a', dbClient, env: PG_ENV }),
      null
    );
  } finally {
    dbClient.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('recoverDriveResumePdf restores missing Google Form resume into postgres file_blobs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-drive-rec-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const dbClient = makeSqliteDb(dbPath);
  try {
    await runMigration016FileBlobs(dbClient);
    await dbClient.execute(
      `INSERT INTO shortlist_candidates (id, user_id, resume_storage_path, drive_file_id, resume_filename)
       VALUES (?, ?, ?, ?, ?)`,
      ['cand_drive_1', 'admin_1', '/app/uploads/resumes/admin_1/cand_drive_1.pdf', 'DRIVE_FILE_ID_123456', 'alice.pdf']
    );

    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const env = {
      ...PG_ENV,
      GOOGLE_SERVICE_ACCOUNT_EMAIL: 'sa@test.iam.gserviceaccount.com',
      GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    };
    const recoveredPdf = Buffer.from('%PDF-1.7\n% recovered from Google Drive\n%%EOF\n');

    const res = await recoverDriveResumePdf({
      candidateRow: {
        id: 'cand_drive_1',
        user_id: 'admin_1',
        drive_file_id: 'DRIVE_FILE_ID_123456',
      },
      dbClient,
      storageRoot: tmpDir,
      env,
      fetchImpl: async (url) => {
        if (String(url).includes('oauth2.googleapis.com')) {
          return new Response(JSON.stringify({ access_token: 'mock-tok', expires_in: 3600 }), { status: 200 });
        }
        return new Response(recoveredPdf, {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        });
      },
    });

    assert.equal(res.recovered, true);
    assert.equal(res.storageRef, 'pg://resumes/admin_1/cand_drive_1.pdf');
    assert.deepEqual(res.buffer, recoveredPdf);

    const updated = await dbClient.queryOne('SELECT * FROM shortlist_candidates WHERE id = ?', ['cand_drive_1']);
    assert.equal(updated.resume_storage_path, 'pg://resumes/admin_1/cand_drive_1.pdf');
    assert.equal(updated.resume_size_bytes, recoveredPdf.length);

    const storedBuf = await readResumePdf({
      storageRef: updated.resume_storage_path,
      storageRoot: tmpDir,
      ownerUserId: 'admin_1',
      dbClient,
      env,
    });
    assert.deepEqual(storedBuf, recoveredPdf);
  } finally {
    dbClient.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('getDatabaseTargetCategory and resolvePgSslConfig enforce safe Neon SSL defaults without leaking URLs', () => {
  const neonDirect = 'postgresql://user:pass@ep-cool-sky-123456.us-east-2.aws.neon.tech/neondb?sslmode=require';
  const neonPooled = 'postgresql://user:pass@ep-cool-sky-123456-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require';
  const renderDb = 'postgresql://user:pass@dpg-abc123.oregon-postgres.render.com/dbname';
  const localDb = 'postgresql://techsupport@127.0.0.1:5432/gnanesh_ai_local';
  const otherDb = 'postgresql://user:pass@db.example.internal:5432/app';

  assert.equal(getDatabaseTargetCategory(''), 'sqlite');
  assert.equal(getDatabaseTargetCategory(neonDirect), 'neon-direct');
  assert.equal(getDatabaseTargetCategory(neonPooled), 'neon-pooled');
  assert.equal(getDatabaseTargetCategory(renderDb), 'render');
  assert.equal(getDatabaseTargetCategory(localDb), 'local');
  assert.equal(getDatabaseTargetCategory(otherDb), 'postgresql');
  assert.equal(getDatabaseTargetCategory('not-a-valid-url'), 'postgresql');

  assert.deepEqual(resolvePgSslConfig(neonDirect, {}), { rejectUnauthorized: true });
  assert.deepEqual(resolvePgSslConfig(neonPooled, {}), { rejectUnauthorized: true });
  assert.deepEqual(resolvePgSslConfig(neonDirect, { PGSSL_REJECT_UNAUTHORIZED: 'false' }), {
    rejectUnauthorized: false,
  });
  assert.equal(resolvePgSslConfig(localDb, { PGSSLMODE: 'disable' }), false);
  assert.deepEqual(resolvePgSslConfig(renderDb, {}), { rejectUnauthorized: true });
  assert.deepEqual(resolvePgSslConfig(renderDb, { PGSSL_REJECT_UNAUTHORIZED: 'false' }), {
    rejectUnauthorized: false,
  });
  assert.deepEqual(resolvePgSslConfig(renderDb, { PGSSL_REJECT_UNAUTHORIZED: 'true' }), {
    rejectUnauthorized: true,
  });
});
