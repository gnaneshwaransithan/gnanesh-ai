import { CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN } from '../config/constants.js';

export const CLOUDFLARE_IMAGE_MODEL = '@cf/black-forest-labs/flux-1-schnell';
export const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4/accounts';
export const CLOUDFLARE_IMAGE_TIMEOUT_MS = 30000;
export const MAX_IMAGE_PROMPT_CHARS = 2048;
export const MAX_REFERENCE_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB

function cleanCredential(value) {
  return String(value ?? '')
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .trim();
}

export function resolveCloudflareCredentials({
  accountIdOverride = null,
  apiTokenOverride = null,
} = {}) {
  const accountId = cleanCredential(
    accountIdOverride ??
      (process.env.CLOUDFLARE_ACCOUNT_ID ||
        process.env.CF_ACCOUNT_ID ||
        CLOUDFLARE_ACCOUNT_ID ||
        '')
  );
  const apiToken = cleanCredential(
    apiTokenOverride ??
      (process.env.CLOUDFLARE_API_TOKEN ||
        process.env.CF_API_TOKEN ||
        CLOUDFLARE_API_TOKEN ||
        '')
  );
  return { accountId, apiToken };
}

export function isCloudflareImageConfigured() {
  const { accountId, apiToken } = resolveCloudflareCredentials();
  return Boolean(accountId && apiToken);
}
export const ALLOWED_REFERENCE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
]);

/**
 * Validate prompt text and optional reference image buffer/metadata.
 */
export function validateCloudflareImageInput({ prompt, referenceImage }) {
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

    const ext = normalizedMime === 'image/png' ? 'png' : normalizedMime === 'image/webp' ? 'webp' : 'jpg';
    normalizedRef = {
      mimeType: normalizedMime,
      buffer: buf,
      filename: `reference.${ext}`,
    };
  }

  return { prompt: cleanPrompt, referenceImage: normalizedRef };
}

/**
 * Detect image MIME type from magic bytes when Cloudflare returns raw base64.
 */
export function detectImageMimeFromBase64(base64Str, fallback = 'image/jpeg') {
  try {
    const buf = Buffer.from(String(base64Str).slice(0, 24), 'base64');
    if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return 'image/png';
    }
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return 'image/jpeg';
    }
    if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'RIFF') {
      return 'image/webp';
    }
  } catch {
    // ignore
  }
  return fallback;
}

/**
 * Build clear, non-misleading errors from Cloudflare Workers AI responses.
 * Never exposes credentials or silently switches to a paid fallback.
 */
export function buildCloudflareImageError(res, errBody, targetModel = CLOUDFLARE_IMAGE_MODEL) {
  const firstError = Array.isArray(errBody?.errors) ? errBody.errors[0] : null;
  const rawMsg =
    firstError?.message || errBody?.error || res?.statusText || 'Cloudflare Workers AI error';
  const lower = String(rawMsg).toLowerCase();

  if (
    res.status === 429 ||
    lower.includes('quota') ||
    lower.includes('neurons') ||
    lower.includes('limit') ||
    lower.includes('rate')
  ) {
    let retrySeconds = null;
    const retryHeader = res.headers?.get?.('retry-after');
    if (retryHeader && /^\d+$/.test(retryHeader.trim())) {
      retrySeconds = Number(retryHeader.trim());
    }

    const err = new Error(
      `Cloudflare Workers AI free allowance or rate limit reached for ${targetModel}. ${
        retrySeconds ? `Please retry after ${retrySeconds}s.` : 'Please wait before trying again.'
      }`
    );
    err.status = 429;
    err.code = 'CLOUDFLARE_QUOTA_OR_RATE_LIMIT';
    err.requiresBilling = false;
    if (retrySeconds) err.retryAfterSeconds = retrySeconds;
    return err;
  }

  if (res.status === 401 || res.status === 403) {
    const err = new Error(
      `Image generation authentication failed on the server (${res.status}). Normal AI text chat is still working.`
    );
    err.status = res.status;
    err.code = 'CLOUDFLARE_AUTH_ERROR';
    return err;
  }

  const err = new Error(`Cloudflare Workers AI error (${res.status}): ${rawMsg}`);
  err.status = res.status >= 400 && res.status < 500 ? 400 : 502;
  err.code = 'CLOUDFLARE_IMAGE_API_ERROR';
  return err;
}

/**
 * Generate an image using Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell)
 * via JSON REST API. Never stores image data in the database.
 */
export async function generateCloudflareImage({
  prompt,
  referenceImage = null,
  steps = 4,
  accountIdOverride = null,
  apiTokenOverride = null,
  fetchImpl = fetch,
  signal,
}) {
  const { prompt: cleanPrompt, referenceImage: normalizedRef } = validateCloudflareImageInput({
    prompt,
    referenceImage,
  });

  if (normalizedRef) {
    const err = new Error(
      `${CLOUDFLARE_IMAGE_MODEL} is a text-to-image model and does not support reference-image editing. Remove the reference image to generate from text.`
    );
    err.status = 400;
    err.code = 'CLOUDFLARE_REFERENCE_IMAGE_UNSUPPORTED';
    throw err;
  }

  const { accountId, apiToken } = resolveCloudflareCredentials({
    accountIdOverride,
    apiTokenOverride,
  });

  if (!accountId || !apiToken) {
    const err = new Error(
      'Image generation is currently unavailable on this server. Normal AI text chat is still working.'
    );
    err.status = 503;
    err.code = 'CLOUDFLARE_CREDENTIALS_MISSING';
    throw err;
  }

  const t0 = performance.now();
  const safeSteps = Math.max(1, Math.min(8, Number(steps) || 4));
  const url = `${CLOUDFLARE_API_BASE}/${encodeURIComponent(accountId)}/ai/run/${CLOUDFLARE_IMAGE_MODEL}`;

  const timeoutController = new AbortController();
  const onParentAbort = () => timeoutController.abort();
  if (signal) {
    if (signal.aborted) timeoutController.abort();
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => timeoutController.abort(), CLOUDFLARE_IMAGE_TIMEOUT_MS);

  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      signal: timeoutController.signal,
      body: JSON.stringify({
        prompt: cleanPrompt,
        steps: safeSteps,
      }),
    });
  } catch (err) {
    if (err?.name === 'AbortError' && !signal?.aborted) {
      const timeoutErr = new Error(
        `Cloudflare Workers AI (${CLOUDFLARE_IMAGE_MODEL}) timed out after ${Math.round(
          CLOUDFLARE_IMAGE_TIMEOUT_MS / 1000
        )}s. Please try again.`
      );
      timeoutErr.status = 504;
      timeoutErr.code = 'CLOUDFLARE_IMAGE_TIMEOUT';
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }

  const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();

  if (!res.ok) {
    const errBody = contentType.includes('application/json')
      ? await res.json().catch(() => ({}))
      : { error: await res.text().catch(() => '') };
    throw buildCloudflareImageError(res, errBody, CLOUDFLARE_IMAGE_MODEL);
  }

  let base64Image = '';
  let mimeType = 'image/jpeg';

  if (contentType.startsWith('image/')) {
    const arrayBuf = await res.arrayBuffer();
    base64Image = Buffer.from(arrayBuf).toString('base64');
    mimeType = contentType.split(';')[0].trim();
  } else {
    const payload = await res.json();
    if (payload?.success === false) {
      throw buildCloudflareImageError(
        { status: 400, statusText: 'Bad Request', headers: res.headers },
        payload,
        CLOUDFLARE_IMAGE_MODEL
      );
    }
    base64Image = payload?.result?.image || '';
    if (!base64Image) {
      const err = new Error(`No image was returned by ${CLOUDFLARE_IMAGE_MODEL}.`);
      err.status = 502;
      err.code = 'NO_IMAGE_RETURNED';
      throw err;
    }
    mimeType = detectImageMimeFromBase64(base64Image, 'image/jpeg');
  }

  return {
    dataUrl: `data:${mimeType};base64,${base64Image}`,
    mimeType,
    text: normalizedRef
      ? `Edited image with ${CLOUDFLARE_IMAGE_MODEL}.`
      : `Generated image with ${CLOUDFLARE_IMAGE_MODEL}.`,
    model: CLOUDFLARE_IMAGE_MODEL,
    prompt: cleanPrompt,
    usedReferenceImage: Boolean(normalizedRef),
    durationMs: Math.round(performance.now() - t0),
  };
}
