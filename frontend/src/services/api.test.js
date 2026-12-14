import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.import = globalThis.import || {};

function makeSseResponse(chunks) {
  const enc = new TextEncoder();
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: new ReadableStream({
      start(c) {
        for (const chunk of chunks) {
          c.enqueue(enc.encode(chunk));
        }
        c.close();
      },
    }),
  };
}

test('streamPost attaches guest data to SSE error events and preserves non-guest errors and normal streaming', async () => {
  // Stub minimal browser globals before importing api.js
  const origFetch = globalThis.fetch;
  globalThis.importMetaEnv = {};

  const { setCsrfToken, streamPost } = await import('./api.js');
  setCsrfToken('test-csrf-token');

  try {
    // 1) SSE error WITH guest data
    globalThis.fetch = async () =>
      makeSseResponse([
        'event: error\ndata: {"error":"AI service is temporarily busy.","guest":{"remainingToday":14,"dailyLimit":15}}\n\n',
      ]);

    let capturedErr = null;
    await streamPost('/chat', { message: 'hi' }, {
      onError: (e) => {
        capturedErr = e;
      },
    });
    assert.ok(capturedErr instanceof Error);
    assert.equal(capturedErr.message, 'AI service is temporarily busy.');
    assert.deepEqual(capturedErr.guest, { remainingToday: 14, dailyLimit: 15 });

    // 2) SSE error WITHOUT guest data
    globalThis.fetch = async () =>
      makeSseResponse(['event: error\ndata: {"error":"Generic error"}\n\n']);

    let plainErr = null;
    await streamPost('/chat', { message: 'hi' }, {
      onError: (e) => {
        plainErr = e;
      },
    });
    assert.ok(plainErr instanceof Error);
    assert.equal(plainErr.message, 'Generic error');
    assert.equal(plainErr.guest, undefined);

    // 3) Normal streaming
    globalThis.fetch = async () =>
      makeSseResponse([
        'event: meta\ndata: {"conversationId":"c1"}\n\n',
        'event: token\ndata: {"token":"Hello"}\n\n',
        'event: done\ndata: {"conversationId":"c1"}\n\n',
      ]);

    const tokens = [];
    let doneData = null;
    await streamPost('/chat', { message: 'hi' }, {
      onToken: (t) => tokens.push(t),
      onDone: (d) => {
        doneData = d;
      },
    });
    assert.deepEqual(tokens, ['Hello']);
    assert.equal(doneData?.conversationId, 'c1');
  } finally {
    globalThis.fetch = origFetch;
  }
});
