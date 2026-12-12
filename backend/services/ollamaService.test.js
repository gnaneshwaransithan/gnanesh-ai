import test from 'node:test';
import assert from 'node:assert/strict';
import { checkOllamaHealth, clearOllamaHealthCache } from './ollamaService.js';

test('checkOllamaHealth reports connected=true when Ollama responds with models and caches within TTL', async () => {
  clearOllamaHealthCache();
  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    return {
      ok: true,
      async json() {
        return {
          models: [
            { name: 'qwen2.5-coder:3b', size: 1234, modified_at: '2026-01-01', details: {} },
          ],
        };
      },
    };
  };

  const r1 = await checkOllamaHealth('http://127.0.0.1:11434', 'qwen2.5-coder:3b', {
    fetchFn: mockFetch,
  });
  const r2 = await checkOllamaHealth('http://127.0.0.1:11434', 'qwen2.5-coder:3b', {
    fetchFn: mockFetch,
  });
  assert.equal(r1.connected, true);
  assert.equal(r1.defaultModelAvailable, true);
  assert.equal(r2.connected, true);
  assert.equal(calls, 1);

  const r3 = await checkOllamaHealth('http://127.0.0.1:11434', 'qwen2.5-coder:3b', {
    fetchFn: mockFetch,
    bypassCache: true,
  });
  assert.equal(r3.connected, true);
  assert.equal(calls, 2);
});

test('checkOllamaHealth reports connected=false accurately when Ollama is unavailable', async () => {
  clearOllamaHealthCache();
  const mockFetch = async () => {
    throw new Error('ECONNREFUSED');
  };

  const res = await checkOllamaHealth('http://127.0.0.1:11434', 'qwen2.5-coder:3b', {
    fetchFn: mockFetch,
  });
  assert.equal(res.connected, false);
  assert.deepEqual(res.models, []);
  assert.match(res.error, /Cannot reach Ollama/i);
});

test('checkOllamaHealth aborts on timeout, caches failure briefly, and deduplicates concurrent calls', async () => {
  clearOllamaHealthCache();
  let calls = 0;
  const hangingFetch = (_url, { signal }) => {
    calls += 1;
    return new Promise((_, reject) => {
      signal.addEventListener(
        'abort',
        () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
        { once: true }
      );
    });
  };

  const t0 = performance.now();
  const [c1, c2] = await Promise.all([
    checkOllamaHealth('http://127.0.0.1:11434', 'qwen2.5-coder:3b', {
      fetchFn: hangingFetch,
      timeoutMs: 60,
    }),
    checkOllamaHealth('http://127.0.0.1:11434', 'qwen2.5-coder:3b', {
      fetchFn: hangingFetch,
      timeoutMs: 60,
    }),
  ]);
  const firstElapsed = performance.now() - t0;

  assert.equal(calls, 1);
  assert.equal(c1.connected, false);
  assert.equal(c2.connected, false);
  assert.match(c1.error, /timed out/i);
  assert.ok(firstElapsed >= 50);

  // Subsequent check within TTL returns cached failure immediately without waiting for timeout
  const t1 = performance.now();
  const c3 = await checkOllamaHealth('http://127.0.0.1:11434', 'qwen2.5-coder:3b', {
    fetchFn: hangingFetch,
    timeoutMs: 60,
  });
  const cachedElapsed = performance.now() - t1;
  assert.equal(calls, 1);
  assert.equal(c3.connected, false);
  assert.ok(cachedElapsed < 20);
});
