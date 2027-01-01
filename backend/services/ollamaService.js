
import { DEFAULT_MODEL, DEFAULT_OLLAMA_URL } from '../config/constants.js';

const DEFAULT_MAX_TOKENS = 2048;
export const OLLAMA_HEALTH_TIMEOUT_MS = 1800;
export const OLLAMA_HEALTH_CACHE_TTL_MS = 15000;
export const OLLAMA_HEALTH_CACHE_MAX_ENTRIES = 32;
export const OLLAMA_WARMUP_TIMEOUT_MS = 10000;
export const OLLAMA_REQUEST_TIMEOUT_MS = 90000;

const ollamaHealthCache = new Map();
const inFlightHealthChecks = new Map();

function setHealthCacheEntry(key, value) {
  const now = Date.now();
  // Evict expired entries first, then oldest if still above cap
  for (const [k, entry] of ollamaHealthCache.entries()) {
    if (now - entry.ts >= OLLAMA_HEALTH_CACHE_TTL_MS) ollamaHealthCache.delete(k);
  }
  while (ollamaHealthCache.size >= OLLAMA_HEALTH_CACHE_MAX_ENTRIES) {
    const oldestKey = ollamaHealthCache.keys().next().value;
    if (oldestKey === undefined) break;
    ollamaHealthCache.delete(oldestKey);
  }
  ollamaHealthCache.set(key, { ts: now, value });
}

function buildOllamaSignal(parentSignal, timeoutMs = OLLAMA_REQUEST_TIMEOUT_MS) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!parentSignal) return { signal: timeoutSignal, cleanup: () => {} };
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([parentSignal, timeoutSignal]), cleanup: () => {} };
  }
  const ac = new AbortController();
  const onAbort = () => ac.abort(parentSignal.reason || timeoutSignal.reason);
  if (parentSignal.aborted) {
    ac.abort(parentSignal.reason);
    return { signal: ac.signal, cleanup: () => {} };
  }
  parentSignal.addEventListener('abort', onAbort, { once: true });
  timeoutSignal.addEventListener('abort', onAbort, { once: true });
  return {
    signal: ac.signal,
    cleanup: () => {
      parentSignal.removeEventListener('abort', onAbort);
      timeoutSignal.removeEventListener('abort', onAbort);
    },
  };
}

export function clearOllamaHealthCache() {
  ollamaHealthCache.clear();
  inFlightHealthChecks.clear();
}

/**
 * Detect if the model is stuck in a consecutive repetition loop at the tail of output.
 */
function isRepetitionLoop(text) {
  if (!text || text.length < 80) return false;
  const tail = text.slice(-360);
  // Catch either short-word loops (5+ repeats) or phrase loops (4+ repeats)
  return /(.{4,20}?)\1{4,}$/.test(tail) || /(.{18,90}?)\1{3,}$/.test(tail);
}

/**
 * Check Ollama server connectivity and list locally installed models.
 * Uses a bounded timeout, in-flight deduplication, and a short-lived cache
 * so repeated health checks do not block API responses.
 */
export async function checkOllamaHealth(
  ollamaUrl = DEFAULT_OLLAMA_URL,
  targetModel = DEFAULT_MODEL,
  options = {}
) {
  const baseUrl = String(ollamaUrl || DEFAULT_OLLAMA_URL).replace(/\/+$/, '');
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : OLLAMA_HEALTH_TIMEOUT_MS;
  const cacheTtlMs =
    Number(options.cacheTtlMs) >= 0 ? Number(options.cacheTtlMs) : OLLAMA_HEALTH_CACHE_TTL_MS;
  const bypassCache = Boolean(options.bypassCache);
  const fetchFn = options.fetchFn || fetch;
  const cacheKey = `${baseUrl}::${targetModel || ''}`;

  if (!bypassCache && cacheTtlMs > 0) {
    const cached = ollamaHealthCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < cacheTtlMs) {
      return cached.value;
    }
  }

  if (!bypassCache && inFlightHealthChecks.has(cacheKey)) {
    return inFlightHealthChecks.get(cacheKey);
  }

  const probePromise = (async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetchFn(`${baseUrl}/api/tags`, {
        signal: controller.signal,
      });

      if (!res.ok) {
        const failResult = {
          connected: false,
          ollamaUrl: baseUrl,
          models: [],
          defaultModelAvailable: false,
          error: `Ollama responded with HTTP ${res.status}`,
        };
        if (cacheTtlMs > 0) {
          setHealthCacheEntry(cacheKey, failResult);
        }
        return failResult;
      }

      const data = await res.json();
      const models = (data.models || []).map((m) => ({
        name: m.name,
        size: m.size,
        modifiedAt: m.modified_at,
        parameterSize: m.details?.parameter_size || null,
        quantization: m.details?.quantization_level || null,
        family: m.details?.family || null,
      }));

      const defaultModelAvailable = models.some(
        (m) => m.name === targetModel || m.name.startsWith(`${targetModel}:`)
      );

      const okResult = {
        connected: true,
        ollamaUrl: baseUrl,
        models,
        defaultModelAvailable,
      };
      if (cacheTtlMs > 0) {
        setHealthCacheEntry(cacheKey, okResult);
      }
      return okResult;
    } catch (err) {
      const errResult = {
        connected: false,
        ollamaUrl: baseUrl,
        models: [],
        defaultModelAvailable: false,
        error:
          err.name === 'AbortError'
            ? 'Connection to Ollama timed out. Ensure Ollama is running locally.'
            : `Cannot reach Ollama at ${baseUrl}. Is Ollama running?`,
      };
      if (cacheTtlMs > 0) {
        setHealthCacheEntry(cacheKey, errResult);
      }
      return errResult;
    } finally {
      clearTimeout(timeout);
      inFlightHealthChecks.delete(cacheKey);
    }
  })();

  if (!bypassCache) {
    inFlightHealthChecks.set(cacheKey, probePromise);
  }
  return probePromise;
}

/**
 * Warm up the default Ollama model on startup (non-blocking) so the first chat has near-zero load latency.
 */
export async function warmupOllamaModel(ollamaUrl = DEFAULT_OLLAMA_URL, model = DEFAULT_MODEL) {
  const baseUrl = ollamaUrl.replace(/\/+$/, '');
  try {
    await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(OLLAMA_WARMUP_TIMEOUT_MS),
      body: JSON.stringify({
        model,
        messages: [],
        keep_alive: '30m',
      }),
    });
  } catch {
    // Ignore warmup failure if Ollama is not running yet
  }
}
function buildChatPayload({ model, messages, temperature, stream, maxTokens, jsonMode = false }) {
  return {
    model,
    messages,
    stream,
    keep_alive: '30m',
    think: false,
    ...(jsonMode ? { format: 'json' } : {}),
    options: {
      temperature,
      num_ctx: 8192,
      num_predict: maxTokens,
      repeat_penalty: 1.18,
      repeat_last_n: 128,
      top_p: 0.9,
      top_k: 40,
    },
  };
}

/**
 * Stream chat completion from Ollama /api/chat.
 */
export async function streamOllamaChat({
  ollamaUrl = DEFAULT_OLLAMA_URL,
  model = DEFAULT_MODEL,
  messages,
  temperature = 0.2,
  maxTokens = DEFAULT_MAX_TOKENS,
  signal,
  onToken,
}) {
  const baseUrl = ollamaUrl.replace(/\/+$/, '');
  const { signal: reqSignal, cleanup } = buildOllamaSignal(signal, OLLAMA_REQUEST_TIMEOUT_MS);

  let res;
  try {
    res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: reqSignal,
      body: JSON.stringify(
        buildChatPayload({
          model,
          messages,
          temperature,
          stream: true,
          maxTokens,
        })
      ),
    });
  } catch (err) {
    cleanup();
    throw err;
  }

  if (!res.ok) {
    cleanup();
    const text = await res.text().catch(() => '');
    throw new Error(`Ollama error (${res.status}): ${text || res.statusText}`);
  }

  if (!res.body) {
    cleanup();
    throw new Error('Ollama returned an empty response stream.');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();

  let buffer = '';
  let fullContent = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        let parsed;

        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }

        if (parsed.error) {
          throw new Error(parsed.error);
        }

        // Only send the actual assistant content, not the thinking field.
        const token = parsed.message?.content || '';

        if (token) {
          fullContent += token;
          onToken?.(token);
          if (isRepetitionLoop(fullContent)) {
            await reader.cancel().catch(() => {});
            break;
          }
        }
      }
      if (isRepetitionLoop(fullContent)) {
        await reader.cancel().catch(() => {});
        break;
      }
    }

    if (buffer.trim()) {
      try {
        const parsed = JSON.parse(buffer.trim());

        if (parsed.error) {
          throw new Error(parsed.error);
        }

        const token = parsed.message?.content || '';

        if (token) {
          fullContent += token;
          onToken?.(token);
        }
      } catch (err) {
        if (err.message && !err.message.includes('JSON')) {
          throw err;
        }
      }
    }
  } finally {
    cleanup();
    await reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      // already released
    }
  }

  return fullContent;
}

/**
 * Non-streaming chat completion from Ollama /api/chat.
 */
export async function completeOllamaChat({
  ollamaUrl = DEFAULT_OLLAMA_URL,
  model = DEFAULT_MODEL,
  messages,
  temperature = 0.2,
  maxTokens = DEFAULT_MAX_TOKENS,
  jsonMode = false,
  onMeta = null,
  signal,
}) {
  const baseUrl = ollamaUrl.replace(/\/+$/, '');
  const { signal: reqSignal, cleanup } = buildOllamaSignal(signal, OLLAMA_REQUEST_TIMEOUT_MS);

  let res;
  try {
    res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: reqSignal,
      body: JSON.stringify(
        buildChatPayload({
          model,
          messages,
          temperature,
          stream: false,
          maxTokens,
          jsonMode,
        })
      ),
    });
  } finally {
    cleanup();
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Ollama error (${res.status}): ${text || res.statusText}`);
  }

  const data = await res.json();

  if (data.error) {
    throw new Error(data.error);
  }

  if (typeof onMeta === 'function') {
    onMeta({
      finishReason: data.done_reason || null,
      usageMetadata: {
        promptTokenCount: data.prompt_eval_count ?? null,
        candidatesTokenCount: data.eval_count ?? null,
        thoughtsTokenCount: null,
        totalTokenCount:
          Number.isFinite(data.prompt_eval_count) && Number.isFinite(data.eval_count)
            ? data.prompt_eval_count + data.eval_count
            : null,
      },
    });
  }

  return data.message?.content || '';
}
