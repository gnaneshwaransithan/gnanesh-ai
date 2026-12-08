import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { GENERATED_IMAGES_DIR } from '../services/imageService.js';

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp']);

export function uploadChatImage(req, res) {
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
}

export function serveGeneratedImage(req, res) {
  const safeName = path.basename(String(req.params.filename || ''));
  if (!safeName || !/^[a-zA-Z0-9._-]+$/.test(safeName)) {
    return res.status(400).json({ error: 'Invalid image filename.' });
  }

  const filePath = path.join(GENERATED_IMAGES_DIR, safeName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Image not found.' });
  }

  return res.sendFile(filePath);
}
