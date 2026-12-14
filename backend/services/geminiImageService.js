import { GEMINI_API_KEY } from '../config/constants.js';

export const GEMINI_IMAGE_MODEL = 'gemini-3.1-flash-image';
export const GEMINI_IMAGE_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
export const MAX_IMAGE_PROMPT_CHARS = 2000;
export const MAX_REFERENCE_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB
export const ALLOWED_REFERENCE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
]);

/**
 * Validate prompt text and optional reference image buffer/metadata.
 */
export function validateImageGenerationInput({ prompt, referenceImage }) {
  const cleanPrompt = typeof prompt === 'string' ? prompt.trim() : '';
  if (!cleanPrompt) {
    const err = new Error('Please enter an image prompt.');
    err.status = 400;
    err.code = 'INVALID_PROMPT';
    throw err;
  }
  if (cleanPrompt.length > MAX_IMAGE_PROMPT_CHARS) {
    const err = new Error(`Image prompt must be ${MAX_IMAGE_PROMPT_CHARS} characters or fewer.`);
    err.status = 400;
    err.code = 'PROMPT_TOO_LONG';
    throw err;
  }

  let normalizedRef = null;
  if (referenceImage) {
    const mime = String(referenceImage.mimetype || referenceImage.mimeType || '').toLowerCase();
    const normalizedMime = mime === 'image/jpg' ? 'image/jpeg' : mime;
    if (!ALLOWED_REFERENCE_IMAGE_MIMES.has(mime)) {
      const err = new Error('Reference image must be PNG, JPEG, or WebP.');
      err.status = 400;
      err.code = 'UNSUPPORTED_IMAGE_MIME';
      throw err;
    }

    const buf = referenceImage.buffer;
    const size = Number(referenceImage.size ?? buf?.length ?? 0);
    if (!buf || !Buffer.isBuffer(buf) || size <= 0) {
      const err = new Error('Uploaded reference image is empty or invalid.');
      err.status = 400;
      err.code = 'EMPTY_REFERENCE_IMAGE';
      throw err;
    }
    if (size > MAX_REFERENCE_IMAGE_BYTES) {
      const err = new Error('Reference image must be 4 MB or smaller.');
      err.status = 400;
      err.code = 'REFERENCE_IMAGE_TOO_LARGE';
      throw err;
    }

    normalizedRef = {
      mimeType: normalizedMime,
      base64: buf.toString('base64'),
    };
  }

  return { prompt: cleanPrompt, referenceImage: normalizedRef };
}

/**
 * Build a clear, non-misleading error from Gemini Image API responses.
 * Never exposes API keys or silently falls back to another model/provider.
 */
export function buildGeminiImageError(res, errBody, targetModel = GEMINI_IMAGE_MODEL) {
  const rawMsg = errBody?.error?.message || res?.statusText || 'Gemini Image API error';
  const lower = rawMsg.toLowerCase();

  if (
    res.status === 429 ||
    lower.includes('quota') ||
    lower.includes('billing') ||
    lower.includes('resource_exhausted')
  ) {
    let retrySeconds = null;
    const retryHeader = res.headers?.get?.('retry-after');
    if (retryHeader && /^\d+$/.test(retryHeader.trim())) {
      retrySeconds = Number(retryHeader.trim());
    }
    if (retrySeconds === null) {
      const match = rawMsg.match(/retry\s+in\s+([\d.]+)\s*s/i);
      if (match) retrySeconds = Math.ceil(parseFloat(match[1]));
    }

    const err = new Error(
      `Image generation with ${targetModel} requires an active paid billing account or available quota in Google AI Studio (free-tier image quota is 0). ${
        retrySeconds ? `Retry hint: ${retrySeconds}s.` : ''
      }`.trim()
    );
    err.status = 429;
    err.code = 'GEMINI_IMAGE_QUOTA_OR_BILLING';
    err.requiresBilling = true;
    if (retrySeconds) err.retryAfterSeconds = retrySeconds;
    return err;
  }

  if (res.status === 404 || lower.includes('not found') || lower.includes('not supported')) {
    const err = new Error(
      `Model ${targetModel} is not available or does not support image generation for this API key.`
    );
    err.status = 400;
    err.code = 'GEMINI_IMAGE_MODEL_UNSUPPORTED';
    return err;
  }

  if (res.status === 401 || res.status === 403) {
    const err = new Error(
      `Gemini Image API access denied (${res.status}). Check your server-side GEMINI_API_KEY permissions.`
    );
    err.status = res.status;
    err.code = 'GEMINI_IMAGE_AUTH_ERROR';
    return err;
  }

  const err = new Error(`Gemini Image API error (${res.status}): ${rawMsg}`);
  err.status = res.status >= 400 && res.status < 500 ? 400 : 502;
  err.code = 'GEMINI_IMAGE_API_ERROR';
  return err;
}

/**
 * Generate or edit an image using Google's gemini-3.1-flash-image model.
 * Returns base64 dataUrl in memory without storing image data in the database.
 */
export async function generateGeminiImage({
  prompt,
  referenceImage = null,
  apiKeyOverride = null,
  fetchImpl = fetch,
  signal,
}) {
  const { prompt: cleanPrompt, referenceImage: normalizedRef } = validateImageGenerationInput({
    prompt,
    referenceImage,
  });

  const apiKey = (apiKeyOverride ?? process.env.GEMINI_API_KEY ?? GEMINI_API_KEY ?? '').trim();
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY is not configured on the backend server.');
    err.status = 400;
    err.code = 'GEMINI_KEY_MISSING';
    throw err;
  }

  const parts = [];
  if (normalizedRef) {
    parts.push({
      inlineData: {
        mimeType: normalizedRef.mimeType,
        data: normalizedRef.base64,
      },
    });
  }
  parts.push({ text: cleanPrompt });

  const url = `${GEMINI_IMAGE_API_BASE}/${encodeURIComponent(GEMINI_IMAGE_MODEL)}:generateContent`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    signal,
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseModalities: ['IMAGE', 'TEXT'],
      },
    }),
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw buildGeminiImageError(res, errBody, GEMINI_IMAGE_MODEL);
  }

  const payload = await res.json();
  const candidate = payload?.candidates?.[0];
  const responseParts = candidate?.content?.parts || [];

  let imagePart = null;
  const textParts = [];

  for (const part of responseParts) {
    const inline = part?.inlineData || part?.inline_data;
    if (inline?.data && /^image\/(png|jpeg|jpg|webp)$/i.test(inline.mimeType || inline.mime_type || '')) {
      imagePart = {
        mimeType: (inline.mimeType || inline.mime_type || 'image/png').toLowerCase(),
        data: inline.data,
      };
    } else if (typeof part?.text === 'string' && part.text.trim()) {
      textParts.push(part.text.trim());
    }
  }

  if (!imagePart) {
    const finishReason = candidate?.finishReason || 'NO_IMAGE_RETURNED';
    const err = new Error(
      `No image was returned by ${GEMINI_IMAGE_MODEL} (${finishReason}). Try rephrasing your prompt.`
    );
    err.status = 502;
    err.code = 'NO_IMAGE_RETURNED';
    throw err;
  }

  const mimeType = imagePart.mimeType === 'image/jpg' ? 'image/jpeg' : imagePart.mimeType;
  return {
    dataUrl: `data:${mimeType};base64,${imagePart.data}`,
    mimeType,
    text: textParts.join('\n').trim(),
    model: GEMINI_IMAGE_MODEL,
    prompt: cleanPrompt,
    usedReferenceImage: Boolean(normalizedRef),
  };
}
