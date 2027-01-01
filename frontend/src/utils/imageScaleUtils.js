/**
 * Compute uniform upscale dimensions that preserve aspect ratio while capping
 * the largest edge at `maxDim`.
 */
export function computeUniformUpscaleSize(width, height, maxDim = 2048, factor = 2) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { width: 0, height: 0, scale: 1, capped: true };
  }
  const longest = Math.max(w, h);
  const maxScale = maxDim / longest;
  const scale = Math.min(factor, maxScale);
  if (scale <= 1) {
    return { width: Math.round(w), height: Math.round(h), scale: 1, capped: true };
  }
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
    scale,
    capped: scale < factor,
  };
}
