import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  R2_REF_PREFIX,
  assertProductionStorageConfigured,
  buildObjectKey,
  categoryFileExists,
  deleteCategoryFile,
  deleteResumePdf,
  getActiveStorageProvider,
  getR2Config,
  getR2SignedReadUrl,
  getStorageHealth,
  isR2Ref,
  r2DeleteObject,
  r2GetObject,
  r2HeadObject,
  r2PutObject,
  readCategoryFile,
  readResumePdf,
  signR2Request,
  storeCategoryFile,
  storeResumePdf,
  validateObjectKey,
} from './objectStorageService.js';
import { MAX_RESUME_SIZE_BYTES } from './resumeShortlisterService.js';
import { MAX_SYNC_PDF_BYTES } from './googleSheetSyncService.js';
import { getUserStorageUsage } from './storageService.js';

const MOCK_R2_ENV = {
  NODE_ENV: 'production',
  STORAGE_PROVIDER: 'r2',
  R2_ACCOUNT_ID: '0123456789abcdef',
  R2_BUCKET_NAME: 'gnanesh-ai-private-test',
  R2_ACCESS_KEY_ID: 'test-access-key-id',
  R2_SECRET_ACCESS_KEY: 'test-super-secret-key-never-log',
  R2_REGION: 'auto',
  R2_SIGNED_URL_TTL_SECONDS: '300',
};

function createMockR2Fetch() {
  const store = new Map();
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    calls.push({ url, method, headers: options.headers || {} });
    const keyPath = new URL(url).pathname;

    if (method === 'PUT') {
      store.set(keyPath, {
        body: Buffer.from(options.body),
        contentType: options.headers?.['content-type'] || 'application/octet-stream',
      });
      return new Response(null, { status: 200 });
    }
    if (method === 'GET') {
      const obj = store.get(keyPath);
      if (!obj) return new Response('NotFound', { status: 404 });
      return new Response(obj.body, {
        status: 200,
        headers: { 'content-type': obj.contentType },
      });
    }
    if (method === 'HEAD') {
      const obj = store.get(keyPath);
      if (!obj) return new Response(null, { status: 404 });
      return new Response(null, {
        status: 200,
        headers: {
          'content-length': String(obj.body.length),
          'content-type': obj.contentType,
        },
      });
    }
    if (method === 'DELETE') {
      const existed = store.delete(keyPath);
      return new Response(null, { status: existed ? 204 : 404 });
    }
    return new Response('MethodNotAllowed', { status: 405 });
  };
  return { store, calls, fetchImpl };
}

test('validateObjectKey and buildObjectKey strictly block traversal and malformed keys', () => {
  assert.equal(buildObjectKey('resumes', 'user_1', 'cand_2.pdf'), 'resumes/user_1/cand_2.pdf');
  for (const bad of ['', '/abs/key.pdf', 'a/../b.pdf', 'a\\b.pdf', 'a//b.pdf', 'a/b\0.pdf', 'a/bad space.pdf']) {
    assert.throws(() => validateObjectKey(bad), /Invalid|required/i, `Should reject ${JSON.stringify(bad)}`);
  }
});

test('getR2Config, production fail-fast guard, and health summary never leak secrets', () => {
  const cfg = getR2Config(MOCK_R2_ENV);
  assert.equal(cfg.configured, true);
  assert.equal(cfg.endpoint, 'https://0123456789abcdef.r2.cloudflarestorage.com');
  assert.equal(getActiveStorageProvider(MOCK_R2_ENV), 'r2');

  const prodOk = assertProductionStorageConfigured(MOCK_R2_ENV);
  assert.deepEqual(prodOk, { provider: 'r2', persistent: true });

  // Production without R2 MUST refuse to start (never silently fall back to ephemeral disk!)
  assert.throws(
    () => assertProductionStorageConfigured({ NODE_ENV: 'production' }),
    /refusing to silently fall back/i
  );

  // Explicit opt-out allowed only when explicitly set
  const optedOut = assertProductionStorageConfigured({
    NODE_ENV: 'production',
    ALLOW_EPHEMERAL_STORAGE: 'true',
  });
  assert.deepEqual(optedOut, { provider: 'local', persistent: false });

  // Incomplete R2 config throws fatal error
  assert.throws(
    () => assertProductionStorageConfigured({ NODE_ENV: 'production', STORAGE_PROVIDER: 'r2', R2_BUCKET_NAME: 'only' }),
    /missing Cloudflare R2/i
  );

  // Health summary contains zero credentials
  const health = getStorageHealth(MOCK_R2_ENV);
  assert.deepEqual(health, {
    provider: 'r2',
    configured: true,
    persistent: true,
    bucketConfigured: true,
  });
  assert.equal(JSON.stringify(health).includes(MOCK_R2_ENV.R2_SECRET_ACCESS_KEY), false);
});

test('SigV4 request signing and presigned private GET URL generation are valid and bounded', () => {
  const signed = signR2Request({
    method: 'PUT',
    key: 'resumes/u1/c1.pdf',
    payloadBuffer: Buffer.from('%PDF-1.7'),
    contentType: 'application/pdf',
    env: MOCK_R2_ENV,
    now: new Date('2026-12-23T12:00:00.000Z'),
  });
  assert.equal(signed.url, 'https://0123456789abcdef.r2.cloudflarestorage.com/gnanesh-ai-private-test/resumes/u1/c1.pdf');
  assert.match(signed.headers.Authorization, /^AWS4-HMAC-SHA256 Credential=test-access-key-id\/20261223\/auto\/s3\/aws4_request/);
  assert.equal(signed.headers['x-amz-date'], '20261223T120000Z');
  assert.equal(signed.headers['content-type'], 'application/pdf');
  assert.equal(signed.headers.Authorization.includes(MOCK_R2_ENV.R2_SECRET_ACCESS_KEY), false);

  const presigned = getR2SignedReadUrl({
    key: 'resumes/u1/c1.pdf',
    expiresInSeconds: 99999, // must clamp to 3600
    filename: 'alice-resume.pdf',
    inline: true,
    env: MOCK_R2_ENV,
    now: new Date('2026-12-23T12:00:00.000Z'),
  });
  const parsed = new URL(presigned);
  assert.equal(parsed.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
  assert.equal(parsed.searchParams.get('X-Amz-Expires'), '3600');
  assert.equal(parsed.searchParams.get('response-content-disposition'), 'inline; filename="alice-resume.pdf"');
  assert.ok(/^[0-9a-f]{64}$/.test(parsed.searchParams.get('X-Amz-Signature') || ''));
  assert.equal(presigned.includes(MOCK_R2_ENV.R2_SECRET_ACCESS_KEY), false);
});

test('R2 upload, download, head, delete, ownership isolation, and error handling work safely', async () => {
  const { fetchImpl } = createMockR2Fetch();
  const pdfBuf = Buffer.from('%PDF-1.7 test resume content');

  // Upload resume PDF to R2
  const ref = await storeResumePdf({
    userId: 'user_a',
    candidateId: 'cand_1',
    buffer: pdfBuf,
    storageRoot: '/tmp/unused',
    env: MOCK_R2_ENV,
    fetchImpl,
  });
  assert.equal(isR2Ref(ref), true);
  assert.equal(ref, `${R2_REF_PREFIX}resumes/user_a/cand_1.pdf`);

  // Owner read succeeds
  const readOk = await readResumePdf({
    storageRef: ref,
    storageRoot: '/tmp/unused',
    ownerUserId: 'user_a',
    env: MOCK_R2_ENV,
    fetchImpl,
  });
  assert.deepEqual(readOk, pdfBuf);

  // Cross-user read & delete blocked by ownership prefix check
  await assert.rejects(
    () => readResumePdf({ storageRef: ref, ownerUserId: 'user_b', env: MOCK_R2_ENV, fetchImpl }),
    /ownership mismatch/i
  );
  await assert.rejects(
    () => deleteResumePdf({ storageRef: ref, ownerUserId: 'user_b', env: MOCK_R2_ENV, fetchImpl }),
    /ownership mismatch/i
  );

  // Head & delete
  const head = await r2HeadObject({ key: 'resumes/user_a/cand_1.pdf', env: MOCK_R2_ENV, fetchImpl });
  assert.equal(head.exists, true);
  assert.equal(head.contentLength, pdfBuf.length);

  assert.equal(
    await deleteResumePdf({ storageRef: ref, ownerUserId: 'user_a', env: MOCK_R2_ENV, fetchImpl }),
    true
  );
  assert.equal(await r2GetObject({ key: 'resumes/user_a/cand_1.pdf', env: MOCK_R2_ENV, fetchImpl }), null);
  assert.deepEqual(
    await r2DeleteObject({ key: 'resumes/user_a/cand_1.pdf', env: MOCK_R2_ENV, fetchImpl }),
    { deleted: false, key: 'resumes/user_a/cand_1.pdf' }
  );

  // Oversized & empty upload rejections
  await assert.rejects(
    () => r2PutObject({ key: 'resumes/user_a/empty.pdf', buffer: Buffer.alloc(0), env: MOCK_R2_ENV, fetchImpl }),
    /empty/i
  );
  await assert.rejects(
    () =>
      r2PutObject({
        key: 'resumes/user_a/big.pdf',
        buffer: Buffer.alloc(6 * 1024 * 1024, 1),
        maxBytes: 5 * 1024 * 1024,
        env: MOCK_R2_ENV,
        fetchImpl,
      }),
    /exceeds/i
  );

  // Failure scenarios redact secrets
  const fail403Fetch = async () => new Response('Forbidden', { status: 403 });
  await assert.rejects(
    () => r2PutObject({ key: 'resumes/u1/x.pdf', buffer: Buffer.from('abc'), env: MOCK_R2_ENV, fetchImpl: fail403Fetch }),
    (err) => {
      assert.match(err.message, /HTTP 403/);
      assert.equal(err.message.includes(MOCK_R2_ENV.R2_SECRET_ACCESS_KEY), false);
      return true;
    }
  );

  const timeoutFetch = async () => {
    const e = new Error('aborted');
    e.name = 'TimeoutError';
    throw e;
  };
  await assert.rejects(
    () => r2GetObject({ key: 'resumes/u1/x.pdf', env: MOCK_R2_ENV, fetchImpl: timeoutFetch }),
    /timed out/i
  );
});

test('Local storage adapter preserves upload, download, exists, delete, and traversal protection', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-storage-test-'));
  const localEnv = { NODE_ENV: 'development', STORAGE_PROVIDER: 'local' };
  try {
    const res = await storeCategoryFile({
      category: 'uploaded-docs',
      filename: 'doc-123.pdf',
      buffer: Buffer.from('%PDF-1.7 local'),
      contentType: 'application/pdf',
      localDir: tmpDir,
      env: localEnv,
    });
    assert.ok(res.ref.startsWith(tmpDir));
    assert.equal(
      await categoryFileExists({ category: 'uploaded-docs', filename: 'doc-123.pdf', localDir: tmpDir, env: localEnv }),
      true
    );
    const read = await readCategoryFile({
      category: 'uploaded-docs',
      filename: 'doc-123.pdf',
      localDir: tmpDir,
      env: localEnv,
    });
    assert.equal(read.buffer.toString('utf8'), '%PDF-1.7 local');
    const del = await deleteCategoryFile({
      category: 'uploaded-docs',
      filename: 'doc-123.pdf',
      localDir: tmpDir,
      env: localEnv,
    });
    assert.equal(del.deleted, true);
    assert.equal(
      await categoryFileExists({ category: 'uploaded-docs', filename: 'doc-123.pdf', localDir: tmpDir, env: localEnv }),
      false
    );

    // Local resume traversal blocked
    const outside = await readResumePdf({
      storageRef: '/etc/passwd',
      storageRoot: tmpDir,
      env: localEnv,
    });
    assert.equal(outside, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('categoryFileExists matches local fallback ONLY outside production in R2 mode', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-exists-fallback-'));
  try {
    const filePath = path.join(tmpDir, 'legacy.docx');
    fs.writeFileSync(filePath, 'legacy-local-file');
    const notFoundFetch = async () => new Response(null, { status: 404 });

    // Non-production R2 mode falls back to local disk for pre-migration file
    assert.equal(
      await categoryFileExists({
        category: 'uploaded-docs',
        filename: 'legacy.docx',
        localDir: tmpDir,
        env: { ...MOCK_R2_ENV, NODE_ENV: 'development' },
        fetchImpl: notFoundFetch,
      }),
      true
    );

    // Production R2 mode NEVER falls back to local disk
    assert.equal(
      await categoryFileExists({
        category: 'uploaded-docs',
        filename: 'legacy.docx',
        localDir: tmpDir,
        env: { ...MOCK_R2_ENV, NODE_ENV: 'production' },
        fetchImpl: notFoundFetch,
      }),
      false
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Resume upload max size is consistently 5 MB across manual and Google Form sync', () => {
  assert.equal(MAX_RESUME_SIZE_BYTES, 5 * 1024 * 1024);
  assert.equal(MAX_SYNC_PDF_BYTES, 5 * 1024 * 1024);
});

test('getUserStorageUsage computes R2 fileBytes with bounded HEAD concurrency and accurate storageLocation', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const fakeSizes = new Map();
  for (let i = 0; i < 8; i += 1) {
    fakeSizes.set(`/gnanesh-ai-private-test/generated-images/img-${i}.png`, 1024);
  }
  const fetchImpl = async (url) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 10));
    inFlight -= 1;
    const size = fakeSizes.get(new URL(url).pathname);
    if (!size) return new Response(null, { status: 404 });
    return new Response(null, { status: 200, headers: { 'content-length': String(size) } });
  };
  const mockDb = {
    isPostgres: true,
    async query(sql) {
      if (sql.includes('FROM generated_images')) {
        return Array.from({ length: 8 }, (_, i) => ({ filename: `img-${i}.png` }));
      }
      return [];
    },
  };

  const usage = await getUserStorageUsage('u1', {
    dbClient: mockDb,
    env: MOCK_R2_ENV,
    fetchImpl,
  });
  assert.equal(usage.storageProvider, 'r2');
  assert.equal(usage.storageLocation, 'Cloud PostgreSQL + Cloudflare R2');
  assert.equal(usage.fileBytes, 8 * 1024);
  assert.equal(usage.breakdown.generatedImages.fileBytes, 8 * 1024);
  assert.ok(maxInFlight <= 5, `Expected bounded HEAD concurrency <= 5, got ${maxInFlight}`);
});
