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
import { directImagePrompt } from '../services/imagePromptDirectorService.js';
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
 * Generate an image using Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell).
 * Does not persist generated images in the database.
 */
export async function generateCloudflareImageHandler(req, res, next) {
  try {
    const prompt = req.body?.prompt;
    const referenceImage = req.file || null;

    // Validate prompt & reference image upfront before calling Gemini or Cloudflare
    const validated = validateCloudflareImageInput({ prompt, referenceImage });

    const directed = await directImagePrompt({ prompt: validated.prompt });

    const result = await generateCloudflareImage({
      prompt: directed.enhancedPrompt,
      referenceImage,
    });

    return res.json({
      image: {
        dataUrl: result.dataUrl,
        mimeType: result.mimeType,
        text: result.text,
        model: result.model || CLOUDFLARE_IMAGE_MODEL,
        prompt: directed.originalPrompt,
        enhancedPrompt: directed.enhancedPrompt,
        promptEnhanced: directed.enhanced,
        directorModel: directed.directorModel,
        usedReferenceImage: result.usedReferenceImage,
      },
    });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({
        error: err.message,
        code: err.code || 'CLOUDFLARE_IMAGE_ERROR',
        requiresBilling: Boolean(err.requiresBilling),
        retryAfterSeconds: err.retryAfterSeconds ?? null,
      });
    }
    return next(err);
  }
}
