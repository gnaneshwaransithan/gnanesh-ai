
import { DEFAULT_MODEL, DEFAULT_OLLAMA_URL } from '../config/constants.js';

const DEFAULT_MAX_TOKENS = 2048;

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
 */
export async function checkOllamaHealth(
  ollamaUrl = DEFAULT_OLLAMA_URL,
  targetModel = DEFAULT_MODEL
) {
  const baseUrl = ollamaUrl.replace(/\/+$/, '');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);

  try {
    const res = await fetch(`${baseUrl}/api/tags`, {
      signal: controller.signal,
    });

    if (!res.ok) {
      return {
        connected: false,
        ollamaUrl: baseUrl,
        models: [],
        defaultModelAvailable: false,
        error: `Ollama responded with HTTP ${res.status}`,
      };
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

    return {
      connected: true,
      ollamaUrl: baseUrl,
      models,
      defaultModelAvailable,
    };
  } catch (err) {
    return {
      connected: false,
      ollamaUrl: baseUrl,
      models: [],
      defaultModelAvailable: false,
      error:
        err.name === 'AbortError'
          ? 'Connection to Ollama timed out. Ensure Ollama is running locally.'
          : `Cannot reach Ollama at ${baseUrl}. Is Ollama running?`,
    };
  } finally {
    clearTimeout(timeout);
  }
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
function buildChatPayload({ model, messages, temperature, stream, maxTokens }) {
  return {
    model,
    messages,
    stream,
    keep_alive: '30m',
    think: false,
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

  const res = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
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

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Ollama error (${res.status}): ${text || res.statusText}`);
  }

  if (!res.body) {
    throw new Error('Ollama returned an empty response stream.');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();

  let buffer = '';
  let fullContent = '';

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
          break;
        }
      }
    }
    if (isRepetitionLoop(fullContent)) {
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
  signal,
}) {
  const baseUrl = ollamaUrl.replace(/\/+$/, '');

  const res = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify(
      buildChatPayload({
        model,
        messages,
        temperature,
        stream: false,
        maxTokens,
      })
    ),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Ollama error (${res.status}): ${text || res.statusText}`);
  }

  const data = await res.json();

  if (data.error) {
    throw new Error(data.error);
  }

  return data.message?.content || '';
}
