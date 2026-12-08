import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const GENERATED_IMAGES_DIR = path.resolve(__dirname, '../data/generated-images');

fs.mkdirSync(GENERATED_IMAGES_DIR, { recursive: true });

/**
 * Check if a local Automatic1111 / Forge / Draw Things HTTP API is running.
 */
export async function checkLocalSdHealth(localSdUrl = 'http://127.0.0.1:7860') {
  const baseUrl = localSdUrl.replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(`${baseUrl}/sdapi/v1/sd-models`, { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Generate an image using either a local Stable Diffusion / Draw Things API (if running)
 * or the free zero-API-key Pollinations.ai image endpoint.
 * Saves the image locally under backend/data/generated-images/ and returns metadata.
 */
export async function generateImage({
  prompt,
  width = 1024,
  height = 1024,
  referenceImageBase64 = null,
  imageProvider = 'auto',
  localSdUrl = 'http://127.0.0.1:7860',
  signal,
}) {
  const useLocalSd =
    imageProvider === 'local-sd' ||
    (imageProvider === 'auto' && (await checkLocalSdAvailableCached(localSdUrl)));

  if (useLocalSd) {
    return generateWithLocalSd({
      prompt,
      width,
      height,
      referenceImageBase64,
      localSdUrl,
      signal,
    });
  }

  if (imageProvider === 'local-sd') {
    const err = new Error(
      `Local Stable Diffusion API is not reachable at ${localSdUrl}. Start Draw Things / Automatic1111 API server on port 7860 or switch Image Provider to Auto.`
    );
    err.status = 502;
    throw err;
  }

  return generateWithPollinations({
    prompt,
    width,
    height,
    hadReferenceImage: Boolean(referenceImageBase64),
    signal,
  });
}

let cachedSdCheck = { url: '', ok: false, ts: 0 };
async function checkLocalSdAvailableCached(localSdUrl) {
  const now = Date.now();
  if (cachedSdCheck.url === localSdUrl && now - cachedSdCheck.ts < 15000) {
    return cachedSdCheck.ok;
  }
  const ok = await checkLocalSdHealth(localSdUrl);
  cachedSdCheck = { url: localSdUrl, ok, ts: now };
  return ok;
}

async function generateWithLocalSd({
  prompt,
  width,
  height,
  referenceImageBase64,
  localSdUrl,
  signal,
}) {
  const baseUrl = localSdUrl.replace(/\/+$/, '');
  const isEdit = Boolean(referenceImageBase64);
  const endpoint = isEdit ? `${baseUrl}/sdapi/v1/img2img` : `${baseUrl}/sdapi/v1/txt2img`;

  const body = {
    prompt,
    negative_prompt: 'blurry, low quality, distorted, watermark, text artifacts',
    width,
    height,
    steps: 20,
    cfg_scale: 7,
  };

  if (isEdit) {
    body.init_images = [referenceImageBase64];
    body.denoising_strength = 0.65;
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Local Stable Diffusion error (${res.status}): ${errText || res.statusText}`);
  }

  const data = await res.json();
  const base64Img = data.images?.[0];
  if (!base64Img) {
    throw new Error('Local Stable Diffusion returned no image data.');
  }

  const cleanBase64 = base64Img.replace(/^data:image\/\w+;base64,/, '');
  const filename = `${crypto.randomUUID()}.png`;
  const filePath = path.join(GENERATED_IMAGES_DIR, filename);
  fs.writeFileSync(filePath, Buffer.from(cleanBase64, 'base64'));

  return {
    filename,
    url: `/api/images/${filename}`,
    prompt,
    width,
    height,
    provider: 'local-sd',
    edited: isEdit,
  };
}

async function generateWithPollinations({
  prompt,
  width,
  height,
  hadReferenceImage,
  signal,
}) {
  const seed = Math.floor(Math.random() * 1000000);
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(
    prompt
  )}?width=${width}&height=${height}&nologo=true&seed=${seed}`;

  const res = await fetch(url, { signal });
  if (!res.ok) {
    const err = new Error(
      res.status === 402
        ? 'No local image-generation server is running at 127.0.0.1:7860, and the free Pollinations fallback returned HTTP 402 (quota/payment required). Start Draw Things (free on Mac App Store) with API Server enabled on port 7860 for unlimited local AI image generation.'
        : `Image generation failed (HTTP ${res.status}). Please try again.`
    );
    err.status = 502;
    throw err;
  }

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.startsWith('image/')) {
    throw new Error('Image service did not return a valid image.');
  }

  const ext = contentType.includes('png') ? 'png' : 'jpg';
  const filename = `${crypto.randomUUID()}.${ext}`;
  const filePath = path.join(GENERATED_IMAGES_DIR, filename);
  const arrayBuffer = await res.arrayBuffer();
  fs.writeFileSync(filePath, Buffer.from(arrayBuffer));

  return {
    filename,
    url: `/api/images/${filename}`,
    prompt,
    width,
    height,
    provider: 'pollinations',
    edited: false,
    note: hadReferenceImage
      ? 'Generated a prompt-guided variation. For pixel-level img2img editing, run a local Stable Diffusion / Draw Things API server at 127.0.0.1:7860.'
      : null,
  };
}
