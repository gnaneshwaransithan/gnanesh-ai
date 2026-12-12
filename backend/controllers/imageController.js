import fs from 'node:fs';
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

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp']);

export async function uploadChatImage(req, res, next) {
  try {
    const file = req.file;
    if (!file) {
      return res.status(400).json({ error: 'No image file was uploaded.' });
    }
    if (!ALLOWED_IMAGE_MIMES.has(file.mimetype)) {
      return res.status(400).json({ error: 'Only PNG, JPG, and WebP images are supported.' });
    }

    const ext =
      file.mimetype === 'image/png' ? 'png' : file.mimetype === 'image/webp' ? 'webp' : 'jpg';
    const filename = `upload-${crypto.randomUUID()}.${ext}`;
    const filePath = path.join(GENERATED_IMAGES_DIR, filename);
    markUploadImageActive(filename);
    try {
      await fs.promises.writeFile(filePath, file.buffer);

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
      'SELECT filename, user_id FROM generated_images WHERE filename = ?',
      [safeName]
    );
    if (!record || record.user_id !== req.user.id) {
      return res.status(404).json({ error: 'Image not found.' });
    }

    const filePath = path.join(GENERATED_IMAGES_DIR, safeName);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Image not found.' });
    }

    return res.sendFile(filePath);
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
