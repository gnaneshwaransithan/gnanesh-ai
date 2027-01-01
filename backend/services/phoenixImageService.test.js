import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { runMigration020PhoenixImageQuota } from '../database/db.js';
import {
  DEFAULT_PHOENIX_NEGATIVE_PROMPT,
  directPhoenixPrompt,
  mergeNegativePrompts,
} from './phoenixPromptDirectorService.js';
import {
  PHOENIX_DEFAULT_GUIDANCE,
  PHOENIX_DEFAULT_NUM_STEPS,
  PHOENIX_IMAGE_MODEL,
  generatePhoenixImage,
  getPhoenixUsageTelemetry,
  recordPhoenixUsageEvent,
  validatePhoenixImageInput,
} from './phoenixImageService.js';
import { CLOUDFLARE_IMAGE_MODEL } from './cloudflareImageService.js';
import {
  ALLOWED_IMAGE_STUDIO_MODELS,
  createGeneratePhoenixImageHandler,
  getPhoenixUsageHandler,
  resolveImageStudioModel,
  validateFluxImageStudioInput,
} from '../controllers/imageController.js';

const FAKE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const FAKE_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
]);
const FAKE_WEBP = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);

function makeSqliteExecutor() {
  const raw = new Database(':memory:');
  raw.exec('CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL);');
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
      return { changes: Number(info.changes || 0), lastInsertRowid: info.lastInsertRowid };
    },
  };
}

function makeRes() {
  return {
    statusCode: 200,
    payload: null,
    writableEnded: false,
    on() {},
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(p) {
      this.payload = p;
      this.writableEnded = true;
      return this;
    },
  };
}

test('Migration 020 creates telemetry table and indexes idempotently', async () => {
  const exec = makeSqliteExecutor();
  try {
    const r1 = await runMigration020PhoenixImageQuota(exec);
    assert.equal(r1.applied, true);
    const r2 = await runMigration020PhoenixImageQuota(exec);
    assert.equal(r2.alreadyApplied, true);

    const tables = exec.raw
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='phoenix_image_quota_reservations'")
      .all();
    assert.equal(tables.length, 1);

    const indexes = exec.raw
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='phoenix_image_quota_reservations'")
      .all()
      .map((i) => i.name);
    assert.ok(indexes.includes('idx_phoenix_quota_day_status'));
    assert.ok(indexes.includes('idx_phoenix_quota_user_day_status'));
  } finally {
    exec.raw.close();
  }
});

test('Migration 020 recovers cleanly from partial prior state without losing rows', async () => {
  const exec = makeSqliteExecutor();
  try {
    exec.raw.exec(`
      CREATE TABLE phoenix_image_quota_reservations (
        id TEXT PRIMARY KEY,
        utc_day TEXT NOT NULL,
        user_id TEXT NOT NULL,
        model TEXT NOT NULL,
        status TEXT NOT NULL,
        error_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        refunded_at TEXT
      );
      INSERT INTO phoenix_image_quota_reservations
        (id, utc_day, user_id, model, status, created_at, updated_at)
      VALUES ('existing-row-1', '2027-01-01', 'u-keep', '${PHOENIX_IMAGE_MODEL}', 'completed', '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z');
    `);

    const res = await runMigration020PhoenixImageQuota(exec);
    assert.equal(res.applied, true);

    const row = await exec.queryOne('SELECT id, user_id, status FROM phoenix_image_quota_reservations WHERE id = ?', [
      'existing-row-1',
    ]);
    assert.equal(row.user_id, 'u-keep');
    assert.equal(row.status, 'completed');

    const indexes = exec.raw
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='phoenix_image_quota_reservations'")
      .all()
      .map((i) => i.name);
    assert.ok(indexes.includes('idx_phoenix_quota_day_status'));
    assert.ok(indexes.includes('idx_phoenix_quota_user_day_status'));

    const mig = await exec.queryOne("SELECT version FROM schema_migrations WHERE version = '020_phoenix_image_quota'");
    assert.ok(mig);
  } finally {
    exec.raw.close();
  }
});

test('validatePhoenixImageInput validates official Phoenix schema and rejects arbitrary models/refs', () => {
  const ok = validatePhoenixImageInput({
    prompt: 'A quiet lake at sunrise',
    negativePrompt: 'blurry',
    seed: '42',
    guidance: 6.5,
    numSteps: 20,
    aspectRatio: '16:9',
    requestedModel: PHOENIX_IMAGE_MODEL,
  });
  assert.equal(ok.prompt, 'A quiet lake at sunrise');
  assert.equal(ok.negativePrompt, 'blurry');
  assert.equal(ok.seed, 42);
  assert.equal(ok.guidance, 6.5);
  assert.equal(ok.numSteps, 20);
  assert.equal(ok.width, 1280);
  assert.equal(ok.height, 720);

  const defaults = validatePhoenixImageInput({ prompt: 'Mountain' });
  assert.equal(defaults.guidance, PHOENIX_DEFAULT_GUIDANCE);
  assert.equal(defaults.numSteps, PHOENIX_DEFAULT_NUM_STEPS);
  assert.equal(defaults.seed, null);

  assert.throws(() => validatePhoenixImageInput({ prompt: '   ' }), { code: 'INVALID_PROMPT' });
  assert.throws(() => validatePhoenixImageInput({ prompt: 'x'.repeat(2050) }), { code: 'PROMPT_TOO_LONG' });
  assert.throws(() => validatePhoenixImageInput({ prompt: 'ok', negativePrompt: 123 }), { code: 'INVALID_NEGATIVE_PROMPT' });
  assert.throws(() => validatePhoenixImageInput({ prompt: 'ok', seed: '-5' }), { code: 'INVALID_SEED' });
  assert.throws(() => validatePhoenixImageInput({ prompt: 'ok', seed: '3.14' }), { code: 'INVALID_SEED' });
  assert.throws(() => validatePhoenixImageInput({ prompt: 'ok', guidance: 1.5 }), { code: 'INVALID_GUIDANCE' });
  assert.throws(() => validatePhoenixImageInput({ prompt: 'ok', guidance: 11 }), { code: 'INVALID_GUIDANCE' });
  assert.throws(() => validatePhoenixImageInput({ prompt: 'ok', numSteps: 0 }), { code: 'INVALID_NUM_STEPS' });
  assert.throws(() => validatePhoenixImageInput({ prompt: 'ok', numSteps: 51 }), { code: 'INVALID_NUM_STEPS' });
  assert.throws(() => validatePhoenixImageInput({ prompt: 'ok', numSteps: 12.5 }), { code: 'INVALID_NUM_STEPS' });
  assert.throws(() => validatePhoenixImageInput({ prompt: 'ok', width: 100 }), { code: 'INVALID_DIMENSIONS' });
  assert.throws(() => validatePhoenixImageInput({ prompt: 'ok', requestedModel: '@cf/other/model' }), { code: 'UNSUPPORTED_IMAGE_MODEL' });
  assert.throws(() => validatePhoenixImageInput({ prompt: 'ok', referenceImage: { buffer: FAKE_PNG } }), { code: 'PHOENIX_REFERENCE_IMAGE_UNSUPPORTED' });
});

test('validatePhoenixImageInput rejects unsupported aspectRatio and mismatched dimensions', () => {
  assert.throws(
    () => validatePhoenixImageInput({ prompt: 'Test', aspectRatio: '21:9' }),
    { code: 'INVALID_ASPECT_RATIO', status: 400 }
  );
  assert.throws(
    () => validatePhoenixImageInput({ prompt: 'Test', aspectRatio: '16:9', width: 768, height: 1024 }),
    { code: 'ASPECT_RATIO_DIMENSION_MISMATCH', status: 400 }
  );
  assert.throws(
    () => validatePhoenixImageInput({ prompt: 'Test', aspectRatio: '1:1', width: 1024, height: 2049 }),
    { code: 'INVALID_DIMENSIONS', status: 400 }
  );
  const b1 = validatePhoenixImageInput({ prompt: 'Boundary square', aspectRatio: '1:1', width: 256, height: 256 });
  assert.equal(b1.width, 256);
  const b2 = validatePhoenixImageInput({ prompt: 'Boundary landscape', aspectRatio: '16:9', width: 2048, height: 1152 });
  assert.equal(b2.height, 1152);
  const b3 = validatePhoenixImageInput({ prompt: 'Boundary 4:5', aspectRatio: '4:5' });
  assert.equal(b3.width, 832);
  assert.equal(b3.height, 1024);
});

test('directPhoenixPrompt preserves English/Tamil/Tanglish prompts and enforces Murugan-Valli-Deivanai constraints', () => {
  const muruganPrompt =
    'Lord Murugan standing in the center with Goddess Valli on the left and Goddess Deivanai on the right inside a South Indian temple with Vel and peacock, golden crowns and silk garments';
  const res = directPhoenixPrompt({ prompt: muruganPrompt, negativePrompt: 'extra person' });
  assert.equal(res.originalPrompt, muruganPrompt);
  assert.equal(res.directorModel, 'local-phoenix-deterministic-v1');
  assert.ok(res.enhancedPrompt.includes(muruganPrompt));
  assert.ok(res.safeguardsApplied.includes('murugan_valli_deivanai_trinity'));
  assert.match(res.enhancedPrompt, /three principal figures/i);
  assert.match(res.enhancedPrompt, /Valli and Deivanai/i);
  assert.ok(!res.enhancedPrompt.includes('extra person'));
  assert.ok(res.negativePrompt.includes('extra person'));
  assert.ok(res.negativePrompt.includes('duplicate faces'));

  const tamil = 'கோவில் பின்னணியில் முருகன் வள்ளி தெய்வானை';
  const tamRes = directPhoenixPrompt({ prompt: tamil });
  assert.equal(tamRes.languageHint, 'tamil');
  assert.ok(tamRes.enhancedPrompt.includes(tamil));
  assert.ok(tamRes.safeguardsApplied.includes('murugan_valli_deivanai_trinity'));

  const merged = mergeNegativePrompts('blurry details, watermark, extra horn', DEFAULT_PHOENIX_NEGATIVE_PROMPT);
  const parts = merged.split(',').map((s) => s.trim().toLowerCase());
  assert.equal(parts.filter((p) => p === 'watermark').length, 1);
});

test('directPhoenixPrompt avoids temple false-positive, merges whole negative tokens, and reports length-limit skips', () => {
  const eng = directPhoenixPrompt({ prompt: 'A serene Japanese temple in Kyoto at autumn sunrise' });
  assert.equal(eng.languageHint, 'english');

  const tanglish = directPhoenixPrompt({ prompt: 'Oru azhagiya kovil deepam vilakku at dusk' });
  assert.equal(tanglish.languageHint, 'tanglish');

  const longTokens = Array.from({ length: 120 }, (_, i) => `artifacttoken${i}`).join(', ');
  const merged = mergeNegativePrompts(longTokens);
  assert.ok(merged.length <= 1024);
  for (const tok of merged.split(',').map((s) => s.trim())) {
    assert.match(tok, /^artifacttoken\d+$/);
  }

  const base = 'Lord Murugan with Goddess Valli and Goddess Deivanai standing peacefully';
  const tight = directPhoenixPrompt({ prompt: base, maxPromptChars: base.length + 10 });
  assert.equal(tight.enhancedPrompt, base);
  assert.equal(tight.safeguardsSkippedReason, 'prompt_length_limit');
  assert.ok(tight.safeguardsApplied.includes('murugan_valli_deivanai_trinity'));
});

test('generatePhoenixImage sends exact Phoenix payload to @cf/leonardo/phoenix-1.0 and handles JSON + binary responses', async () => {
  let capturedUrl = '';
  let capturedBody = null;
  const mockJsonRes = await generatePhoenixImage({
    prompt: 'A brass temple lamp at dusk',
    negativePrompt: 'watermark, blurry',
    seed: 77,
    guidance: 6,
    numSteps: 20,
    width: 768,
    height: 1024,
    aspectRatio: '3:4',
    accountIdOverride: 'fake-account-id',
    apiTokenOverride: 'fake-token',
    fetchImpl: async (url, init) => {
      capturedUrl = url;
      capturedBody = JSON.parse(init.body);
      return new Response(JSON.stringify({ success: true, result: { image: FAKE_PNG.toString('base64') } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  assert.ok(capturedUrl.endsWith(`/ai/run/${PHOENIX_IMAGE_MODEL}`));
  assert.deepEqual(capturedBody, {
    prompt: 'A brass temple lamp at dusk',
    negative_prompt: 'watermark, blurry',
    seed: 77,
    guidance: 6,
    num_steps: 20,
    width: 768,
    height: 1024,
  });
  assert.equal(mockJsonRes.model, PHOENIX_IMAGE_MODEL);
  assert.equal(mockJsonRes.mimeType, 'image/png');
  assert.ok(mockJsonRes.dataUrl.startsWith('data:image/png;base64,'));
  assert.equal(typeof mockJsonRes.durationMs, 'number');

  const mockBinRes = await generatePhoenixImage({
    prompt: 'Ocean sunset',
    accountIdOverride: 'fake-account-id',
    apiTokenOverride: 'fake-token',
    fetchImpl: async () =>
      new Response(FAKE_PNG, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
  });
  assert.equal(mockBinRes.mimeType, 'image/png');
  assert.ok(mockBinRes.dataUrl.startsWith('data:image/png;base64,'));
});

test('generatePhoenixImage handles missing creds, quota 429, capacity 503, timeout, and abort without fake refund messages', async () => {
  await assert.rejects(
    () =>
      generatePhoenixImage({
        prompt: 'Test',
        accountIdOverride: '',
        apiTokenOverride: '',
      }),
    { code: 'CLOUDFLARE_CREDENTIALS_MISSING', status: 503 }
  );

  await assert.rejects(
    () =>
      generatePhoenixImage({
        prompt: 'Test',
        accountIdOverride: 'acc',
        apiTokenOverride: 'tok',
        fetchImpl: async () =>
          new Response(JSON.stringify({ errors: [{ message: 'Daily neurons quota exceeded' }] }), {
            status: 429,
            headers: { 'content-type': 'application/json' },
          }),
      }),
    { code: 'CLOUDFLARE_QUOTA_OR_RATE_LIMIT', status: 429 }
  );

  await assert.rejects(
    () =>
      generatePhoenixImage({
        prompt: 'Test',
        accountIdOverride: 'acc',
        apiTokenOverride: 'tok',
        fetchImpl: async () =>
          new Response(JSON.stringify({ errors: [{ message: 'Model temporarily at capacity' }] }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          }),
      }),
    (err) => {
      assert.equal(err.code, 'CLOUDFLARE_CAPACITY_ERROR');
      assert.equal(err.status, 503);
      assert.ok(!/reservation was refunded/i.test(err.message));
      return true;
    }
  );

  await assert.rejects(
    () =>
      generatePhoenixImage({
        prompt: 'Slow',
        accountIdOverride: 'acc',
        apiTokenOverride: 'tok',
        timeoutMs: 25,
        fetchImpl: async (_url, { signal }) =>
          new Promise((_, reject) => {
            signal.addEventListener('abort', () => {
              const e = new Error('aborted');
              e.name = 'AbortError';
              reject(e);
            });
          }),
      }),
    (err) => {
      assert.equal(err.code, 'PHOENIX_IMAGE_TIMEOUT');
      assert.equal(err.status, 504);
      assert.ok(!/reservation was refunded/i.test(err.message));
      return true;
    }
  );

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () =>
      generatePhoenixImage({
        prompt: 'Cancelled',
        accountIdOverride: 'acc',
        apiTokenOverride: 'tok',
        signal: ac.signal,
      }),
    { code: 'REQUEST_ABORTED', status: 499 }
  );
});

test('generatePhoenixImage enforces timeout and caller abort during response body reading', async () => {
  await assert.rejects(
    () =>
      generatePhoenixImage({
        prompt: 'Stalled binary body',
        accountIdOverride: 'acc',
        apiTokenOverride: 'tok',
        timeoutMs: 25,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'image/png' }),
          arrayBuffer: () => new Promise(() => {}),
        }),
      }),
    { code: 'PHOENIX_IMAGE_TIMEOUT', status: 504 }
  );

  await assert.rejects(
    () =>
      generatePhoenixImage({
        prompt: 'Stalled JSON body',
        accountIdOverride: 'acc',
        apiTokenOverride: 'tok',
        timeoutMs: 25,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: () => new Promise(() => {}),
        }),
      }),
    { code: 'PHOENIX_IMAGE_TIMEOUT', status: 504 }
  );

  await assert.rejects(
    () =>
      generatePhoenixImage({
        prompt: 'Stalled error body',
        accountIdOverride: 'acc',
        apiTokenOverride: 'tok',
        timeoutMs: 25,
        fetchImpl: async () => ({
          ok: false,
          status: 502,
          statusText: 'Bad Gateway',
          headers: new Headers({ 'content-type': 'text/plain' }),
          text: () => new Promise(() => {}),
        }),
      }),
    { code: 'PHOENIX_IMAGE_TIMEOUT', status: 504 }
  );

  const ac = new AbortController();
  await assert.rejects(
    () =>
      generatePhoenixImage({
        prompt: 'Abort during body',
        accountIdOverride: 'acc',
        apiTokenOverride: 'tok',
        timeoutMs: 5000,
        signal: ac.signal,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'image/png' }),
          arrayBuffer: () => {
            setTimeout(() => ac.abort(), 15);
            return new Promise(() => {});
          },
        }),
      }),
    { code: 'REQUEST_ABORTED', status: 499 }
  );
});

test('generatePhoenixImage strictly validates MIME allowlist, magic bytes, base64, JSON structure, and content type', async () => {
  const callWithResponse = (responseFactory) =>
    generatePhoenixImage({
      prompt: 'Validation test',
      accountIdOverride: 'acc',
      apiTokenOverride: 'tok',
      fetchImpl: async () => responseFactory(),
    });

  await assert.rejects(
    () =>
      callWithResponse(
        () => new Response('<svg></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } })
      ),
    { code: 'UNSUPPORTED_IMAGE_MIME', status: 502 }
  );

  await assert.rejects(
    () => callWithResponse(() => new Response(Buffer.alloc(0), { status: 200, headers: { 'content-type': 'image/png' } })),
    { code: 'NO_IMAGE_RETURNED', status: 502 }
  );

  await assert.rejects(
    () =>
      callWithResponse(
        () => new Response(Buffer.from([0x89, 0x50]), { status: 200, headers: { 'content-type': 'image/png' } })
      ),
    { code: 'CORRUPTED_IMAGE_DATA', status: 502 }
  );

  await assert.rejects(
    () =>
      callWithResponse(
        () =>
          new Response(Buffer.from('not-actually-a-png-file'), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          })
      ),
    { code: 'CORRUPTED_IMAGE_DATA', status: 502 }
  );

  await assert.rejects(
    () => callWithResponse(() => new Response(FAKE_PNG, { status: 200, headers: { 'content-type': 'image/jpeg' } })),
    { code: 'CORRUPTED_IMAGE_DATA', status: 502 }
  );

  await assert.rejects(
    () =>
      callWithResponse(
        () => new Response('{broken', { status: 200, headers: { 'content-type': 'application/json' } })
      ),
    { code: 'MALFORMED_PROVIDER_JSON', status: 502 }
  );

  await assert.rejects(
    () =>
      callWithResponse(() => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })),
    { code: 'MALFORMED_PROVIDER_JSON', status: 502 }
  );

  await assert.rejects(
    () =>
      callWithResponse(
        () =>
          new Response(JSON.stringify({ success: true, result: {} }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
      ),
    { code: 'NO_IMAGE_RETURNED', status: 502 }
  );

  await assert.rejects(
    () =>
      callWithResponse(
        () =>
          new Response(JSON.stringify({ success: true, result: { image: 'not-valid-base64!!!' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
      ),
    { code: 'INVALID_IMAGE_BASE64', status: 502 }
  );

  await assert.rejects(
    () =>
      callWithResponse(
        () => new Response('<html>error</html>', { status: 200, headers: { 'content-type': 'text/html' } })
      ),
    { code: 'UNEXPECTED_CONTENT_TYPE', status: 502 }
  );

  const jpgRes = await callWithResponse(
    () => new Response(FAKE_JPEG, { status: 200, headers: { 'content-type': 'image/jpg' } })
  );
  assert.equal(jpgRes.mimeType, 'image/jpeg');
  assert.ok(jpgRes.dataUrl.startsWith('data:image/jpeg;base64,'));

  const webpRes = await callWithResponse(
    () =>
      new Response(JSON.stringify({ success: true, result: { image: FAKE_WEBP.toString('base64') } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
  );
  assert.equal(webpRes.mimeType, 'image/webp');
  assert.ok(webpRes.dataUrl.startsWith('data:image/webp;base64,'));
});

test('Non-blocking model-aware usage telemetry keeps Phoenix and FLUX counts separate without enforcing limits', async () => {
  const exec = makeSqliteExecutor();
  try {
    await runMigration020PhoenixImageQuota(exec);
    const day = new Date('2027-01-01T10:00:00.000Z');

    // Record 5 Phoenix completions and 3 FLUX completions + 1 FLUX failure
    for (let i = 0; i < 5; i++) {
      const r = await recordPhoenixUsageEvent({
        userId: 'u1',
        model: PHOENIX_IMAGE_MODEL,
        status: 'completed',
        dbClient: exec,
        now: day,
      });
      assert.equal(r.recorded, true);
      assert.equal(r.model, PHOENIX_IMAGE_MODEL);
    }
    for (let i = 0; i < 3; i++) {
      const r = await recordPhoenixUsageEvent({
        userId: 'u1',
        model: CLOUDFLARE_IMAGE_MODEL,
        status: 'completed',
        dbClient: exec,
        now: day,
      });
      assert.equal(r.recorded, true);
      assert.equal(r.model, CLOUDFLARE_IMAGE_MODEL);
    }
    await recordPhoenixUsageEvent({
      userId: 'u2',
      model: PHOENIX_IMAGE_MODEL,
      status: 'completed',
      dbClient: exec,
      now: day,
    });
    await recordPhoenixUsageEvent({
      userId: 'u2',
      model: CLOUDFLARE_IMAGE_MODEL,
      status: 'failed',
      errorCode: 'CLOUDFLARE_CAPACITY_ERROR',
      dbClient: exec,
      now: day,
    });

    // No 'reserved' or 'indeterminate' rows left behind
    const openRows = await exec.query(
      "SELECT id FROM phoenix_image_quota_reservations WHERE status IN ('reserved', 'indeterminate')"
    );
    assert.equal(openRows.length, 0);

    // Phoenix summary must NOT count FLUX generations and reports completed + failed per model
    const phxUsage = await getPhoenixUsageTelemetry('u1', {
      model: PHOENIX_IMAGE_MODEL,
      dbClient: exec,
      now: day,
    });
    assert.deepEqual(phxUsage, {
      model: PHOENIX_IMAGE_MODEL,
      utcDay: '2027-01-01',
      userGeneratedToday: 5,
      globalGeneratedToday: 6,
      userFailedToday: 0,
      globalFailedToday: 0,
      byModel: {
        [PHOENIX_IMAGE_MODEL]: {
          userGeneratedToday: 5,
          globalGeneratedToday: 6,
          userFailedToday: 0,
          globalFailedToday: 0,
        },
        [CLOUDFLARE_IMAGE_MODEL]: {
          userGeneratedToday: 3,
          globalGeneratedToday: 3,
          userFailedToday: 0,
          globalFailedToday: 1,
        },
      },
      enforced: false,
    });
    assert.equal(phxUsage.userLimit, undefined);
    assert.equal(phxUsage.globalLimit, undefined);
    assert.equal(phxUsage.available, undefined);

    // FLUX summary must NOT count Phoenix generations and reports FLUX failed count
    const fluxUsage = await getPhoenixUsageTelemetry('u1', {
      model: CLOUDFLARE_IMAGE_MODEL,
      dbClient: exec,
      now: day,
    });
    assert.equal(fluxUsage.model, CLOUDFLARE_IMAGE_MODEL);
    assert.equal(fluxUsage.userGeneratedToday, 3);
    assert.equal(fluxUsage.globalGeneratedToday, 3);
    assert.equal(fluxUsage.userFailedToday, 0);
    assert.equal(fluxUsage.globalFailedToday, 1);
    assert.equal(fluxUsage.enforced, false);

    // Telemetry DB failure is swallowed safely
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      const badDb = {
        async execute() {
          throw Object.assign(new Error('DB offline'), { code: 'ECONNREFUSED' });
        },
      };
      const skipped = await recordPhoenixUsageEvent({
        userId: 'u1',
        model: CLOUDFLARE_IMAGE_MODEL,
        status: 'completed',
        dbClient: badDb,
        now: day,
      });
      assert.equal(skipped.recorded, false);
    } finally {
      console.warn = origWarn;
    }
  } finally {
    exec.raw.close();
  }
});

test('Manual model selector: strict dispatch Phoenix <-> FLUX, no fallback, unknown model rejection, and telemetry isolation', async () => {
  assert.deepEqual(ALLOWED_IMAGE_STUDIO_MODELS, [PHOENIX_IMAGE_MODEL, CLOUDFLARE_IMAGE_MODEL]);
  assert.equal(resolveImageStudioModel(undefined), PHOENIX_IMAGE_MODEL);
  assert.equal(resolveImageStudioModel(''), PHOENIX_IMAGE_MODEL);
  assert.equal(resolveImageStudioModel(PHOENIX_IMAGE_MODEL), PHOENIX_IMAGE_MODEL);
  assert.equal(resolveImageStudioModel(CLOUDFLARE_IMAGE_MODEL), CLOUDFLARE_IMAGE_MODEL);
  assert.throws(() => resolveImageStudioModel('@cf/other/model'), {
    status: 400,
    code: 'UNSUPPORTED_IMAGE_MODEL',
  });
  assert.throws(() => resolveImageStudioModel(12345), {
    status: 400,
    code: 'UNSUPPORTED_IMAGE_MODEL',
  });

  // FLUX validation rejects unsupported Phoenix params, invalid steps, and reference images
  assert.throws(
    () => validateFluxImageStudioInput({ prompt: 'Cat', negativePrompt: 'blurry' }),
    { status: 400, code: 'UNSUPPORTED_FLUX_PARAMETER' }
  );
  assert.throws(
    () => validateFluxImageStudioInput({ prompt: 'Cat', seed: 42 }),
    { status: 400, code: 'UNSUPPORTED_FLUX_PARAMETER' }
  );
  assert.throws(
    () => validateFluxImageStudioInput({ prompt: 'Cat', guidance: 5 }),
    { status: 400, code: 'UNSUPPORTED_FLUX_PARAMETER' }
  );
  assert.throws(
    () => validateFluxImageStudioInput({ prompt: 'Cat', steps: 0 }),
    { status: 400, code: 'INVALID_NUM_STEPS' }
  );
  assert.throws(
    () => validateFluxImageStudioInput({ prompt: 'Cat', steps: 9 }),
    { status: 400, code: 'INVALID_NUM_STEPS' }
  );
  assert.throws(
    () => validateFluxImageStudioInput({ prompt: 'Cat', steps: 3.5 }),
    { status: 400, code: 'INVALID_NUM_STEPS' }
  );
  assert.throws(
    () =>
      validateFluxImageStudioInput({
        prompt: 'Cat',
        referenceImage: { mimetype: 'image/png', buffer: FAKE_PNG, size: FAKE_PNG.length },
      }),
    { status: 400, code: 'CLOUDFLARE_REFERENCE_IMAGE_UNSUPPORTED' }
  );
  assert.deepEqual(validateFluxImageStudioInput({ prompt: '  Clean cat  ', steps: 6 }), {
    prompt: 'Clean cat',
    steps: 6,
  });

  const calls = [];
  const telemetryEvents = [];
  const handler = createGeneratePhoenixImageHandler({
    generateFn: async (args) => {
      calls.push({ service: 'phoenix', args });
      return {
        dataUrl: `data:image/png;base64,${FAKE_PNG.toString('base64')}`,
        mimeType: 'image/png',
        text: 'phoenix',
        model: PHOENIX_IMAGE_MODEL,
        width: args.width,
        height: args.height,
        aspectRatio: args.aspectRatio,
        numSteps: args.numSteps,
        guidance: args.guidance,
        seed: args.seed,
        durationMs: 42,
      };
    },
    generateFluxFn: async (args) => {
      calls.push({ service: 'flux', args });
      return {
        dataUrl: `data:image/jpeg;base64,${FAKE_JPEG.toString('base64')}`,
        mimeType: 'image/jpeg',
        text: 'flux',
        model: CLOUDFLARE_IMAGE_MODEL,
        prompt: args.prompt,
        usedReferenceImage: false,
        durationMs: 31,
      };
    },
    recordUsageFn: async (evt) => {
      telemetryEvents.push(evt);
      throw new Error('Telemetry sink down');
    },
  });

  // 1) Phoenix generation
  const res1 = makeRes();
  await handler(
    { user: { id: 'switch-user' }, body: { prompt: 'Sunset', model: PHOENIX_IMAGE_MODEL, numSteps: 20, guidance: 6 } },
    res1,
    () => {}
  );
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.payload.image.model, PHOENIX_IMAGE_MODEL);
  assert.equal(res1.payload.image.settings.numSteps, 20);
  assert.equal(res1.payload.image.settings.guidance, 6);

  // 2) Switch to FLUX — must dispatch ONLY to FLUX with ONLY { prompt, steps, signal }
  const res2 = makeRes();
  await handler(
    { user: { id: 'switch-user' }, body: { prompt: 'Sunset', model: CLOUDFLARE_IMAGE_MODEL, steps: 5 } },
    res2,
    () => {}
  );
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.payload.image.model, CLOUDFLARE_IMAGE_MODEL);
  assert.equal(res2.payload.image.negativePrompt, null);
  assert.deepEqual(res2.payload.image.settings, { steps: 5 });
  assert.equal(calls[1].service, 'flux');
  assert.deepEqual(Object.keys(calls[1].args).sort(), ['prompt', 'signal', 'steps']);

  // 3) Switch back to Phoenix
  const res3 = makeRes();
  await handler(
    { user: { id: 'switch-user' }, body: { prompt: 'Mountain', model: PHOENIX_IMAGE_MODEL } },
    res3,
    () => {}
  );
  assert.equal(res3.statusCode, 200);
  assert.equal(res3.payload.image.model, PHOENIX_IMAGE_MODEL);

  // 4) Unknown model rejected 400 with zero provider calls and zero fake telemetry
  const resUnknown = makeRes();
  await handler(
    { user: { id: 'switch-user' }, body: { prompt: 'Evil', model: '@cf/evil/model' } },
    resUnknown,
    () => {}
  );
  assert.equal(resUnknown.statusCode, 400);
  assert.equal(resUnknown.payload.code, 'UNSUPPORTED_IMAGE_MODEL');
  assert.equal(calls.length, 3);
  assert.equal(telemetryEvents.length, 3);
  assert.deepEqual(
    telemetryEvents.map((e) => e.model),
    [PHOENIX_IMAGE_MODEL, CLOUDFLARE_IMAGE_MODEL, PHOENIX_IMAGE_MODEL]
  );

  // 5) FLUX AbortError mapped to 499 REQUEST_ABORTED and never falls back to Phoenix
  let phoenixCalledOnFluxError = false;
  const fluxErrHandler = createGeneratePhoenixImageHandler({
    generateFn: async () => {
      phoenixCalledOnFluxError = true;
      throw new Error('Must never fall back to Phoenix');
    },
    generateFluxFn: async () => {
      const e = new Error('aborted');
      e.name = 'AbortError';
      throw e;
    },
    recordUsageFn: async () => {},
  });
  const resAbort = makeRes();
  await fluxErrHandler(
    { user: { id: 'u1' }, body: { prompt: 'Cancel me', model: CLOUDFLARE_IMAGE_MODEL } },
    resAbort,
    () => {}
  );
  assert.equal(resAbort.statusCode, 499);
  assert.equal(resAbort.payload.code, 'REQUEST_ABORTED');
  assert.equal(phoenixCalledOnFluxError, false);

  // 6) FLUX 429 error surfaced cleanly without fallback to Phoenix
  const flux429Handler = createGeneratePhoenixImageHandler({
    generateFn: async () => {
      phoenixCalledOnFluxError = true;
      throw new Error('Must never fall back to Phoenix');
    },
    generateFluxFn: async () => {
      const e = new Error('Cloudflare Workers AI free allowance reached.');
      e.status = 429;
      e.code = 'CLOUDFLARE_QUOTA_OR_RATE_LIMIT';
      throw e;
    },
    recordUsageFn: async () => {},
  });
  const res429 = makeRes();
  await flux429Handler(
    { user: { id: 'u1' }, body: { prompt: 'Rate limited', model: CLOUDFLARE_IMAGE_MODEL } },
    res429,
    () => {}
  );
  assert.equal(res429.statusCode, 429);
  assert.equal(res429.payload.code, 'CLOUDFLARE_QUOTA_OR_RATE_LIMIT');
  assert.equal(phoenixCalledOnFluxError, false);
});

test('generatePhoenixImageHandler allows repeated generations, never blocks on telemetry errors, and returns no quota field', async () => {
  const telemetryEvents = [];
  const handler = createGeneratePhoenixImageHandler({
    generateFn: async () => ({
      dataUrl: `data:image/png;base64,${FAKE_PNG.toString('base64')}`,
      mimeType: 'image/png',
      text: 'ok',
      model: PHOENIX_IMAGE_MODEL,
      width: 1024,
      height: 1024,
      aspectRatio: '1:1',
      numSteps: 20,
      guidance: 5,
      seed: null,
      durationMs: 50,
    }),
    recordUsageFn: async (evt) => {
      telemetryEvents.push(evt);
      throw new Error('Telemetry sink temporarily down');
    },
  });

  // 5 consecutive generations for the same user all succeed!
  for (let i = 0; i < 5; i++) {
    const res = makeRes();
    await handler({ user: { id: 'repeat-user' }, body: { prompt: `Prompt ${i}` } }, res, () => {});
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.image.model, PHOENIX_IMAGE_MODEL);
    assert.equal(res.payload.quota, undefined);
  }
  assert.equal(telemetryEvents.length, 5);
  assert.ok(telemetryEvents.every((e) => e.status === 'completed'));

  // Provider 429 is surfaced accurately without fabricated quota payload
  const failedEvents = [];
  const failHandler = createGeneratePhoenixImageHandler({
    generateFn: async () => {
      const e = new Error('Cloudflare rate limit reached.');
      e.status = 429;
      e.code = 'CLOUDFLARE_QUOTA_OR_RATE_LIMIT';
      throw e;
    },
    recordUsageFn: async (evt) => {
      failedEvents.push(evt);
    },
  });
  const resFail = makeRes();
  await failHandler({ user: { id: 'repeat-user' }, body: { prompt: 'Test prompt' } }, resFail, () => {});
  assert.equal(resFail.statusCode, 429);
  assert.equal(resFail.payload.code, 'CLOUDFLARE_QUOTA_OR_RATE_LIMIT');
  assert.equal(resFail.payload.quota, undefined);
  assert.equal(failedEvents.length, 1);
  assert.equal(failedEvents[0].status, 'failed');
  assert.equal(failedEvents[0].errorCode, 'CLOUDFLARE_QUOTA_OR_RATE_LIMIT');
});

test('routes/api.js keeps auth, RBAC, rate limit, and concurrency safeguards on /images/generate and replaces /images/quota with /images/usage', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const routesPath = path.resolve(testDir, '../routes/api.js');
  const src = fs.readFileSync(routesPath, 'utf8');
  assert.match(src, /router\.get\('\/images\/usage',\s*requireAuth,\s*getPhoenixUsageHandler\)/);
  assert.ok(!src.includes("'/images/quota'"));
  assert.match(
    src,
    /router\.post\(\s*'\/images\/generate',\s*requireAuth,\s*requireNotViewer,\s*uploadRateLimiter,\s*aiRateLimiter,\s*limitConcurrentAi\(2\),\s*imageUpload\.single\('referenceImage'\),\s*generatePhoenixImageHandler\s*\)/
  );
  assert.equal(typeof getPhoenixUsageHandler, 'function');
});
