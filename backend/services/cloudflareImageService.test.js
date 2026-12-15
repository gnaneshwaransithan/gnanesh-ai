import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOUDFLARE_IMAGE_MODEL,
  MAX_REFERENCE_IMAGE_BYTES,
  generateCloudflareImage,
  isCloudflareImageConfigured,
  resolveCloudflareCredentials,
  validateCloudflareImageInput,
} from './cloudflareImageService.js';

test('validateCloudflareImageInput rejects empty or oversized prompts', () => {
  assert.throws(
    () => validateCloudflareImageInput({ prompt: '   ' }),
    (err) => err.status === 400 && err.code === 'INVALID_PROMPT'
  );
  assert.throws(
    () => validateCloudflareImageInput({ prompt: 'x'.repeat(2049) }),
    (err) => err.status === 400 && err.code === 'PROMPT_TOO_LONG'
  );
});

test('validateCloudflareImageInput validates reference image MIME type and size', () => {
  assert.throws(
    () =>
      validateCloudflareImageInput({
        prompt: 'Edit image',
        referenceImage: {
          mimetype: 'image/gif',
          buffer: Buffer.from('GIF89a'),
          size: 6,
        },
      }),
    (err) => err.status === 400 && err.code === 'UNSUPPORTED_IMAGE_MIME'
  );

  assert.throws(
    () =>
      validateCloudflareImageInput({
        prompt: 'Edit image',
        referenceImage: {
          mimetype: 'image/png',
          buffer: Buffer.alloc(16),
          size: MAX_REFERENCE_IMAGE_BYTES + 1,
        },
      }),
    (err) => err.status === 400 && err.code === 'REFERENCE_IMAGE_TOO_LARGE'
  );

  const valid = validateCloudflareImageInput({
    prompt: 'Add neon glow',
    referenceImage: {
      mimetype: 'image/jpg',
      buffer: Buffer.from('jpeg-bytes'),
      size: 10,
    },
  });
  assert.equal(valid.referenceImage.mimeType, 'image/jpeg');
  assert.equal(valid.referenceImage.filename, 'reference.jpg');
});

test('generateCloudflareImage sends JSON payload to flux-1-schnell and parses base64 PNG (mocked)', async () => {
  const pngHeaderPlusBody = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('mock-png-data'),
  ]).toString('base64');

  let capturedUrl = '';
  let capturedHeaders = {};
  let capturedBody = null;

  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedHeaders = init.headers;
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      async json() {
        return {
          success: true,
          result: { image: pngHeaderPlusBody },
        };
      },
    };
  };

  const result = await generateCloudflareImage({
    prompt: 'A glowing cybernetic owl',
    accountIdOverride: 'acct-123',
    apiTokenOverride: 'tok-xyz',
    fetchImpl: mockFetch,
  });

  assert.equal(CLOUDFLARE_IMAGE_MODEL, '@cf/black-forest-labs/flux-1-schnell');
  assert.equal(
    capturedUrl,
    'https://api.cloudflare.com/client/v4/accounts/acct-123/ai/run/@cf/black-forest-labs/flux-1-schnell'
  );
  assert.equal(capturedHeaders.Authorization, 'Bearer tok-xyz');
  assert.equal(capturedHeaders['Content-Type'], 'application/json');
  assert.deepEqual(capturedBody, { prompt: 'A glowing cybernetic owl', steps: 4 });
  assert.equal(result.model, '@cf/black-forest-labs/flux-1-schnell');
  assert.equal(result.mimeType, 'image/png');
  assert.equal(result.dataUrl, `data:image/png;base64,${pngHeaderPlusBody}`);
  assert.equal(result.usedReferenceImage, false);
});

test('generateCloudflareImage returns clear 400 when reference image is provided to flux-1-schnell', async () => {
  await assert.rejects(
    () =>
      generateCloudflareImage({
        prompt: 'Make it look like cyberpunk',
        referenceImage: {
          mimetype: 'image/webp',
          buffer: Buffer.from('RIFF1234WEBP'),
          size: 12,
        },
        accountIdOverride: 'acct-123',
        apiTokenOverride: 'tok-xyz',
      }),
    (err) => err.status === 400 && err.code === 'CLOUDFLARE_REFERENCE_IMAGE_UNSUPPORTED'
  );
});

test('generateCloudflareImage surfaces 429 free-allowance error without paid fallback', async () => {
  const mockFetch = async () => ({
    ok: false,
    status: 429,
    statusText: 'Too Many Requests',
    headers: {
      get: (h) => (h.toLowerCase() === 'content-type' ? 'application/json' : '45'),
    },
    async json() {
      return {
        success: false,
        errors: [{ message: 'Free daily neurons quota exceeded' }],
      };
    },
  });

  await assert.rejects(
    () =>
      generateCloudflareImage({
        prompt: 'A mountain',
        accountIdOverride: 'acct-123',
        apiTokenOverride: 'tok-xyz',
        fetchImpl: mockFetch,
      }),
    (err) =>
      err.status === 429 &&
      err.code === 'CLOUDFLARE_QUOTA_OR_RATE_LIMIT' &&
      err.retryAfterSeconds === 45
  );
});

test('generateCloudflareImage requires server credentials and returns user-friendly error', async () => {
  await assert.rejects(
    () =>
      generateCloudflareImage({
        prompt: 'A mountain',
        accountIdOverride: '',
        apiTokenOverride: '',
      }),
    (err) =>
      err.status === 503 &&
      err.code === 'CLOUDFLARE_CREDENTIALS_MISSING' &&
      !err.message.includes('CLOUDFLARE_ACCOUNT_ID') &&
      !err.message.includes('CLOUDFLARE_API_TOKEN') &&
      err.message.includes('Image generation is currently unavailable')
  );
});

test('resolveCloudflareCredentials trims quotes/whitespace and supports CF_* aliases', () => {
  const prevAcc = process.env.CLOUDFLARE_ACCOUNT_ID;
  const prevTok = process.env.CLOUDFLARE_API_TOKEN;
  const prevCfAcc = process.env.CF_ACCOUNT_ID;
  const prevCfTok = process.env.CF_API_TOKEN;

  try {
    process.env.CLOUDFLARE_ACCOUNT_ID = '';
    process.env.CLOUDFLARE_API_TOKEN = '';
    process.env.CF_ACCOUNT_ID = ' "cf-acct-999" ';
    process.env.CF_API_TOKEN = " 'cf-tok-888' ";

    const creds = resolveCloudflareCredentials();
    assert.equal(creds.accountId, 'cf-acct-999');
    assert.equal(creds.apiToken, 'cf-tok-888');
    assert.equal(isCloudflareImageConfigured(), true);
  } finally {
    if (prevAcc === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID;
    else process.env.CLOUDFLARE_ACCOUNT_ID = prevAcc;
    if (prevTok === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = prevTok;
    if (prevCfAcc === undefined) delete process.env.CF_ACCOUNT_ID;
    else process.env.CF_ACCOUNT_ID = prevCfAcc;
    if (prevCfTok === undefined) delete process.env.CF_API_TOKEN;
    else process.env.CF_API_TOKEN = prevCfTok;
  }
});
