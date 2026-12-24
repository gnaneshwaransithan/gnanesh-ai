import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCombinedSignal,
  clearWorkspaceGeminiCooldown,
  extractGeneratedFiles,
  getWorkspaceGeminiCooldown,
  getWorkspaceGeminiCooldownSize,
  isWebsiteBuildPrompt,
  runWorkspaceAiWithFallback,
} from './workspaceController.js';
import { buildAuditAiSignal } from './toolsController.js';
import { isValidRequestedModel, resolveModelForProvider } from '../services/aiService.js';

const BASE_SETTINGS = {
  ollamaUrl: 'http://127.0.0.1:11434',
  defaultModel: 'qwen2.5-coder:3b',
  temperature: 0.2,
};

const SAMPLE_MESSAGES = [{ role: 'user', content: 'Explain this function.' }];

test('Gemini success uses Gemini directly with no fallback and accurate attribution', async () => {
  clearWorkspaceGeminiCooldown();
  let fallbackCalled = false;
  const metaEvents = [];

  const result = await runWorkspaceAiWithFallback({
    settings: BASE_SETTINGS,
    requestedModel: 'qwen2.5-coder:3b',
    messages: SAMPLE_MESSAGES,
    stream: false,
    getProviderFn: () => 'gemini',
    onMeta: (m) => metaEvents.push(m),
    completePrimaryFn: async () => 'Gemini explanation output.',
    resolveFallbackModelFn: async () => {
      fallbackCalled = true;
      return 'qwen2.5-coder:3b';
    },
    completeFallbackFn: async () => {
      fallbackCalled = true;
      return 'Should not run';
    },
  });

  assert.equal(fallbackCalled, false);
  assert.equal(result.provider, 'gemini');
  assert.equal(result.fallbackUsed, false);
  assert.equal(result.text, 'Gemini explanation output.');
  assert.equal(metaEvents.length, 1);
  assert.equal(metaEvents[0].provider, 'gemini');
});

test('Gemini HTTP 429 automatically falls back to Qwen and records cooldown', async () => {
  clearWorkspaceGeminiCooldown();
  const baseNow = 1_700_000_000_000;
  let geminiCalls = 0;
  let qwenCalls = 0;
  const metaEvents = [];

  const quotaErr = new Error('Free-tier AI request limit reached (gemini-3.5-flash). Please wait 1805 seconds and try again.');
  quotaErr.status = 429;
  quotaErr.retryAfterSeconds = 1805;

  const first = await runWorkspaceAiWithFallback({
    settings: BASE_SETTINGS,
    requestedModel: 'gemini-3.5-flash',
    messages: SAMPLE_MESSAGES,
    stream: false,
    nowMs: baseNow,
    onMeta: (m) => metaEvents.push(m),
    getProviderFn: () => 'gemini',
    completePrimaryFn: async () => {
      geminiCalls += 1;
      throw quotaErr;
    },
    resolveFallbackModelFn: async () => 'qwen2.5-coder:3b',
    completeFallbackFn: async ({ model }) => {
      qwenCalls += 1;
      assert.equal(model, 'qwen2.5-coder:3b');
      return '```js\nfunction fixed() {}\n```';
    },
  });

  assert.equal(geminiCalls, 1);
  assert.equal(qwenCalls, 1);
  assert.equal(first.provider, 'ollama');
  assert.equal(first.model, 'qwen2.5-coder:3b');
  assert.equal(first.fallbackUsed, true);
  assert.match(first.fallbackReason, /limit reached/i);
  assert.equal(metaEvents.length, 2);
  assert.equal(metaEvents[0].provider, 'gemini');
  assert.equal(metaEvents[1].provider, 'ollama');
  assert.equal(metaEvents[1].fallbackUsed, true);

  // Active cooldown skips Gemini retry and routes directly to Qwen
  const cd = getWorkspaceGeminiCooldown('gemini-3.5-flash', baseNow + 10_000);
  assert.ok(cd && cd.remainingSeconds > 1000);

  const second = await runWorkspaceAiWithFallback({
    settings: BASE_SETTINGS,
    requestedModel: 'gemini-3.5-flash',
    messages: SAMPLE_MESSAGES,
    stream: false,
    nowMs: baseNow + 10_000,
    getProviderFn: () => 'gemini',
    completePrimaryFn: async () => {
      geminiCalls += 1;
      return 'Should be skipped during cooldown';
    },
    resolveFallbackModelFn: async () => 'qwen2.5-coder:3b',
    completeFallbackFn: async () => {
      qwenCalls += 1;
      return 'Cooldown fallback response';
    },
  });

  assert.equal(geminiCalls, 1, 'Gemini must not be retried while cooldown is active');
  assert.equal(qwenCalls, 2);
  assert.equal(second.provider, 'ollama');
  assert.equal(second.model, 'qwen2.5-coder:3b');
  assert.equal(second.fallbackUsed, true);

  // After cooldown expires (capped at 3600s max), Gemini is tried again
  const afterExpiry = await runWorkspaceAiWithFallback({
    settings: BASE_SETTINGS,
    requestedModel: 'gemini-3.5-flash',
    messages: SAMPLE_MESSAGES,
    stream: false,
    nowMs: baseNow + 1900 * 1000,
    getProviderFn: () => 'gemini',
    completePrimaryFn: async () => {
      geminiCalls += 1;
      return 'Gemini recovered!';
    },
    resolveFallbackModelFn: async () => 'qwen2.5-coder:3b',
    completeFallbackFn: async () => 'Should not run',
  });
  assert.equal(geminiCalls, 2);
  assert.equal(afterExpiry.provider, 'gemini');
  assert.equal(afterExpiry.fallbackUsed, false);
});

test('Gemini RESOURCE_EXHAUSTED / quota message triggers Qwen streaming fallback cleanly when 0 tokens emitted', async () => {
  clearWorkspaceGeminiCooldown();
  const tokens = [];
  const metaEvents = [];

  const result = await runWorkspaceAiWithFallback({
    settings: BASE_SETTINGS,
    requestedModel: 'gemini-3.5-flash',
    messages: SAMPLE_MESSAGES,
    stream: true,
    onMeta: (m) => metaEvents.push(m),
    onToken: (t) => tokens.push(t),
    getProviderFn: () => 'gemini',
    streamPrimaryFn: async () => {
      throw new Error('RESOURCE_EXHAUSTED: Quota exceeded for metric');
    },
    resolveFallbackModelFn: async () => 'qwen2.5-coder:3b',
    streamFallbackFn: async ({ onToken }) => {
      onToken('Qwen ');
      onToken('response');
      return 'Qwen response';
    },
  });

  assert.equal(result.provider, 'ollama');
  assert.equal(result.model, 'qwen2.5-coder:3b');
  assert.equal(result.fallbackUsed, true);
  assert.deepEqual(tokens, ['Qwen ', 'response']);
  assert.equal(metaEvents[1].provider, 'ollama');
});

test('Streaming NEVER switches to Qwen if Gemini already emitted tokens (prevents mixed output)', async () => {
  clearWorkspaceGeminiCooldown();
  let fallbackCalled = false;
  const tokens = [];

  await assert.rejects(
    () =>
      runWorkspaceAiWithFallback({
        settings: BASE_SETTINGS,
        requestedModel: 'gemini-3.5-flash',
        messages: SAMPLE_MESSAGES,
        stream: true,
        onToken: (t) => tokens.push(t),
        getProviderFn: () => 'gemini',
        streamPrimaryFn: async ({ onToken }) => {
          onToken('Partial Gemini ');
          const err = new Error('RESOURCE_EXHAUSTED mid-stream');
          err.status = 429;
          throw err;
        },
        resolveFallbackModelFn: async () => {
          fallbackCalled = true;
          return 'qwen2.5-coder:3b';
        },
        streamFallbackFn: async () => {
          fallbackCalled = true;
          return 'Should never mix';
        },
      }),
    /RESOURCE_EXHAUSTED/i
  );

  assert.equal(fallbackCalled, false);
  assert.deepEqual(tokens, ['Partial Gemini ']);
});

test('Gemini HTTP 500 preserves existing policy (no Qwen fallback)', async () => {
  clearWorkspaceGeminiCooldown();
  let fallbackCalled = false;

  const err500 = new Error('Gemini error (500): Internal error');
  err500.status = 502;
  err500.upstreamStatus = 500;

  await assert.rejects(
    () =>
      runWorkspaceAiWithFallback({
        settings: BASE_SETTINGS,
        requestedModel: 'gemini-3.5-flash',
        messages: SAMPLE_MESSAGES,
        stream: false,
        getProviderFn: () => 'gemini',
        completePrimaryFn: async () => {
          throw err500;
        },
        resolveFallbackModelFn: async () => {
          fallbackCalled = true;
          return 'qwen2.5-coder:3b';
        },
      }),
    /500/
  );
  assert.equal(fallbackCalled, false);
  assert.equal(getWorkspaceGeminiCooldown('gemini-3.5-flash'), null);
});

test('Gemini quota + Qwen unavailable returns clear combined error', async () => {
  clearWorkspaceGeminiCooldown();
  const quotaErr = new Error('Free-tier AI request limit reached.');
  quotaErr.status = 429;

  await assert.rejects(
    () =>
      runWorkspaceAiWithFallback({
        settings: BASE_SETTINGS,
        requestedModel: 'gemini-3.5-flash',
        messages: SAMPLE_MESSAGES,
        stream: false,
        getProviderFn: () => 'gemini',
        completePrimaryFn: async () => {
          throw quotaErr;
        },
        resolveFallbackModelFn: async () => null,
      }),
    (err) => {
      assert.equal(err.status, 503);
      assert.match(err.message, /Gemini quota error/i);
      assert.match(err.message, /Qwen\/Ollama fallback unavailable/i);
      return true;
    }
  );
});

test('Qwen timeout and empty response from either provider fail gracefully', async () => {
  clearWorkspaceGeminiCooldown();
  const quotaErr = new Error('HTTP 429 quota exceeded');
  quotaErr.status = 429;

  // 1. Qwen timeout returns clear 504 combined error
  await assert.rejects(
    () =>
      runWorkspaceAiWithFallback({
        settings: BASE_SETTINGS,
        requestedModel: 'gemini-3.5-flash',
        messages: SAMPLE_MESSAGES,
        stream: false,
        ollamaTimeoutMs: 25,
        getProviderFn: () => 'gemini',
        completePrimaryFn: async () => {
          throw quotaErr;
        },
        resolveFallbackModelFn: async () => 'qwen2.5-coder:3b',
        completeFallbackFn: ({ signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              const e = new Error('aborted');
              e.name = 'TimeoutError';
              reject(e);
            });
          }),
      }),
    (err) => err.status === 504 && /timed out/i.test(err.message) && /Gemini quota error/i.test(err.message)
  );

  // 2. Empty Gemini response throws (never silent success)
  clearWorkspaceGeminiCooldown();
  await assert.rejects(
    () =>
      runWorkspaceAiWithFallback({
        settings: BASE_SETTINGS,
        requestedModel: 'gemini-3.5-flash',
        messages: SAMPLE_MESSAGES,
        stream: false,
        getProviderFn: () => 'gemini',
        completePrimaryFn: async () => '   ',
      }),
    /empty response/i
  );

  // 3. Empty Qwen fallback response throws combined error
  clearWorkspaceGeminiCooldown();
  await assert.rejects(
    () =>
      runWorkspaceAiWithFallback({
        settings: BASE_SETTINGS,
        requestedModel: 'gemini-3.5-flash',
        messages: SAMPLE_MESSAGES,
        stream: false,
        getProviderFn: () => 'gemini',
        completePrimaryFn: async () => {
          throw quotaErr;
        },
        resolveFallbackModelFn: async () => 'qwen2.5-coder:3b',
        completeFallbackFn: async () => '',
      }),
    (err) => /empty response/i.test(err.message) && /Gemini quota error/i.test(err.message)
  );
});

test('All 6 Coding Workspace actions route through analyzeWorkspace fallback path consistently', async () => {
  const actions = [
    { action: 'explain', label: 'Explain Code' },
    { action: 'debug', label: 'Debug Errors' },
    { action: 'refactor', label: 'Refactor & Optimize' },
    { action: 'modify', prompt: 'Generate concise unit tests for this code.', label: 'Generate Unit Tests' },
    { action: 'modify', prompt: 'Add clear JSDoc / inline documentation comments to this code.', label: 'Add JSDoc Docs' },
    { action: 'analyze', prompt: 'Custom instruction: check edge cases', label: 'Custom AI instruction' },
  ];

  for (const item of actions) {
    clearWorkspaceGeminiCooldown();
    const res = await runWorkspaceAiWithFallback({
      settings: BASE_SETTINGS,
      requestedModel: 'gemini-3.5-flash',
      messages: [{ role: 'user', content: `Action: ${item.action} ${item.prompt || ''}` }],
      stream: false,
      getProviderFn: () => 'gemini',
      completePrimaryFn: async () => {
        const e = new Error('Free-tier AI request limit reached (429)');
        e.status = 429;
        throw e;
      },
      resolveFallbackModelFn: async () => 'qwen2.5-coder:3b',
      completeFallbackFn: async () => `Handled ${item.label} with Qwen`,
    });
    assert.equal(res.provider, 'ollama');
    assert.equal(res.model, 'qwen2.5-coder:3b');
    assert.equal(res.fallbackUsed, true);
    assert.equal(res.text, `Handled ${item.label} with Qwen`);
  }
});

test('extractGeneratedFiles parses multi-file websites, deduplicates, and blocks path traversal', () => {
  const md = `
Here is your website:

### File: index.html
\`\`\`html
<!DOCTYPE html>
<html><head><link rel="stylesheet" href="style.css"></head><body><h1>Demo</h1></body></html>
\`\`\`

### File: style.css
\`\`\`css
body { background: #111; color: #fff; }
\`\`\`

### File: ../../etc/passwd
\`\`\`txt
blocked
\`\`\`

### File: script.js
\`\`\`js
console.log('ready');
\`\`\`

**File: style.css**
\`\`\`css
body { background: #0b0b12; color: #f8fafc; }
\`\`\`
`;

  const files = extractGeneratedFiles(md);
  assert.equal(files.length, 3);
  assert.deepEqual(files.map((f) => f.name), ['index.html', 'style.css', 'script.js']);
  assert.equal(files[0].language, 'html');
  assert.equal(files[1].language, 'css');
  assert.match(files[1].content, /#0b0b12/);
  assert.equal(files[2].language, 'javascript');
});

test('isWebsiteBuildPrompt detects website build and iterative edits without hijacking explain/debug/refactor', () => {
  assert.equal(isWebsiteBuildPrompt('build_website', ''), true);
  assert.equal(
    isWebsiteBuildPrompt('analyze', 'Create a premium 3D animated website using HTML, CSS and JavaScript'),
    true
  );
  assert.equal(isWebsiteBuildPrompt('modify', 'Add a pricing section'), true);
  assert.equal(isWebsiteBuildPrompt('modify', 'Add a login page'), true);
  assert.equal(isWebsiteBuildPrompt('modify', 'Change to a light theme'), true);
  assert.equal(isWebsiteBuildPrompt('explain', 'Explain this website HTML'), false);
  assert.equal(isWebsiteBuildPrompt('debug', 'Debug this landing page script'), false);
  assert.equal(isWebsiteBuildPrompt('refactor', 'Refactor this pricing section CSS'), false);
  assert.equal(isWebsiteBuildPrompt('analyze', 'Check SQL injection in query.js'), false);
});

test('M4: requestedModel validation rejects non-strings/arbitrary IDs and cooldown map stays bounded', async () => {
  const prevProvider = process.env.AI_PROVIDER;
  process.env.AI_PROVIDER = 'gemini';
  try {
    assert.equal(isValidRequestedModel({ bad: true }), false);
    assert.equal(isValidRequestedModel(12345), false);
    assert.equal(isValidRequestedModel('gemini-../../secret'), false);
    assert.equal(isValidRequestedModel('gemini-2.5-flash'), true);
    assert.doesNotThrow(() => resolveModelForProvider({ obj: 1 }, 'qwen2.5-coder:3b'));
    assert.equal(resolveModelForProvider('gemini-../../evil', 'qwen2.5-coder:3b').includes('..'), false);

    clearWorkspaceGeminiCooldown();
    const quotaErr = new Error('429 RESOURCE_EXHAUSTED');
    quotaErr.status = 429;
    for (let i = 0; i < 65; i += 1) {
      await runWorkspaceAiWithFallback({
        settings: BASE_SETTINGS,
        requestedModel: `gemini-2.5-flash-${i}`,
        messages: SAMPLE_MESSAGES,
        stream: false,
        getProviderFn: () => 'gemini',
        completePrimaryFn: async () => {
          throw quotaErr;
        },
        resolveFallbackModelFn: async () => 'qwen2.5-coder:3b',
        completeFallbackFn: async () => 'fallback ok',
      });
    }
    assert.ok(
      getWorkspaceGeminiCooldownSize() <= 50,
      `Expected cooldown map <= 50 entries, got ${getWorkspaceGeminiCooldownSize()}`
    );
  } finally {
    clearWorkspaceGeminiCooldown();
    if (prevProvider === undefined) delete process.env.AI_PROVIDER;
    else process.env.AI_PROVIDER = prevProvider;
  }
});

test('Low #5: combined abort signal enforces both timeout and parent cancel when AbortSignal.any is unavailable', async () => {
  const origAny = AbortSignal.any;
  AbortSignal.any = undefined;
  try {
    for (const factory of [buildCombinedSignal, buildAuditAiSignal]) {
      // 1. Timeout aborts combined signal even when parentSignal stays open
      const parent1 = new AbortController();
      const { signal: sig1, timeoutSignal: t1, cleanup: c1 } = factory(parent1.signal, 25);
      await new Promise((r) => setTimeout(r, 45));
      assert.equal(sig1.aborted, true);
      assert.equal(t1.aborted, true);
      assert.equal(parent1.signal.aborted, false);
      c1();

      // 2. Parent cancel aborts combined signal immediately
      const parent2 = new AbortController();
      const { signal: sig2, cleanup: c2 } = factory(parent2.signal, 5000);
      parent2.abort(new Error('client-closed'));
      assert.equal(sig2.aborted, true);
      c2();
    }
  } finally {
    AbortSignal.any = origAny;
  }
});
