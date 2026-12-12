import test from 'node:test';
import assert from 'node:assert/strict';
import { directImagePrompt } from './imagePromptDirectorService.js';
import { generateCloudflareImage } from './cloudflareImageService.js';

test('directImagePrompt rejects empty prompt', async () => {
  await assert.rejects(
    () => directImagePrompt({ prompt: '   ' }),
    (err) => err.status === 400 && err.code === 'INVALID_PROMPT'
  );
});

test('directImagePrompt uses Gemini art director instructions and preserves Lord Shiva attributes', async () => {
  let capturedSystemPrompt = '';
  let capturedUserPrompt = '';

  const mockComplete = async ({ messages }) => {
    capturedSystemPrompt = messages.find((m) => m.role === 'system')?.content || '';
    capturedUserPrompt = messages.find((m) => m.role === 'user')?.content || '';
    return '"Prompt: Serene portrait of Lord Shiva meditating on Mount Kailash, crescent moon in matted jata hair, third eye, sacred vibhuti ash, serpent Vasuki around neck, holding trishul, golden Himalayan dawn lighting, ultra-detailed photorealistic art."';
  };

  const result = await directImagePrompt({
    prompt: 'Create Lord Shiva image',
    completeFn: mockComplete,
    model: 'gemini-3.5-flash',
  });

  assert.match(capturedSystemPrompt, /Lord Shiva/i);
  assert.match(capturedSystemPrompt, /Lord Murugan/i);
  assert.match(capturedUserPrompt, /Create Lord Shiva image/);
  assert.equal(result.originalPrompt, 'Create Lord Shiva image');
  assert.equal(result.enhanced, true);
  assert.equal(result.directorModel, 'gemini-3.5-flash');
  assert.ok(!result.enhancedPrompt.startsWith('"'));
  assert.ok(!result.enhancedPrompt.startsWith('Prompt:'));
  assert.match(result.enhancedPrompt, /Lord Shiva/i);
  assert.match(result.enhancedPrompt, /trishul/i);
});

test('directImagePrompt preserves Lord Murugan subject without confusing with Shiva', async () => {
  const mockComplete = async () =>
    'Radiant youthful Lord Murugan holding the golden Vel spear beside his emerald peacock vahana, wearing crimson and gold silk attire, ornate crown, temple courtyard warm rim lighting.';

  const result = await directImagePrompt({
    prompt: 'Create Lord Murugan image',
    completeFn: mockComplete,
  });

  assert.equal(result.enhanced, true);
  assert.match(result.enhancedPrompt, /Lord Murugan/i);
  assert.match(result.enhancedPrompt, /Vel/i);
  assert.match(result.enhancedPrompt, /peacock/i);
});

test('directImagePrompt falls back safely to original prompt when Gemini fails or returns empty', async () => {
  const failingComplete = async () => {
    const err = new Error('Free-tier AI request limit reached (429)');
    err.status = 429;
    throw err;
  };

  const res1 = await directImagePrompt({
    prompt: 'A glowing blue lotus flower at night',
    completeFn: failingComplete,
  });
  assert.equal(res1.originalPrompt, 'A glowing blue lotus flower at night');
  assert.equal(res1.enhancedPrompt, 'A glowing blue lotus flower at night');
  assert.equal(res1.enhanced, false);
  assert.match(res1.fallbackReason, /429/);

  const res2 = await directImagePrompt({
    prompt: 'A futuristic cyberpunk skyline',
    completeFn: async () => '   ',
  });
  assert.equal(res2.enhancedPrompt, 'A futuristic cyberpunk skyline');
  assert.equal(res2.enhanced, false);
});

test('complete directed image generation flow sends enhanced prompt to Cloudflare FLUX.1 Schnell (mocked)', async () => {
  const pngHeaderPlusBody = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('directed-image-bytes'),
  ]).toString('base64');

  const directed = await directImagePrompt({
    prompt: 'Create Lord Shiva image',
    historyRows: [{ role: 'user', content: 'Make it cinematic' }],
    completeFn: async () =>
      'Cinematic portrait of Lord Shiva on snowy Mount Kailash with glowing third eye, crescent moon, vibhuti marks, and trishul under dramatic golden rim lighting.',
  });

  let sentCloudflareBody = null;
  const imgResult = await generateCloudflareImage({
    prompt: directed.enhancedPrompt,
    accountIdOverride: 'acct-test',
    apiTokenOverride: 'tok-test',
    fetchImpl: async (_url, init) => {
      sentCloudflareBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        async json() {
          return { success: true, result: { image: pngHeaderPlusBody } };
        },
      };
    },
  });

  assert.equal(sentCloudflareBody.prompt, directed.enhancedPrompt);
  assert.equal(sentCloudflareBody.steps, 4);
  assert.equal(imgResult.model, '@cf/black-forest-labs/flux-1-schnell');
  assert.equal(imgResult.mimeType, 'image/png');
});

test('directImagePrompt times out cleanly without stalling image generation', async () => {
  const slowComplete = ({ signal }) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });

  const result = await directImagePrompt({
    prompt: 'Create Lord Shiva image',
    completeFn: slowComplete,
    timeoutMs: 25,
  });

  assert.equal(result.enhanced, false);
  assert.equal(result.enhancedPrompt, 'Create Lord Shiva image');
  assert.match(result.fallbackReason, /timed out/i);
  assert.ok(result.durationMs < 500);
});
