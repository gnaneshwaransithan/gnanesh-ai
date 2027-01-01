import crypto from 'node:crypto';
import db from '../database/db.js';
import {
  CLOUDFLARE_API_BASE,
  CLOUDFLARE_IMAGE_MODEL,
  MAX_IMAGE_PROMPT_CHARS,
  buildCloudflareImageError,
  resolveCloudflareCredentials,
} from './cloudflareImageService.js';
import { MAX_PHOENIX_NEGATIVE_PROMPT_CHARS } from './phoenixPromptDirectorService.js';

export const PHOENIX_IMAGE_MODEL = '@cf/leonardo/phoenix-1.0';
export const PHOENIX_IMAGE_TIMEOUT_MS = 45000;

// Official Cloudflare Workers AI @cf/leonardo/phoenix-1.0 schema limits:
// - prompt: string (min length 1)
// - negative_prompt: string (optional)
// - guidance: number (min 2, max 10, official default 2)
// - seed: integer (min 0, optional)
// - width/height: integer (official 0–2048; conservative app range 256–2048)
// - num_steps: integer (official 1–50, default 25; conservative free-plan default 20)
export const PHOENIX_MIN_GUIDANCE = 2;
export const PHOENIX_MAX_GUIDANCE = 10;
export const PHOENIX_DEFAULT_GUIDANCE = 5;

export const PHOENIX_MIN_NUM_STEPS = 1;
export const PHOENIX_MAX_NUM_STEPS = 50;
export const PHOENIX_DEFAULT_NUM_STEPS = 20;

export const PHOENIX_MIN_DIMENSION = 256;
export const PHOENIX_MAX_DIMENSION = 2048;
export const PHOENIX_MAX_SEED = 2147483647;

export const PHOENIX_ASPECT_RATIO_TOLERANCE = 0.05;
export const ALLOWED_PHOENIX_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MIN_VALID_IMAGE_BYTES = 12;

export const PHOENIX_ASPECT_DIMENSIONS = Object.freeze({
  '1:1': { width: 1024, height: 1024 },
  '16:9': { width: 1280, height: 720 },
  '3:4': { width: 768, height: 1024 },
  '9:16': { width: 576, height: 1024 },
  '4:5': { width: 832, height: 1024 },
});

function createHttpError(status, code, message, extra = {}) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function isPhoenixImageConfigured() {
  const { accountId, apiToken } = resolveCloudflareCredentials();
  return Boolean(accountId && apiToken);
}

export function getUtcDayKey(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  return d.toISOString().slice(0, 10);
}

/**
 * Strictly validate all Phoenix generation parameters against the official REST schema.
 * Rejects arbitrary model IDs and reference images.
 */
export function validatePhoenixImageInput({
  prompt,
  negativePrompt = '',
  seed = null,
  guidance = PHOENIX_DEFAULT_GUIDANCE,
  numSteps = PHOENIX_DEFAULT_NUM_STEPS,
  width = null,
  height = null,
  aspectRatio = '1:1',
  requestedModel = null,
  referenceImage = null,
} = {}) {
  if (requestedModel !== null && requestedModel !== undefined && String(requestedModel).trim() !== '') {
    if (String(requestedModel).trim() !== PHOENIX_IMAGE_MODEL) {
      throw createHttpError(
        400,
        'UNSUPPORTED_IMAGE_MODEL',
        `Image Studio only supports ${PHOENIX_IMAGE_MODEL}. Arbitrary model selection is not permitted.`
      );
    }
  }

  if (referenceImage) {
    throw createHttpError(
      400,
      'PHOENIX_REFERENCE_IMAGE_UNSUPPORTED',
      `${PHOENIX_IMAGE_MODEL} in Image Studio supports text-to-image generation only. Remove the reference image to generate.`
    );
  }

  const cleanPrompt = typeof prompt === 'string' ? prompt.trim() : '';
  if (!cleanPrompt) {
    throw createHttpError(400, 'INVALID_PROMPT', 'Please enter an image prompt.');
  }
  if (cleanPrompt.length > MAX_IMAGE_PROMPT_CHARS) {
    throw createHttpError(
      400,
      'PROMPT_TOO_LONG',
      `Image prompt must be ${MAX_IMAGE_PROMPT_CHARS} characters or fewer.`
    );
  }

  if (negativePrompt !== null && negativePrompt !== undefined && typeof negativePrompt !== 'string') {
    throw createHttpError(400, 'INVALID_NEGATIVE_PROMPT', 'Negative prompt must be text.');
  }
  const cleanNegativePrompt = typeof negativePrompt === 'string' ? negativePrompt.trim() : '';
  if (cleanNegativePrompt.length > MAX_PHOENIX_NEGATIVE_PROMPT_CHARS) {
    throw createHttpError(
      400,
      'NEGATIVE_PROMPT_TOO_LONG',
      `Negative prompt must be ${MAX_PHOENIX_NEGATIVE_PROMPT_CHARS} characters or fewer.`
    );
  }

  let parsedSeed = null;
  if (seed !== null && seed !== undefined && String(seed).trim() !== '') {
    const rawSeedStr = String(seed).trim();
    if (!/^\d+$/.test(rawSeedStr)) {
      throw createHttpError(400, 'INVALID_SEED', 'Seed must be a non-negative integer.');
    }
    const n = Number(rawSeedStr);
    if (!Number.isSafeInteger(n) || n < 0 || n > PHOENIX_MAX_SEED) {
      throw createHttpError(400, 'INVALID_SEED', `Seed must be an integer between 0 and ${PHOENIX_MAX_SEED}.`);
    }
    parsedSeed = n;
  }

  let parsedGuidance = PHOENIX_DEFAULT_GUIDANCE;
  if (guidance !== null && guidance !== undefined && String(guidance).trim() !== '') {
    const g = Number(guidance);
    if (!Number.isFinite(g) || g < PHOENIX_MIN_GUIDANCE || g > PHOENIX_MAX_GUIDANCE) {
      throw createHttpError(
        400,
        'INVALID_GUIDANCE',
        `Guidance must be a number between ${PHOENIX_MIN_GUIDANCE} and ${PHOENIX_MAX_GUIDANCE}.`
      );
    }
    parsedGuidance = Math.round(g * 10) / 10;
  }

  let parsedNumSteps = PHOENIX_DEFAULT_NUM_STEPS;
  if (numSteps !== null && numSteps !== undefined && String(numSteps).trim() !== '') {
    const s = Number(numSteps);
    if (!Number.isInteger(s) || s < PHOENIX_MIN_NUM_STEPS || s > PHOENIX_MAX_NUM_STEPS) {
      throw createHttpError(
        400,
        'INVALID_NUM_STEPS',
        `num_steps must be an integer between ${PHOENIX_MIN_NUM_STEPS} and ${PHOENIX_MAX_NUM_STEPS}.`
      );
    }
    parsedNumSteps = s;
  }

  const ratioInput =
    aspectRatio === null || aspectRatio === undefined || String(aspectRatio).trim() === ''
      ? '1:1'
      : String(aspectRatio).trim();
  if (!Object.hasOwn(PHOENIX_ASPECT_DIMENSIONS, ratioInput)) {
    throw createHttpError(
      400,
      'INVALID_ASPECT_RATIO',
      `Unsupported aspect ratio "${ratioInput}". Supported values: ${Object.keys(PHOENIX_ASPECT_DIMENSIONS).join(', ')}.`
    );
  }
  const ratioKey = ratioInput;
  const ratioDims = PHOENIX_ASPECT_DIMENSIONS[ratioKey];

  const resolveDim = (raw, fallback, label) => {
    if (raw === null || raw === undefined || String(raw).trim() === '') return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < PHOENIX_MIN_DIMENSION || n > PHOENIX_MAX_DIMENSION) {
      throw createHttpError(
        400,
        'INVALID_DIMENSIONS',
        `${label} must be an integer between ${PHOENIX_MIN_DIMENSION} and ${PHOENIX_MAX_DIMENSION}px.`
      );
    }
    return n;
  };

  const parsedWidth = resolveDim(width, ratioDims.width, 'width');
  const parsedHeight = resolveDim(height, ratioDims.height, 'height');

  // Ensure explicit width/height do not contradict declared aspectRatio metadata
  const expectedRatio = ratioDims.width / ratioDims.height;
  const actualRatio = parsedWidth / parsedHeight;
  if (Math.abs(actualRatio - expectedRatio) > PHOENIX_ASPECT_RATIO_TOLERANCE) {
    throw createHttpError(
      400,
      'ASPECT_RATIO_DIMENSION_MISMATCH',
      `Dimensions ${parsedWidth}x${parsedHeight} do not match declared aspect ratio ${ratioKey} (expected approx ${ratioDims.width}x${ratioDims.height}).`
    );
  }

  return {
    prompt: cleanPrompt,
    negativePrompt: cleanNegativePrompt,
    seed: parsedSeed,
    guidance: parsedGuidance,
    numSteps: parsedNumSteps,
    width: parsedWidth,
    height: parsedHeight,
    aspectRatio: ratioKey,
  };
}

const TELEMETRY_ALLOWED_MODELS = new Set([PHOENIX_IMAGE_MODEL, CLOUDFLARE_IMAGE_MODEL]);

/**
 * Non-blocking usage telemetry recorder (NO quota enforcement, NO reservations).
 * Writes completed/failed outcome rows into the existing migration-020 table for observability only.
 * Records the actual model ID so FLUX generations are never counted as Phoenix generations.
 * Errors are swallowed so telemetry can never block or fail image generation.
 */
export async function recordPhoenixUsageEvent({
  userId,
  model = PHOENIX_IMAGE_MODEL,
  status = 'completed',
  errorCode = null,
  dbClient = db,
  now = new Date(),
} = {}) {
  try {
    const cleanUserId = String(userId || '').trim();
    if (!cleanUserId) return { recorded: false };
    const safeModel = TELEMETRY_ALLOWED_MODELS.has(model) ? model : PHOENIX_IMAGE_MODEL;
    const safeStatus = status === 'completed' ? 'completed' : 'failed';
    const safeCode = errorCode ? String(errorCode).slice(0, 80) : null;
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
    const utcDay = getUtcDayKey(now);
    const id = crypto.randomUUID();
    await dbClient.execute(
      `INSERT INTO phoenix_image_quota_reservations
        (id, utc_day, user_id, model, status, error_code, created_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        utcDay,
        cleanUserId,
        safeModel,
        safeStatus,
        safeCode,
        nowIso,
        nowIso,
        safeStatus === 'completed' ? nowIso : null,
      ]
    );
    return { recorded: true, id, model: safeModel };
  } catch (err) {
    console.warn('[Image Usage Telemetry Skipped]', {
      model: TELEMETRY_ALLOWED_MODELS.has(model) ? model : PHOENIX_IMAGE_MODEL,
      code: err?.code || null,
      name: err?.name || 'Error',
    });
    return { recorded: false };
  }
}

/**
 * Read-only, non-blocking UTC usage summary for observability only.
 * Returns completed and failed counts scoped per model so FLUX and Phoenix telemetry stay separate.
 * Never enforces or reports an application-imposed limit or blocking status.
 */
export async function getPhoenixUsageTelemetry(
  userId,
  { model = PHOENIX_IMAGE_MODEL, dbClient = db, now = new Date() } = {}
) {
  const utcDay = getUtcDayKey(now);
  const safeModel = TELEMETRY_ALLOWED_MODELS.has(model) ? model : PHOENIX_IMAGE_MODEL;

  const globalRows = await dbClient.query(
    `SELECT model, status, COUNT(*) AS cnt
     FROM phoenix_image_quota_reservations
     WHERE utc_day = ? AND status IN ('completed', 'failed')
     GROUP BY model, status`,
    [utcDay]
  );
  const userRows = await dbClient.query(
    `SELECT model, status, COUNT(*) AS cnt
     FROM phoenix_image_quota_reservations
     WHERE user_id = ? AND utc_day = ? AND status IN ('completed', 'failed')
     GROUP BY model, status`,
    [String(userId), utcDay]
  );

  const byModel = {};
  for (const m of TELEMETRY_ALLOWED_MODELS) {
    byModel[m] = {
      userGeneratedToday: 0,
      globalGeneratedToday: 0,
      userFailedToday: 0,
      globalFailedToday: 0,
    };
  }

  for (const row of globalRows || []) {
    if (!Object.hasOwn(byModel, row.model)) continue;
    const cnt = Number(row.cnt || 0);
    if (row.status === 'completed') byModel[row.model].globalGeneratedToday = cnt;
    else if (row.status === 'failed') byModel[row.model].globalFailedToday = cnt;
  }

  for (const row of userRows || []) {
    if (!Object.hasOwn(byModel, row.model)) continue;
    const cnt = Number(row.cnt || 0);
    if (row.status === 'completed') byModel[row.model].userGeneratedToday = cnt;
    else if (row.status === 'failed') byModel[row.model].userFailedToday = cnt;
  }

  const activeCounts = byModel[safeModel];
  return {
    model: safeModel,
    utcDay,
    userGeneratedToday: activeCounts.userGeneratedToday,
    globalGeneratedToday: activeCounts.globalGeneratedToday,
    userFailedToday: activeCounts.userFailedToday,
    globalFailedToday: activeCounts.globalFailedToday,
    byModel,
    enforced: false,
  };
}

/**
 * Detect actual image MIME type from magic-byte signature only (never trusts headers alone).
 */
export function detectVerifiedImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < MIN_VALID_IMAGE_BYTES) return null;
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/**
 * Validate binary image bytes against supported MIME allowlist and actual magic-byte signature.
 */
export function validatePhoenixImageBytes(buf, declaredMime = null) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    throw createHttpError(502, 'NO_IMAGE_RETURNED', `Empty image returned by ${PHOENIX_IMAGE_MODEL}.`);
  }
  if (buf.length < MIN_VALID_IMAGE_BYTES) {
    throw createHttpError(502, 'CORRUPTED_IMAGE_DATA', 'Returned image payload is truncated or corrupted.');
  }
  const normalizedDeclared = declaredMime
    ? String(declaredMime).toLowerCase().split(';')[0].trim().replace(/^image\/jpg$/, 'image/jpeg')
    : null;
  if (normalizedDeclared && !ALLOWED_PHOENIX_IMAGE_MIMES.has(normalizedDeclared)) {
    throw createHttpError(
      502,
      'UNSUPPORTED_IMAGE_MIME',
      `Unsupported image MIME type returned by ${PHOENIX_IMAGE_MODEL}.`
    );
  }
  const detectedMime = detectVerifiedImageMime(buf);
  if (!detectedMime) {
    throw createHttpError(
      502,
      'CORRUPTED_IMAGE_DATA',
      'Returned image bytes do not match a valid PNG, JPEG, or WebP signature.'
    );
  }
  if (normalizedDeclared && normalizedDeclared !== detectedMime) {
    throw createHttpError(
      502,
      'CORRUPTED_IMAGE_DATA',
      'Returned image signature does not match its declared Content-Type.'
    );
  }
  return { mimeType: detectedMime, byteLength: buf.length };
}

/**
 * Strictly validate and decode base64 image string returned in JSON responses.
 */
export function decodeAndValidateBase64Image(rawBase64) {
  if (typeof rawBase64 !== 'string') {
    throw createHttpError(502, 'NO_IMAGE_RETURNED', `No image was returned by ${PHOENIX_IMAGE_MODEL}.`);
  }
  const compact = rawBase64.replace(/\s+/g, '');
  if (!compact) {
    throw createHttpError(502, 'NO_IMAGE_RETURNED', `No image was returned by ${PHOENIX_IMAGE_MODEL}.`);
  }
  if (compact.length % 4 !== 0 || !STRICT_BASE64_RE.test(compact)) {
    throw createHttpError(502, 'INVALID_IMAGE_BASE64', 'Returned image base64 payload is malformed.');
  }
  const buf = Buffer.from(compact, 'base64');
  const { mimeType } = validatePhoenixImageBytes(buf, null);
  return { base64Image: compact, mimeType };
}

/**
 * Build a safe Phoenix REST API error preserving capacity/rate-limit distinctions.
 */
export function buildPhoenixImageError(res, errBody) {
  const firstError = Array.isArray(errBody?.errors) ? errBody.errors[0] : null;
  const rawMsg =
    firstError?.message || errBody?.error || res?.statusText || 'Cloudflare Workers AI error';
  const lower = String(rawMsg).toLowerCase();

  if (
    res.status === 503 ||
    lower.includes('capacity') ||
    lower.includes('overloaded') ||
    lower.includes('temporarily unavailable')
  ) {
    return createHttpError(
      503,
      'CLOUDFLARE_CAPACITY_ERROR',
      'Leonardo Phoenix 1.0 is temporarily at capacity on Cloudflare Workers AI. Please try again later.'
    );
  }

  return buildCloudflareImageError(res, errBody, PHOENIX_IMAGE_MODEL);
}

function raceWithAbort(promise, abortSignal) {
  if (!abortSignal) return promise;
  if (abortSignal.aborted) {
    const abortErr = new Error('Operation aborted.');
    abortErr.name = 'AbortError';
    return Promise.reject(abortErr);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const abortErr = new Error('Operation aborted.');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };
    abortSignal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (val) => {
        abortSignal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        abortSignal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Generate an image using Cloudflare Workers AI @cf/leonardo/phoenix-1.0.
 * Never falls back to FLUX or any paid provider.
 * Keeps timeout and parent abort listener active across BOTH fetch and full body consumption.
 */
export async function generatePhoenixImage({
  prompt,
  negativePrompt = '',
  seed = null,
  guidance = PHOENIX_DEFAULT_GUIDANCE,
  numSteps = PHOENIX_DEFAULT_NUM_STEPS,
  width = 1024,
  height = 1024,
  aspectRatio = '1:1',
  accountIdOverride = null,
  apiTokenOverride = null,
  fetchImpl = fetch,
  signal,
  timeoutMs = PHOENIX_IMAGE_TIMEOUT_MS,
} = {}) {
  const validated = validatePhoenixImageInput({
    prompt,
    negativePrompt,
    seed,
    guidance,
    numSteps,
    width,
    height,
    aspectRatio,
  });

  const { accountId, apiToken } = resolveCloudflareCredentials({
    accountIdOverride,
    apiTokenOverride,
  });
  if (!accountId || !apiToken) {
    throw createHttpError(
      503,
      'CLOUDFLARE_CREDENTIALS_MISSING',
      'Image Studio (Phoenix 1.0) is currently unavailable on this server because Cloudflare credentials are not configured.'
    );
  }

  const requestBody = {
    prompt: validated.prompt,
    width: validated.width,
    height: validated.height,
    num_steps: validated.numSteps,
    guidance: validated.guidance,
    ...(validated.negativePrompt ? { negative_prompt: validated.negativePrompt } : {}),
    ...(validated.seed !== null ? { seed: validated.seed } : {}),
  };

  const url = `${CLOUDFLARE_API_BASE}/${encodeURIComponent(accountId)}/ai/run/${PHOENIX_IMAGE_MODEL}`;
  const t0 = performance.now();

  const timeoutController = new AbortController();
  const onParentAbort = () => timeoutController.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) {
      throw createHttpError(499, 'REQUEST_ABORTED', 'Image generation was cancelled.');
    }
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const effectiveTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : PHOENIX_IMAGE_TIMEOUT_MS;
  const timer = setTimeout(() => timeoutController.abort(), effectiveTimeout);

  let base64Image = '';
  let mimeType = 'image/jpeg';

  try {
    let res;
    try {
      res = await raceWithAbort(
        fetchImpl(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiToken}`,
            'Content-Type': 'application/json',
          },
          signal: timeoutController.signal,
          body: JSON.stringify(requestBody),
        }),
        timeoutController.signal
      );
    } catch (err) {
      if (signal?.aborted) {
        throw createHttpError(499, 'REQUEST_ABORTED', 'Image generation was cancelled.');
      }
      if (err?.name === 'AbortError' || timeoutController.signal.aborted) {
        throw createHttpError(
          504,
          'PHOENIX_IMAGE_TIMEOUT',
          `Leonardo Phoenix 1.0 timed out after ${Math.round(effectiveTimeout / 1000)}s. Please try again.`
        );
      }
      throw createHttpError(
        502,
        'PHOENIX_NETWORK_ERROR',
        'Unable to reach Cloudflare Workers AI for Phoenix 1.0. Please try again.'
      );
    }

    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
    if (!res.ok) {
      const errBody = contentType.includes('application/json')
        ? await raceWithAbort(res.json(), timeoutController.signal).catch((e) => {
            if (e?.name === 'AbortError' || timeoutController.signal.aborted) throw e;
            return {};
          })
        : {
            error: await raceWithAbort(res.text(), timeoutController.signal).catch((e) => {
              if (e?.name === 'AbortError' || timeoutController.signal.aborted) throw e;
              return '';
            }),
          };
      throw buildPhoenixImageError(res, errBody);
    }

    if (contentType.startsWith('image/')) {
      const normalizedMime = contentType.split(';')[0].trim().replace(/^image\/jpg$/, 'image/jpeg');
      if (!ALLOWED_PHOENIX_IMAGE_MIMES.has(normalizedMime)) {
        throw createHttpError(
          502,
          'UNSUPPORTED_IMAGE_MIME',
          `Unsupported image MIME type returned by ${PHOENIX_IMAGE_MODEL}.`
        );
      }
      const arrayBuf = await raceWithAbort(res.arrayBuffer(), timeoutController.signal);
      const imgBuf = Buffer.from(arrayBuf || []);
      const verified = validatePhoenixImageBytes(imgBuf, normalizedMime);
      base64Image = imgBuf.toString('base64');
      mimeType = verified.mimeType;
    } else if (contentType.includes('application/json')) {
      let payload;
      try {
        payload = await raceWithAbort(res.json(), timeoutController.signal);
      } catch (e) {
        if (e?.name === 'AbortError' || timeoutController.signal.aborted) throw e;
        throw createHttpError(
          502,
          'MALFORMED_PROVIDER_JSON',
          `Malformed JSON response received from ${PHOENIX_IMAGE_MODEL}.`
        );
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw createHttpError(
          502,
          'MALFORMED_PROVIDER_JSON',
          `Unexpected JSON structure received from ${PHOENIX_IMAGE_MODEL}.`
        );
      }
      if (payload.success === false) {
        throw buildPhoenixImageError(
          { status: 400, statusText: 'Bad Request', headers: res.headers },
          payload
        );
      }
      const decoded = decodeAndValidateBase64Image(payload?.result?.image);
      base64Image = decoded.base64Image;
      mimeType = decoded.mimeType;
    } else {
      throw createHttpError(
        502,
        'UNEXPECTED_CONTENT_TYPE',
        `Unexpected response content type from ${PHOENIX_IMAGE_MODEL}.`
      );
    }
  } catch (err) {
    if (err?.status) throw err;
    if (signal?.aborted) {
      throw createHttpError(499, 'REQUEST_ABORTED', 'Image generation was cancelled.');
    }
    if (err?.name === 'AbortError' || timeoutController.signal.aborted) {
      throw createHttpError(
        504,
        'PHOENIX_IMAGE_TIMEOUT',
        `Leonardo Phoenix 1.0 timed out while reading the response after ${Math.round(effectiveTimeout / 1000)}s. Please try again.`
      );
    }
    throw createHttpError(
      502,
      'PHOENIX_NETWORK_ERROR',
      'Unable to complete response reading from Cloudflare Workers AI for Phoenix 1.0. Please try again.'
    );
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }

  const durationMs = Math.round(performance.now() - t0);
  return {
    dataUrl: `data:${mimeType};base64,${base64Image}`,
    mimeType,
    text: `Generated image with ${PHOENIX_IMAGE_MODEL}.`,
    model: PHOENIX_IMAGE_MODEL,
    prompt: validated.prompt,
    negativePrompt: validated.negativePrompt,
    seed: validated.seed,
    guidance: validated.guidance,
    numSteps: validated.numSteps,
    width: validated.width,
    height: validated.height,
    aspectRatio: validated.aspectRatio,
    durationMs,
  };
}
