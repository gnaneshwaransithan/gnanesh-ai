import test from 'node:test';
import assert from 'node:assert/strict';
import { completeGeminiChat, streamGeminiChat } from './geminiService.js';

function makeSseStream(events) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const ev of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
      }
      controller.close();
    },
  });
}

test('completeGeminiChat retries once on 503 and succeeds on 2nd response', async () => {
  const origFetch = globalThis.fetch;
  const origKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  let calls = 0;

  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        body: { cancel: async () => {} },
        json: async () => ({ error: { message: 'High demand' } }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: 'Recovered ok' }] } }],
      }),
    };
  };

  try {
    const out = await completeGeminiChat({
      model: 'gemini-3.5-flash',
      messages: [{ role: 'user', content: 'hi' }],
      retryDelayMs: 5,
    });
    assert.equal(calls, 2);
    assert.equal(out, 'Recovered ok');
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
  }
});

test('streamGeminiChat retries once on 503 and streams tokens on 2nd response', async () => {
  const origFetch = globalThis.fetch;
  const origKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  let calls = 0;

  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        body: { cancel: async () => {} },
        json: async () => ({ error: { message: 'High demand' } }),
      };
    }
    return {
      ok: true,
      status: 200,
      body: makeSseStream([{ candidates: [{ content: { parts: [{ text: 'Hello!' }] } }] }]),
    };
  };

  try {
    const tokens = [];
    const out = await streamGeminiChat({
      model: 'gemini-3.5-flash',
      messages: [{ role: 'user', content: 'hi' }],
      retryDelayMs: 5,
      onToken: (t) => tokens.push(t),
    });
    assert.equal(calls, 2);
    assert.equal(out, 'Hello!');
    assert.deepEqual(tokens, ['Hello!']);
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
  }
});

test('two consecutive 503 responses return friendly 503 error without retrying a 3rd time', async () => {
  const origFetch = globalThis.fetch;
  const origKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  let calls = 0;

  globalThis.fetch = async () => {
    calls += 1;
    return {
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      body: { cancel: async () => {} },
      json: async () => ({ error: { message: 'Raw upstream spike' } }),
    };
  };

  try {
    await assert.rejects(
      () =>
        completeGeminiChat({
          model: 'gemini-3.5-flash',
          messages: [{ role: 'user', content: 'hi' }],
          retryDelayMs: 5,
        }),
      (err) => {
        assert.equal(err.status, 503);
        assert.equal(err.upstreamStatus, 503);
        assert.equal(err.message, 'AI service is temporarily busy. Please try again in a moment.');
        return true;
      }
    );
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
  }
});

test('no retry for 400, 401, or 429 responses', async () => {
  const origFetch = globalThis.fetch;
  const origKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';

  try {
    for (const status of [400, 401, 429]) {
      let calls = 0;
      globalThis.fetch = async () => {
        calls += 1;
        return {
          ok: false,
          status,
          statusText: 'Err',
          headers: new Headers(),
          json: async () => ({ error: { message: `Status ${status}` } }),
        };
      };

      await assert.rejects(() =>
        completeGeminiChat({
          model: 'gemini-3.5-flash',
          messages: [{ role: 'user', content: 'hi' }],
          retryDelayMs: 5,
        })
      );
      assert.equal(calls, 1, `Expected 1 call for HTTP ${status}`);
    }
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
  }
});

test('no retry after streaming begins', async () => {
  const origFetch = globalThis.fetch;
  const origKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  let calls = 0;

  globalThis.fetch = async () => {
    calls += 1;
    const encoder = new TextEncoder();
    let chunkIndex = 0;
    return {
      ok: true,
      status: 200,
      body: new ReadableStream({
        pull(controller) {
          chunkIndex += 1;
          if (chunkIndex === 1) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'First' }] } }] })}\n\n`
              )
            );
          } else {
            controller.error(new Error('Mid-stream drop'));
          }
        },
      }),
    };
  };

  try {
    const tokens = [];
    await assert.rejects(
      () =>
        streamGeminiChat({
          model: 'gemini-3.5-flash',
          messages: [{ role: 'user', content: 'hi' }],
          retryDelayMs: 5,
          onToken: (t) => tokens.push(t),
        }),
      /Mid-stream drop/
    );
    assert.equal(calls, 1);
    assert.deepEqual(tokens, ['First']);
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
  }
});

test('abort during 503 retry delay cancels immediately without a 2nd fetch', async () => {
  const origFetch = globalThis.fetch;
  const origKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  let calls = 0;
  const ac = new AbortController();

  globalThis.fetch = async () => {
    calls += 1;
    setTimeout(() => ac.abort(), 10);
    return {
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      body: { cancel: async () => {} },
      json: async () => ({ error: { message: 'High demand' } }),
    };
  };

  try {
    await assert.rejects(
      () =>
        streamGeminiChat({
          model: 'gemini-3.5-flash',
          messages: [{ role: 'user', content: 'hi' }],
          signal: ac.signal,
          retryDelayMs: 500,
        }),
      (err) => err?.name === 'AbortError' || ac.signal.aborted
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
  }
});
