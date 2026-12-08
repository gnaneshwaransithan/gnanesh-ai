import path from 'node:path';
import crypto from 'node:crypto';
import {
  ALLOWED_EXTENSIONS,
  EXTENSION_TO_LANGUAGE,
  MAX_FILE_SIZE_BYTES,
} from '../config/constants.js';

/**
 * Sanitize filename to prevent path traversal and unsafe characters.
 */
export function sanitizeFileName(rawName) {
  const base = path.basename(String(rawName || 'untitled.txt'));
  return base.replace(/[^\w.\-() ]+/g, '_').slice(0, 140) || 'untitled.txt';
}

/**
 * Detect programming language from file extension with basic content fallback.
 */
export function detectLanguage(fileName, content = '') {
  const ext = path.extname(fileName || '').toLowerCase();
  if (EXTENSION_TO_LANGUAGE[ext]) {
    return EXTENSION_TO_LANGUAGE[ext];
  }

  const trimmed = content.trim();
  if (trimmed.startsWith('<?php')) return 'php';
  if (trimmed.startsWith('<!DOCTYPE html') || trimmed.startsWith('<html')) return 'html';
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(trimmed);
      return 'json';
    } catch {
      // Not valid JSON
    }
  }
  if (/^(SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER)\b/im.test(trimmed)) return 'sql';
  if (/^def\s+\w+\(|^import\s+\w+|^from\s+\w+\s+import/m.test(trimmed)) return 'python';
  return 'plaintext';
}

/**
 * Validate an uploaded buffer as a safe, untrusted text source file.
 */
export function validateUploadedFile(file) {
  const safeName = sanitizeFileName(file.originalname);
  const ext = path.extname(safeName).toLowerCase();

  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      error: `Unsupported file type "${ext || 'unknown'}" for ${safeName}.`,
    };
  }

  if (file.size > MAX_FILE_SIZE_BYTES) {
    return {
      ok: false,
      error: `File ${safeName} exceeds the 512 KB limit.`,
    };
  }

  // Reject binary files containing null bytes
  if (file.buffer.includes(0)) {
    return {
      ok: false,
      error: `File ${safeName} appears to contain binary data and was rejected.`,
    };
  }

  const content = file.buffer.toString('utf8');
  return {
    ok: true,
    file: {
      id: crypto.randomUUID(),
      name: safeName,
      language: detectLanguage(safeName, content),
      content,
      size: Buffer.byteLength(content, 'utf8'),
    },
  };
}
