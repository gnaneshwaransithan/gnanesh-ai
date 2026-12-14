import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GEMINI_IMAGE_MODEL,
  MAX_REFERENCE_IMAGE_BYTES,
  generateGeminiImage,
  validateImageGenerationInput,
} from './geminiImageService.js';

test('validateImageGenerationInput rejects empty or oversized prompts', () => {
  assert.throws(
    () => validateImageGenerationInput({ prompt: '   ' }),
    (err) => err.status === 400 && err.code === 'INVALID_PROMPT'
  );
  assert.throws(
    () => validateImageGenerationInput({ prompt: 'a'.repeat(2001) }),
    (err) => err.status === 400 && err.code === 'PROMPT_TOO_LONG'
  );
});

test('validateImageGenerationInput validates reference image MIME type and size', () => {
  assert.throws(
    () =>
      validateImageGenerationInput({
        prompt: 'Make it neon',
        referenceImage: {
          mimetype: 'image/svg+xml',
          buffer: Buffer.from('<svg></svg>'),
          size: 11,
        },
      }),
    (err) => err.status === 400 && err.code === 'UNSUPPORTED_IMAGE_MIME'
  );

  assert.throws(
    () =>
      validateImageGenerationInput({
        prompt: 'Make it neon',
        referenceImage: {
          mimetype: 'image/png',
          buffer: Buffer.alloc(10),
          size: MAX_REFERENCE_IMAGE_BYTES + 1,
        },
      }),
    (err) => err.status === 400 && err.code === 'REFERENCE_IMAGE_TOO_LARGE'
  );

  const valid = validateImageGenerationInput({
    prompt: 'Add a sunset sky',
    referenceImage: {
      mimetype: 'image/jpg',
      buffer: Buffer.from('fake-jpeg-bytes'),
      size: 15,
    },
  });
  assert.equal(valid.referenceImage.mimeType, 'image/jpeg');
  assert.equal(valid.referenceImage.base64, Buffer.from('fake-jpeg-bytes').toString('base64'));
});

test('generateGeminiImage calls gemini-3.1-flash-image and returns PNG/JPEG dataUrl (mocked)', async () => {
  const sampleBase64 = Buffer.from('mock-png-image-bytes').toString('base64');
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
      async json() {
        return {
          candidates: [
            {
              content: {
                parts: [
                  { text: 'Here is your generated image.' },
                  { inlineData: { mimeType: 'image/png', data: sampleBase64 } },
                ],
              },
            },
          ],
        };
      },
    };
  };

  const result = await generateGeminiImage({
    prompt: 'A futuristic blue AI robot',
    apiKeyOverride: 'test-key-not-real',
    fetchImpl: mockFetch,
  });

  assert.equal(
    capturedUrl,
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_IMAGE_MODEL}:generateContent`
  );
  assert.equal(capturedHeaders['x-goog-api-key'], 'test-key-not-real');
  assert.deepEqual(capturedBody.generationConfig.responseModalities, ['IMAGE', 'TEXT']);
  assert.equal(result.model, 'gemini-3.1-flash-image');
  assert.equal(result.mimeType, 'image/png');
  assert.equal(result.dataUrl, `data:image/png;base64,${sampleBase64}`);
  assert.equal(result.text, 'Here is your generated image.');
  assert.equal(result.usedReferenceImage, false);
});

test('generateGeminiImage includes inlineData for reference image editing (mocked)', async () => {
  const sampleOut = Buffer.from('edited-jpeg-bytes').toString('base64');
  let capturedParts = [];

  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    capturedParts = body.contents[0].parts;
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: 'image/jpeg', data: sampleOut } }],
              },
            },
          ],
        };
      },
    };
  };

  const result = await generateGeminiImage({
    prompt: 'Turn background into space',
    referenceImage: {
      mimetype: 'image/webp',
      buffer: Buffer.from('source-webp'),
      size: 11,
    },
    apiKeyOverride: 'test-key-not-real',
    fetchImpl: mockFetch,
  });

  assert.equal(capturedParts.length, 2);
  assert.equal(capturedParts[0].inlineData.mimeType, 'image/webp');
  assert.equal(capturedParts[1].text, 'Turn background into space');
  assert.equal(result.mimeType, 'image/jpeg');
  assert.equal(result.usedReferenceImage, true);
});

test('generateGeminiImage surfaces 429 billing/quota error clearly without fallback', async () => {
  const mockFetch = async () => ({
    ok: false,
    status: 429,
    statusText: 'Too Many Requests',
    headers: { get: () => '30' },
    async json() {
      return {
        error: {
          message: 'Quota exceeded for quota metric generate_content_free_tier_requests, limit: 0',
        },
      };
    },
  });

  await assert.rejects(
    () =>
      generateGeminiImage({
        prompt: 'A mountain landscape',
        apiKeyOverride: 'test-key-not-real',
        fetchImpl: mockFetch,
      }),
    (err) =>
      err.status === 429 &&
      err.requiresBilling === true &&
      err.code === 'GEMINI_IMAGE_QUOTA_OR_BILLING' &&
      /paid billing/i.test(err.message)
  );
});

test('generateGeminiImage surfaces unsupported model (404) cleanly', async () => {
  const mockFetch = async () => ({
    ok: false,
    status: 404,
    statusText: 'Not Found',
    headers: { get: () => null },
    async json() {
      return { error: { message: 'models/gemini-3.1-flash-image is not found' } };
    },
  });

  await assert.rejects(
    () =>
      generateGeminiImage({
        prompt: 'A cat',
        apiKeyOverride: 'test-key-not-real',
        fetchImpl: mockFetch,
      }),
    (err) => err.status === 400 && err.code === 'GEMINI_IMAGE_MODEL_UNSUPPORTED'
  );
});
