import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import db from '../database/db.js';
import { GENERATED_IMAGES_DIR } from '../services/imageService.js';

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
    fs.writeFileSync(filePath, file.buffer);

    await db.execute(
      `INSERT INTO generated_images (filename, user_id, mime_type, created_at)
       VALUES (?, ?, ?, ?)`,
      [filename, req.user.id, file.mimetype, new Date().toISOString()]
    );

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
