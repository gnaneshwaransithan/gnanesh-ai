import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../services/api.js';

test('api.generateImage preserves Cloudflare 429 error details without app quota payload', async () => {
  const origFetch = globalThis.fetch;

  globalThis.fetch = async (url) => {
    if (String(url).includes('/auth/csrf')) {
      return new Response(JSON.stringify({ csrfToken: 'test-csrf' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({
        error: 'Cloudflare Workers AI quota or rate limit reached.',
        code: 'CLOUDFLARE_QUOTA_OR_RATE_LIMIT',
      }),
      {
        status: 429,
        headers: { 'content-type': 'application/json' },
      }
    );
  };

  try {
    let caught = null;
    try {
      await api.generateImage({
        prompt: 'A brass lamp',
        negativePrompt: 'blurry',
        seed: '12',
        guidance: 5,
        numSteps: 20,
        width: 1024,
        height: 1024,
        aspectRatio: '1:1',
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught);
    assert.equal(caught.status, 429);
    assert.equal(caught.code, 'CLOUDFLARE_QUOTA_OR_RATE_LIMIT');
    assert.equal(caught.data?.quota, undefined);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('api exposes non-blocking getImageUsage and removes obsolete getImageQuota', async () => {
  assert.equal(typeof api.getImageUsage, 'function');
  assert.equal(api.getImageQuota, undefined);

  const origFetch = globalThis.fetch;
  let seenUrl = '';
  globalThis.fetch = async (url) => {
    seenUrl = String(url);
    return new Response(
      JSON.stringify({
        usage: {
          model: '@cf/leonardo/phoenix-1.0',
          utcDay: '2027-01-01',
          userGeneratedToday: 4,
          globalGeneratedToday: 9,
          enforced: false,
        },
      }),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }
    );
  };
  try {
    const res = await api.getImageUsage();
    assert.ok(seenUrl.endsWith('/images/usage'));
    assert.equal(res.usage.enforced, false);
    assert.equal(res.usage.userGeneratedToday, 4);

    const ac = new AbortController();
    await api.getImageUsage(ac.signal, '@cf/black-forest-labs/flux-1-schnell');
    assert.ok(
      seenUrl.endsWith('/images/usage?model=%40cf%2Fblack-forest-labs%2Fflux-1-schnell')
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('api.generateImage rejects unsupported referenceFile for both Phoenix and FLUX without hitting fetch', async () => {
  const origFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    throw new Error('should not call fetch');
  };
  try {
    await assert.rejects(
      () =>
        api.generateImage({
          prompt: 'Edit this',
          model: '@cf/leonardo/phoenix-1.0',
          referenceFile: { name: 'ref.png', type: 'image/png', size: 100 },
        }),
      { status: 400, code: 'PHOENIX_REFERENCE_IMAGE_UNSUPPORTED' }
    );
    await assert.rejects(
      () =>
        api.generateImage({
          prompt: 'Edit this',
          model: '@cf/black-forest-labs/flux-1-schnell',
          referenceFile: { name: 'ref.png', type: 'image/png', size: 100 },
        }),
      { status: 400, code: 'CLOUDFLARE_REFERENCE_IMAGE_UNSUPPORTED' }
    );
    assert.equal(called, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('api.generateImage sends only FLUX-supported parameters when FLUX is selected and preserves Phoenix params on switch back', async () => {
  const origFetch = globalThis.fetch;
  const sentBodies = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/auth/csrf')) {
      return new Response(JSON.stringify({ csrfToken: 'test-csrf' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const body = JSON.parse(init.body);
    sentBodies.push(body);
    return new Response(
      JSON.stringify({
        image: {
          model: body.model,
          dataUrl: 'data:image/png;base64,AAAA',
          mimeType: 'image/png',
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };

  try {
    // Phoenix main generation
    const r1 = await api.generateImage({
      prompt: 'Temple lamp',
      negativePrompt: 'blurry',
      seed: '99',
      guidance: 6.5,
      numSteps: 20,
      width: 1280,
      height: 720,
      aspectRatio: '16:9',
      stylePreset: 'Cinematic',
      model: '@cf/leonardo/phoenix-1.0',
    });
    assert.equal(r1.image.model, '@cf/leonardo/phoenix-1.0');
    assert.equal(sentBodies[0].negativePrompt, 'blurry');
    assert.equal(sentBodies[0].seed, 99);
    assert.equal(sentBodies[0].guidance, 6.5);
    assert.equal(sentBodies[0].numSteps, 20);
    assert.equal(sentBodies[0].aspectRatio, '16:9');

    // Switch to FLUX: must omit negativePrompt, seed, guidance, width, height, aspectRatio
    const r2 = await api.generateImage({
      prompt: 'Temple lamp',
      negativePrompt: 'blurry',
      seed: '99',
      guidance: 6.5,
      steps: 6,
      stylePreset: 'Cinematic',
      model: '@cf/black-forest-labs/flux-1-schnell',
    });
    assert.equal(r2.image.model, '@cf/black-forest-labs/flux-1-schnell');
    assert.deepEqual(sentBodies[1], {
      prompt: 'Temple lamp',
      steps: 6,
      stylePreset: 'Cinematic',
      model: '@cf/black-forest-labs/flux-1-schnell',
    });

    // Variation loop on FLUX: every variation sends exact FLUX model & supported keys only
    for (const angle of ['a', 'b', 'c', 'd']) {
      await api.generateImage({
        prompt: `Temple lamp, ${angle}`,
        steps: 4,
        model: '@cf/black-forest-labs/flux-1-schnell',
      });
    }
    for (let i = 2; i < 6; i++) {
      assert.equal(sentBodies[i].model, '@cf/black-forest-labs/flux-1-schnell');
      assert.deepEqual(Object.keys(sentBodies[i]).sort(), ['model', 'prompt', 'steps', 'stylePreset']);
    }

    // Switch back to Phoenix
    const r3 = await api.generateImage({
      prompt: 'Ocean dawn',
      negativePrompt: 'text',
      guidance: 5,
      numSteps: 18,
      model: '@cf/leonardo/phoenix-1.0',
    });
    assert.equal(r3.image.model, '@cf/leonardo/phoenix-1.0');
    assert.equal(sentBodies[6].negativePrompt, 'text');
    assert.equal(sentBodies[6].numSteps, 18);
  } finally {
    globalThis.fetch = origFetch;
  }
});
