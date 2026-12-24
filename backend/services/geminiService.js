import { GEMINI_API_KEY, GEMINI_MODEL } from '../config/constants.js';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

export function checkGeminiHealth() {
  const key = (process.env.GEMINI_API_KEY || GEMINI_API_KEY || '').trim();
  const configured = Boolean(key);
  return {
    connected: configured,
    configured,
    model: process.env.GEMINI_MODEL || GEMINI_MODEL,
    error: configured ? null : 'GEMINI_API_KEY is not set in backend environment variables.',
  };
}

/**
 * Convert OpenAI/Ollama chat messages into Gemini API { systemInstruction, contents }.
 */
function formatMessagesForGemini(messages = []) {
  let systemText = '';
  const contents = [];

  for (const msg of messages) {
    if (!msg || !msg.content) continue;
    if (msg.role === 'system') {
      systemText = systemText ? `${systemText}\n\n${msg.content}` : msg.content;
      continue;
    }

    const role = msg.role === 'assistant' ? 'model' : 'user';
    const last = contents[contents.length - 1];
    if (last && last.role === role) {
      last.parts.push({ text: msg.content });
    } else {
      contents.push({ role, parts: [{ text: msg.content }] });
    }
  }

  return {
    systemInstruction: systemText ? { parts: [{ text: systemText }] } : undefined,
    contents: contents.length > 0 ? contents : [{ role: 'user', parts: [{ text: 'Hello' }] }],
  };
}

function getApiKeyOrThrow() {
  const key = (GEMINI_API_KEY || process.env.GEMINI_API_KEY || '').trim();
  if (!key) {
    const err = new Error('GEMINI_API_KEY is not configured on the backend server.');
    err.status = 400;
    throw err;
  }
  return key;
}

/**
 * Parse retry seconds from Retry-After header or Google error payload.
 * Never retries automatically in a loop.
 */
export function buildGeminiError(res, errBody, targetModel) {
  const rawMsg = errBody?.error?.message || res.statusText || 'Gemini API error';

  if (res.status === 429) {
    let retrySeconds = null;

    const retryAfterHeader = res.headers?.get?.('retry-after');
    if (retryAfterHeader && /^\d+$/.test(retryAfterHeader.trim())) {
      retrySeconds = Number(retryAfterHeader.trim());
    }

    if (retrySeconds === null && Array.isArray(errBody?.error?.details)) {
      const retryInfo = errBody.error.details.find(
        (d) => typeof d?.retryDelay === 'string' && /\d+/.test(d.retryDelay)
      );
      if (retryInfo) {
        retrySeconds = Math.ceil(parseFloat(retryInfo.retryDelay));
      }
    }

    if (retrySeconds === null) {
      const msgMatch = rawMsg.match(/retry\s+in\s+([\d.]+)\s*s/i);
      if (msgMatch) {
        retrySeconds = Math.ceil(parseFloat(msgMatch[1]));
      }
    }

    const waitText =
      retrySeconds && Number.isFinite(retrySeconds) && retrySeconds > 0
        ? `Please wait ${retrySeconds} second${retrySeconds === 1 ? '' : 's'} and try again.`
        : 'Please wait a moment and try again.';

    const err = new Error(
      `Free-tier AI request limit reached (${targetModel}). ${waitText}`
    );
    err.status = 429;
    err.retryAfterSeconds = retrySeconds;
    return err;
  }

  if (res.status === 503) {
    const err = new Error('AI service is temporarily busy. Please try again in a moment.');
    err.status = 503;
    err.upstreamStatus = 503;
    return err;
  }

  const err = new Error(`Gemini error (${res.status}): ${rawMsg}`);
  err.status = res.status >= 400 && res.status < 500 ? 400 : 502;
  err.upstreamStatus = res.status;
  return err;
}

const GEMINI_503_RETRY_DELAY_MS = 800;

function sleepWithAbort(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(signal.reason || new DOMException('Aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

async function fetchGeminiWithSingle503Retry(
  url,
  fetchInit,
  signal,
  retryDelayMs = GEMINI_503_RETRY_DELAY_MS
) {
  const res = await fetch(url, { ...fetchInit, signal });
  if (res.status !== 503) {
    return res;
  }

  // Drain/cancel first 503 body before waiting to retry once
  await res.body?.cancel?.().catch(() => {});
  await sleepWithAbort(retryDelayMs, signal);
  return fetch(url, { ...fetchInit, signal });
}

/**
 * Stream chat completion from Google Gemini API (SSE).
 */
export async function streamGeminiChat({
  model = GEMINI_MODEL,
  messages,
  temperature = 0.2,
  maxTokens = 2048,
  signal,
  onToken,
  retryDelayMs = GEMINI_503_RETRY_DELAY_MS,
}) {
  const apiKey = getApiKeyOrThrow();
  const targetModel = (model && model.startsWith('gemini') ? model : GEMINI_MODEL).trim();
  const { systemInstruction, contents } = formatMessagesForGemini(messages);

  const url = `${GEMINI_API_BASE}/${encodeURIComponent(targetModel)}:streamGenerateContent?alt=sse`;
  const res = await fetchGeminiWithSingle503Retry(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        ...(systemInstruction ? { systemInstruction } : {}),
        contents,
        generationConfig: {
          temperature,
          maxOutputTokens: maxTokens,
        },
      }),
    },
    signal,
    retryDelayMs
  );

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw buildGeminiError(res, errBody, targetModel);
  }

  if (!res.body) {
    throw new Error('Gemini returned an empty response stream.');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let fullContent = '';

  const processRawEvent = (rawEvent) => {
    const dataLines = rawEvent
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => (l.startsWith('data: ') ? l.slice(6) : l.slice(5)));
    if (dataLines.length === 0) return;

    const jsonStr = dataLines.join('\n').trim();
    if (!jsonStr || jsonStr === '[DONE]') return;

    let parsed;
    try {
      parsed = JSON.parse(jsonStr);
    } catch {
      return;
    }

    const parts = parsed.candidates?.[0]?.content?.parts || [];
    for (const part of parts) {
      if (part.text) {
        fullContent += part.text;
        onToken?.(part.text);
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    const events = buffer.split('\n\n');
    buffer = events.pop() ?? '';

    for (const rawEvent of events) {
      processRawEvent(rawEvent);
    }
  }

  if (buffer.trim()) {
    processRawEvent(buffer);
  }

  return fullContent;
}

/**
 * Non-streaming chat completion from Google Gemini API.
 */
export async function completeGeminiChat({
  model = GEMINI_MODEL,
  messages,
  temperature = 0.2,
  maxTokens = 2048,
  signal,
  retryDelayMs = GEMINI_503_RETRY_DELAY_MS,
}) {
  const apiKey = getApiKeyOrThrow();
  const targetModel = (model && model.startsWith('gemini') ? model : GEMINI_MODEL).trim();
  const { systemInstruction, contents } = formatMessagesForGemini(messages);

  const url = `${GEMINI_API_BASE}/${encodeURIComponent(targetModel)}:generateContent`;
  const timeoutSignal = AbortSignal.timeout(45000);
  const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const res = await fetchGeminiWithSingle503Retry(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        ...(systemInstruction ? { systemInstruction } : {}),
        contents,
        generationConfig: {
          temperature,
          maxOutputTokens: maxTokens,
        },
      }),
    },
    effectiveSignal,
    retryDelayMs
  );

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw buildGeminiError(res, errBody, targetModel);
  }

  const data = await res.json();
  const parts = data.candidates?.[0]?.content?.parts || [];
  return parts.map((p) => p.text || '').join('');
}
