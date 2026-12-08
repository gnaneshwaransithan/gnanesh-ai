import { GEMINI_API_KEY, GEMINI_MODEL } from '../config/constants.js';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

export function checkGeminiHealth() {
  const configured = Boolean(GEMINI_API_KEY && GEMINI_API_KEY.trim());
  return {
    connected: configured,
    configured,
    model: GEMINI_MODEL,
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
 * Stream chat completion from Google Gemini API (SSE).
 */
export async function streamGeminiChat({
  model = GEMINI_MODEL,
  messages,
  temperature = 0.2,
  maxTokens = 2048,
  signal,
  onToken,
}) {
  const apiKey = getApiKeyOrThrow();
  const targetModel = (model && model.startsWith('gemini') ? model : GEMINI_MODEL).trim();
  const { systemInstruction, contents } = formatMessagesForGemini(messages);

  const url = `${GEMINI_API_BASE}/${encodeURIComponent(targetModel)}:streamGenerateContent?alt=sse`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    signal,
    body: JSON.stringify({
      ...(systemInstruction ? { systemInstruction } : {}),
      contents,
      generationConfig: {
        temperature,
        maxOutputTokens: maxTokens,
      },
    }),
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const msg = errBody?.error?.message || res.statusText || 'Gemini API error';
    const err = new Error(`Gemini error (${res.status}): ${msg}`);
    err.status = res.status >= 400 && res.status < 500 ? 400 : 502;
    throw err;
  }

  if (!res.body) {
    throw new Error('Gemini returned an empty response stream.');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let fullContent = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    const events = buffer.split('\n\n');
    buffer = events.pop() ?? '';

    for (const rawEvent of events) {
      const dataLines = rawEvent
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6));
      if (dataLines.length === 0) continue;

      const jsonStr = dataLines.join('\n').trim();
      if (!jsonStr || jsonStr === '[DONE]') continue;

      let parsed;
      try {
        parsed = JSON.parse(jsonStr);
      } catch {
        continue;
      }

      const parts = parsed.candidates?.[0]?.content?.parts || [];
      for (const part of parts) {
        if (part.text) {
          fullContent += part.text;
          onToken?.(part.text);
        }
      }
    }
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
}) {
  const apiKey = getApiKeyOrThrow();
  const targetModel = (model && model.startsWith('gemini') ? model : GEMINI_MODEL).trim();
  const { systemInstruction, contents } = formatMessagesForGemini(messages);

  const url = `${GEMINI_API_BASE}/${encodeURIComponent(targetModel)}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    signal,
    body: JSON.stringify({
      ...(systemInstruction ? { systemInstruction } : {}),
      contents,
      generationConfig: {
        temperature,
        maxOutputTokens: maxTokens,
      },
    }),
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const msg = errBody?.error?.message || res.statusText || 'Gemini API error';
    const err = new Error(`Gemini error (${res.status}): ${msg}`);
    err.status = res.status >= 400 && res.status < 500 ? 400 : 502;
    throw err;
  }

  const data = await res.json();
  const parts = data.candidates?.[0]?.content?.parts || [];
  return parts.map((p) => p.text || '').join('');
}
