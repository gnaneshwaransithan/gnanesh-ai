import path from 'node:path';
import crypto from 'node:crypto';
import db from '../database/db.js';
import { GENERATED_IMAGES_DIR } from '../services/imageService.js';
import {
  markUploadImageActive,
  unmarkUploadImageActive,
} from '../services/imageCleanupService.js';
import {
  CLOUDFLARE_IMAGE_MODEL,
  generateCloudflareImage,
  validateCloudflareImageInput,
} from '../services/cloudflareImageService.js';
import {
  PHOENIX_IMAGE_MODEL,
  generatePhoenixImage,
  getPhoenixUsageTelemetry,
  recordPhoenixUsageEvent,
  validatePhoenixImageInput,
} from '../services/phoenixImageService.js';
import { directPhoenixPrompt } from '../services/phoenixPromptDirectorService.js';

export const ALLOWED_IMAGE_STUDIO_MODELS = Object.freeze([
  PHOENIX_IMAGE_MODEL,
  CLOUDFLARE_IMAGE_MODEL,
]);
const ALLOWED_IMAGE_STUDIO_MODEL_SET = new Set(ALLOWED_IMAGE_STUDIO_MODELS);
export const FLUX_MIN_STEPS = 1;
export const FLUX_MAX_STEPS = 8;
export const FLUX_DEFAULT_STEPS = 4;

function createImageHttpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

/**
 * Resolve requested model strictly against the two allowlisted Image Studio models.
 * Defaults to Leonardo Phoenix 1.0 when omitted/empty.
 */
export function resolveImageStudioModel(rawModel) {
  if (rawModel === null || rawModel === undefined) return PHOENIX_IMAGE_MODEL;
  if (typeof rawModel !== 'string') {
    throw createImageHttpError(
      400,
      'UNSUPPORTED_IMAGE_MODEL',
      `Unsupported image model. Allowed models: ${ALLOWED_IMAGE_STUDIO_MODELS.join(', ')}.`
    );
  }
  const trimmed = rawModel.trim();
  if (!trimmed) return PHOENIX_IMAGE_MODEL;
  if (!ALLOWED_IMAGE_STUDIO_MODEL_SET.has(trimmed)) {
    throw createImageHttpError(
      400,
      'UNSUPPORTED_IMAGE_MODEL',
      `Unsupported image model "${trimmed}". Allowed models: ${ALLOWED_IMAGE_STUDIO_MODELS.join(', ')}.`
    );
  }
  return trimmed;
}

/**
 * Validate FLUX.1-schnell parameters independently from Phoenix.
 * Rejects unsupported Phoenix-only parameters and reference images cleanly with HTTP 400.
 */
export function validateFluxImageStudioInput({
  prompt,
  steps = undefined,
  negativePrompt = undefined,
  seed = undefined,
  guidance = undefined,
  referenceImage = null,
} = {}) {
  const { prompt: cleanPrompt } = validateCloudflareImageInput({
    prompt,
    referenceImage,
  });

  if (referenceImage) {
    throw createImageHttpError(
      400,
      'CLOUDFLARE_REFERENCE_IMAGE_UNSUPPORTED',
      `${CLOUDFLARE_IMAGE_MODEL} in Image Studio supports text-to-image generation only. Remove the reference image to generate.`
    );
  }

  const hasNonEmptyString = (val) =>
    val !== null && val !== undefined && (typeof val !== 'string' || val.trim() !== '');

  if (hasNonEmptyString(negativePrompt)) {
    throw createImageHttpError(
      400,
      'UNSUPPORTED_FLUX_PARAMETER',
      `negativePrompt is not supported by ${CLOUDFLARE_IMAGE_MODEL}.`
    );
  }
  if (hasNonEmptyString(seed)) {
    throw createImageHttpError(
      400,
      'UNSUPPORTED_FLUX_PARAMETER',
      `seed is not supported by ${CLOUDFLARE_IMAGE_MODEL}.`
    );
  }
  if (hasNonEmptyString(guidance)) {
    throw createImageHttpError(
      400,
      'UNSUPPORTED_FLUX_PARAMETER',
      `guidance is not supported by ${CLOUDFLARE_IMAGE_MODEL}.`
    );
  }

  let parsedSteps = FLUX_DEFAULT_STEPS;
  if (steps !== null && steps !== undefined && String(steps).trim() !== '') {
    const s = Number(steps);
    if (!Number.isInteger(s) || s < FLUX_MIN_STEPS || s > FLUX_MAX_STEPS) {
      throw createImageHttpError(
        400,
        'INVALID_NUM_STEPS',
        `steps for ${CLOUDFLARE_IMAGE_MODEL} must be an integer between ${FLUX_MIN_STEPS} and ${FLUX_MAX_STEPS}.`
      );
    }
    parsedSteps = s;
  }

  return { prompt: cleanPrompt, steps: parsedSteps };
}
import { readCategoryFile, storeCategoryFile } from '../services/objectStorageService.js';

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp']);

function matchesImageMagicBytes(buf, mime) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  if (mime === 'image/png') {
    return (
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
    );
  }
  if (mime === 'image/jpeg' || mime === 'image/jpg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === 'image/webp') {
    return (
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

export async function uploadChatImage(req, res, next) {
  try {
    const file = req.file;
    if (!file) {
      return res.status(400).json({ error: 'No image file was uploaded.' });
    }
    if (!ALLOWED_IMAGE_MIMES.has(file.mimetype)) {
      return res.status(400).json({ error: 'Only PNG, JPG, and WebP images are supported.' });
    }
    if (!matchesImageMagicBytes(file.buffer, file.mimetype)) {
      return res.status(400).json({ error: 'Uploaded file contents do not match a valid PNG, JPG, or WebP image.' });
    }

    const ext =
      file.mimetype === 'image/png' ? 'png' : file.mimetype === 'image/webp' ? 'webp' : 'jpg';
    const filename = `upload-${crypto.randomUUID()}.${ext}`;
    markUploadImageActive(filename);
    try {
      await storeCategoryFile({
        category: 'generated-images',
        filename,
        buffer: file.buffer,
        contentType: file.mimetype,
        maxBytes: 4 * 1024 * 1024,
        localDir: GENERATED_IMAGES_DIR,
        ownerUserId: req.user.id,
      });

      await db.execute(
        `INSERT INTO generated_images (filename, user_id, mime_type, created_at)
         VALUES (?, ?, ?, ?)`,
        [filename, req.user.id, file.mimetype, new Date().toISOString()]
      );
    } finally {
      unmarkUploadImageActive(filename);
    }

    return res.json({
      image: {
        id: crypto.randomUUID(),
        name: path.basename(file.originalname || filename),
        type: 'uploaded-image',
        filename,
        url: `/api/images/${filename}`,
        mimeType: file.mimetype,
      },
    });
  } catch (err) {
    return next(err);
  }
}

export async function serveGeneratedImage(req, res, next) {
  try {
    const safeName = path.basename(String(req.params.filename || ''));
    if (!safeName || !/^[a-zA-Z0-9._-]+$/.test(safeName)) {
      return res.status(400).json({ error: 'Invalid image filename.' });
    }

    const record = await db.queryOne(
      'SELECT filename, user_id, mime_type FROM generated_images WHERE filename = ?',
      [safeName]
    );
    if (!record || record.user_id !== req.user.id) {
      return res.status(404).json({ error: 'Image not found.' });
    }

    const stored = await readCategoryFile({
      category: 'generated-images',
      filename: safeName,
      localDir: GENERATED_IMAGES_DIR,
      ownerUserId: req.user.id,
    });
    if (!stored?.buffer) {
      return res.status(404).json({ error: 'Image not found.' });
    }

    res.setHeader(
      'Content-Type',
      record.mime_type ||
        (safeName.endsWith('.png')
          ? 'image/png'
          : safeName.endsWith('.webp')
            ? 'image/webp'
            : 'image/jpeg')
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(stored.buffer);
  } catch (err) {
    return next(err);
  }
}

/**
 * Return non-blocking UTC usage telemetry for Image Studio (model-aware, no quota enforcement).
 */
export async function getPhoenixUsageHandler(req, res, next) {
  try {
    const requestedModel = req.query?.model
      ? resolveImageStudioModel(req.query.model)
      : PHOENIX_IMAGE_MODEL;
    const usage = await getPhoenixUsageTelemetry(req.user.id, { model: requestedModel });
    return res.json({ usage });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({
        error: err.message,
        code: err.code || 'IMAGE_USAGE_ERROR',
      });
    }
    return next(err);
  }
}

/**
 * Generate an image for Image Studio with strict manual server-side model dispatch:
 *   - @cf/leonardo/phoenix-1.0           -> generatePhoenixImage()
 *   - @cf/black-forest-labs/flux-1-schnell -> generateCloudflareImage()
 * Never falls back between models, never adds paid providers, and enforces no app-level daily quota.
 * Requests remain subject to auth, viewer RBAC, CSRF, rate limits, concurrency limits, and Cloudflare's actual limits.
 * Does NOT alter Chat's direct FLUX service path.
 */
export function createGeneratePhoenixImageHandler({
  validateFn = validatePhoenixImageInput,
  validateFluxFn = validateFluxImageStudioInput,
  directFn = directPhoenixPrompt,
  generateFn = generatePhoenixImage,
  generateFluxFn = generateCloudflareImage,
  recordUsageFn = recordPhoenixUsageEvent,
} = {}) {
  return async function generatePhoenixImageHandlerImpl(req, res, next) {
    let generationSucceeded = false;
    let selectedModel = PHOENIX_IMAGE_MODEL;
    let modelResolved = false;
    try {
      const body = req.body || {};
      selectedModel = resolveImageStudioModel(body.model);
      modelResolved = true;

      const abortController = new AbortController();
      if (typeof res.on === 'function') {
        res.on('close', () => {
          if (!res.writableEnded) abortController.abort();
        });
      }

      if (selectedModel === CLOUDFLARE_IMAGE_MODEL) {
        const validatedFlux = validateFluxFn({
          prompt: body.prompt,
          steps: body.steps ?? body.numSteps ?? body.num_steps ?? undefined,
          negativePrompt: body.negativePrompt ?? body.negative_prompt ?? undefined,
          seed: body.seed ?? undefined,
          guidance: body.guidance ?? undefined,
          referenceImage: req.file || null,
        });

        const directed = directFn({
          prompt: validatedFlux.prompt,
          negativePrompt: '',
          stylePreset: body.stylePreset || '',
          aspectRatio: '1:1',
        });

        const result = await generateFluxFn({
          prompt: directed.enhancedPrompt,
          steps: validatedFlux.steps,
          signal: abortController.signal,
        });

        generationSucceeded = true;

        Promise.resolve(
          recordUsageFn({
            userId: req.user?.id,
            model: CLOUDFLARE_IMAGE_MODEL,
            status: 'completed',
            errorCode: null,
          })
        ).catch(() => {});

        return res.json({
          image: {
            dataUrl: result.dataUrl,
            mimeType: result.mimeType,
            text: result.text,
            model: result.model || CLOUDFLARE_IMAGE_MODEL,
            prompt: directed.originalPrompt,
            enhancedPrompt: directed.enhancedPrompt,
            negativePrompt: null,
            promptEnhanced: directed.enhanced,
            directorModel: directed.directorModel,
            languageHint: directed.languageHint,
            safeguardsApplied: directed.safeguardsApplied,
            settings: {
              steps: validatedFlux.steps,
            },
            durationMs: result.durationMs,
            usedReferenceImage: false,
          },
        });
      }

      // Default / explicit Leonardo Phoenix 1.0 path
      const validated = validateFn({
        prompt: body.prompt,
        negativePrompt: body.negativePrompt ?? body.negative_prompt ?? '',
        seed: body.seed ?? null,
        guidance: body.guidance ?? undefined,
        numSteps: body.numSteps ?? body.num_steps ?? body.steps ?? undefined,
        width: body.width ?? null,
        height: body.height ?? null,
        aspectRatio: body.aspectRatio ?? '1:1',
        requestedModel: selectedModel,
        referenceImage: req.file || null,
      });

      const directed = directFn({
        prompt: validated.prompt,
        negativePrompt: validated.negativePrompt,
        stylePreset: body.stylePreset || '',
        aspectRatio: validated.aspectRatio,
      });

      const result = await generateFn({
        prompt: directed.enhancedPrompt,
        negativePrompt: directed.negativePrompt,
        seed: validated.seed,
        guidance: validated.guidance,
        numSteps: validated.numSteps,
        width: validated.width,
        height: validated.height,
        aspectRatio: validated.aspectRatio,
        signal: abortController.signal,
      });

      generationSucceeded = true;

      // Non-blocking usage telemetry only (never rejects or fails a completed generation)
      Promise.resolve(
        recordUsageFn({
          userId: req.user?.id,
          model: PHOENIX_IMAGE_MODEL,
          status: 'completed',
          errorCode: null,
        })
      ).catch(() => {});

      return res.json({
        image: {
          dataUrl: result.dataUrl,
          mimeType: result.mimeType,
          text: result.text,
          model: result.model || PHOENIX_IMAGE_MODEL,
          prompt: directed.originalPrompt,
          enhancedPrompt: directed.enhancedPrompt,
          negativePrompt: directed.negativePrompt,
          promptEnhanced: directed.enhanced,
          directorModel: directed.directorModel,
          languageHint: directed.languageHint,
          safeguardsApplied: directed.safeguardsApplied,
          settings: {
            width: result.width,
            height: result.height,
            aspectRatio: result.aspectRatio,
            numSteps: result.numSteps,
            guidance: result.guidance,
            seed: result.seed,
          },
          durationMs: result.durationMs,
          usedReferenceImage: false,
        },
      });
    } catch (err) {
      if (!generationSucceeded && modelResolved && req.user?.id) {
        Promise.resolve(
          recordUsageFn({
            userId: req.user.id,
            model: selectedModel,
            status: 'failed',
            errorCode: err?.code || (err?.name === 'AbortError' ? 'REQUEST_ABORTED' : 'GENERATION_FAILED'),
          })
        ).catch(() => {});
      }
      if (err?.name === 'AbortError') {
        return res.status(499).json({
          error: 'Image generation was cancelled.',
          code: 'REQUEST_ABORTED',
          requiresBilling: false,
          retryAfterSeconds: null,
        });
      }
      if (err.status) {
        return res.status(err.status).json({
          error: err.message,
          code: err.code || (selectedModel === CLOUDFLARE_IMAGE_MODEL ? 'CLOUDFLARE_IMAGE_ERROR' : 'PHOENIX_IMAGE_ERROR'),
          requiresBilling: Boolean(err.requiresBilling),
          retryAfterSeconds: err.retryAfterSeconds ?? null,
        });
      }
      return next(err);
    }
  };
}

export const generatePhoenixImageHandler = createGeneratePhoenixImageHandler();
export const generateCloudflareImageHandler = generatePhoenixImageHandler;
