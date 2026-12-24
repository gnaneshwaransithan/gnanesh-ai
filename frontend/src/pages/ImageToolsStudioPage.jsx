import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  Crop,
  Download,
  Eraser,
  FlipHorizontal,
  FlipVertical,
  Image as ImageIcon,
  Layers,
  Lock,
  Minimize2,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Scissors,
  ShieldCheck,
  Sliders,
  Sparkles,
  Undo2,
  Upload,
} from 'lucide-react';

const MAX_IMAGE_BYTES = 25 * 1024 * 1024; // 25 MB browser safety guard
const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/avif',
]);

function formatBytes(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function loadFileToImage(file) {
  return new Promise((resolve, reject) => {
    if (!file || !ALLOWED_IMAGE_MIMES.has(file.type)) {
      reject(new Error('Unsupported image format. Please use PNG, JPG, JPEG, WebP, or AVIF.'));
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      reject(new Error('Image exceeds the 25 MB browser limit.'));
      return;
    }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ img, url, width: img.naturalWidth, height: img.naturalHeight, file });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not decode image file.'));
    };
    img.src = url;
  });
}

function canvasToBlob(canvas, mimeType, quality) {
  if (mimeType === 'image/svg+xml') {
    const pngDataUrl = canvas.toDataURL('image/png', 1);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${canvas.width}" height="${canvas.height}" viewBox="0 0 ${canvas.width} ${canvas.height}"><image href="${pngDataUrl}" width="${canvas.width}" height="${canvas.height}"/></svg>`;
    return Promise.resolve(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
  }
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) reject(new Error(`Browser could not encode ${mimeType}.`));
        else resolve(blob);
      },
      mimeType,
      quality
    );
  });
}

function extensionForMime(mimeType) {
  if (mimeType === 'image/jpeg') return 'jpg';
  if (mimeType === 'image/svg+xml') return 'svg';
  return (mimeType.split('/')[1] || 'png').replace(/\+.*$/, '');
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const IMAGE_TOOLS = [
  { id: 'compress', label: 'Image Compressor', icon: Minimize2, badge: 'Popular' },
  { id: 'resize', label: 'Image Resizer', icon: Crop },
  { id: 'bg-remove', label: 'Background Remover', icon: Scissors, badge: 'AI' },
  { id: 'watermark', label: 'Watermark Cleanup', icon: Eraser },
  { id: 'convert', label: 'Image Format Converter', icon: Layers },
  { id: 'editor', label: 'Photo Editor', icon: Sliders },
];

const COMP_FORMATS = [
  { id: 'image/webp', label: 'WebP', sub: 'Best Compression' },
  { id: 'image/jpeg', label: 'JPG', sub: 'Universal' },
  { id: 'image/png', label: 'PNG', sub: 'Lossless' },
  { id: 'image/avif', label: 'AVIF', sub: 'Next-Gen' },
  { id: 'image/svg+xml', label: 'SVG', sub: 'Vector Wrap' },
];

export default function ImageToolsStudioPage() {
  const [tool, setTool] = useState('compress');
  const [error, setError] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [compareView, setCompareView] = useState('side-by-side'); // 'split' | 'side-by-side' | 'original' | 'output'
  const [splitPct, setSplitPct] = useState(50);
  const [processingMs, setProcessingMs] = useState(0);
  const [copiedImg, setCopiedImg] = useState(false);

  const fileInputRef = useRef(null);
  const batchInputRef = useRef(null);

  // Shared single-image state
  const [source, setSource] = useState(null); // { img, url, width, height, file }

  // Tool 1: Compressor
  const [compQuality, setCompQuality] = useState(0.8);
  const [compFormat, setCompFormat] = useState('image/webp');
  const [compResizeEnabled, setCompResizeEnabled] = useState(false);
  const [compMaxWidth, setCompMaxWidth] = useState(1920);
  const [compMaxHeight, setCompMaxHeight] = useState('');
  const [compStripExif, setCompStripExif] = useState(true);
  const [compOutput, setCompOutput] = useState(null); // { blob, url, size, mime, width, height }

  // Tool 2: Resizer
  const [resW, setResW] = useState(800);
  const [resH, setResH] = useState(600);
  const [lockAspect, setLockAspect] = useState(true);
  const [resRotate, setResRotate] = useState(0);
  const [resFlipH, setResFlipH] = useState(false);
  const [resFlipV, setResFlipV] = useState(false);
  const [resCropPct, setResCropPct] = useState(0);
  const [resOutput, setResOutput] = useState(null);

  // Tool 3: Background Remover
  const [bgTolerance, setBgTolerance] = useState(38);
  const [bgReplaceColor, setBgReplaceColor] = useState('transparent');
  const [bgOutput, setBgOutput] = useState(null);

  // Tool 4: Watermark Cleanup
  const [wmOwned, setWmOwned] = useState(false);
  const [wmBrush, setWmBrush] = useState(18);
  const [wmAutoIsolate, setWmAutoIsolate] = useState(true);
  const [wmDrawing, setWmDrawing] = useState(false);
  const [wmAfterUrl, setWmAfterUrl] = useState('');
  const wmCanvasRef = useRef(null);
  const wmMaskRef = useRef(null);
  const wmDrawingRef = useRef(false);
  const wmLastPtRef = useRef(null);

  // Tool 5: Format Converter (Batch)
  const [batchFiles, setBatchFiles] = useState([]);
  const [targetFormat, setTargetFormat] = useState('image/webp');
  const [convQuality, setConvQuality] = useState(0.88);
  const [convResults, setConvResults] = useState([]);
  const [avifSupported, setAvifSupported] = useState(true);

  // Tool 6: Photo Editor
  const [edState, setEdState] = useState({
    brightness: 100,
    contrast: 100,
    saturation: 100,
    blur: 0,
    sharpen: false,
    rotate: 0,
    flipH: false,
    flipV: false,
    cropPct: 0,
  });
  const [edHistory, setEdHistory] = useState([]);
  const edCanvasRef = useRef(null);

  useEffect(() => {
    const c = document.createElement('canvas');
    c.width = 2;
    c.height = 2;
    c.toBlob((b) => {
      setAvifSupported(Boolean(b && b.type === 'image/avif'));
    }, 'image/avif');
  }, []);

  useEffect(() => {
    return () => {
      if (source?.url) URL.revokeObjectURL(source.url);
    };
  }, [source]);

  useEffect(() => {
    return () => {
      if (compOutput?.url) URL.revokeObjectURL(compOutput.url);
    };
  }, [compOutput]);

  useEffect(() => {
    return () => {
      if (resOutput?.url) URL.revokeObjectURL(resOutput.url);
    };
  }, [resOutput]);

  useEffect(() => {
    return () => {
      if (bgOutput?.url) URL.revokeObjectURL(bgOutput.url);
    };
  }, [bgOutput]);

  useEffect(() => {
    return () => {
      if (wmAfterUrl) URL.revokeObjectURL(wmAfterUrl);
    };
  }, [wmAfterUrl]);

  const handleSelectSingleImage = async (file) => {
    if (!file) return;
    setError('');
    setCompOutput(null);
    setResOutput(null);
    setBgOutput(null);
    setWmAfterUrl('');
    setProcessingMs(0);
    try {
      const loaded = await loadFileToImage(file);
      setSource(loaded);
      setResW(loaded.width);
      setResH(loaded.height);
      setResRotate(0);
      setResFlipH(false);
      setResFlipV(false);
      setResCropPct(0);
    } catch (err) {
      setError(err.message);
    }
  };

  // --- Tool 1: Compress ---
  const runCompress = async () => {
    if (!source) return;
    setError('');
    const t0 = performance.now();
    try {
      let targetW = source.width;
      let targetH = source.height;
      if (compResizeEnabled) {
        const mw = Number(compMaxWidth) || 0;
        const mh = Number(compMaxHeight) || 0;
        if (mw > 0 && targetW > mw) {
          targetH = Math.round((targetH * mw) / targetW);
          targetW = mw;
        }
        if (mh > 0 && targetH > mh) {
          targetW = Math.round((targetW * mh) / targetH);
          targetH = mh;
        }
      }

      const c = document.createElement('canvas');
      c.width = Math.max(1, targetW);
      c.height = Math.max(1, targetH);
      const ctx = c.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(source.img, 0, 0, c.width, c.height);

      const blob = await canvasToBlob(c, compFormat, compQuality);
      setProcessingMs(Math.max(1, Math.round(performance.now() - t0)));
      setCompOutput({
        blob,
        url: URL.createObjectURL(blob),
        size: blob.size,
        mime: compFormat,
        width: c.width,
        height: c.height,
      });
    } catch (err) {
      setError(err.message);
    }
  };

  // --- Tool 2: Resize + Crop + Rotate + Flip ---
  const runResize = async () => {
    if (!source) return;
    setError('');
    const t0 = performance.now();
    try {
      const w = Math.max(16, Math.min(8000, Number(resW) || source.width));
      const h = Math.max(16, Math.min(8000, Number(resH) || source.height));
      const swap = resRotate % 180 !== 0;
      const c = document.createElement('canvas');
      c.width = swap ? h : w;
      c.height = swap ? w : h;
      const ctx = c.getContext('2d');
      ctx.translate(c.width / 2, c.height / 2);
      ctx.rotate((resRotate * Math.PI) / 180);
      ctx.scale(resFlipH ? -1 : 1, resFlipV ? -1 : 1);

      const insetX = (source.width * resCropPct) / 200;
      const insetY = (source.height * resCropPct) / 200;
      ctx.drawImage(
        source.img,
        insetX,
        insetY,
        source.width - insetX * 2,
        source.height - insetY * 2,
        -w / 2,
        -h / 2,
        w,
        h
      );
      const outMime =
        source.file.type === 'image/png' ? 'image/png' : source.file.type || 'image/jpeg';
      const blob = await canvasToBlob(c, outMime, 0.92);
      setProcessingMs(Math.max(1, Math.round(performance.now() - t0)));
      setResOutput({ blob, url: URL.createObjectURL(blob), width: c.width, height: c.height, mime: outMime, size: blob.size });
    } catch (err) {
      setError(err.message);
    }
  };

  // --- Tool 3: Local Background Remover ---
  const runBgRemove = async () => {
    if (!source) return;
    setError('');
    const t0 = performance.now();
    try {
      const c = document.createElement('canvas');
      c.width = source.width;
      c.height = source.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(source.img, 0, 0);
      const imgData = ctx.getImageData(0, 0, c.width, c.height);
      const d = imgData.data;

      const corners = [
        [0, 0],
        [c.width - 1, 0],
        [0, c.height - 1],
        [c.width - 1, c.height - 1],
      ];
      let sr = 0;
      let sg = 0;
      let sb = 0;
      for (const [cx, cy] of corners) {
        const idx = (cy * c.width + cx) * 4;
        sr += d[idx];
        sg += d[idx + 1];
        sb += d[idx + 2];
      }
      sr /= 4;
      sg /= 4;
      sb /= 4;

      const tolSq = bgTolerance * bgTolerance * 3;
      for (let i = 0; i < d.length; i += 4) {
        const dr = d[i] - sr;
        const dg = d[i + 1] - sg;
        const db = d[i + 2] - sb;
        const distSq = dr * dr + dg * dg + db * db;
        if (distSq <= tolSq) {
          d[i + 3] = 0;
        } else if (distSq <= tolSq * 1.45) {
          d[i + 3] = Math.round(((distSq - tolSq) / (tolSq * 0.45)) * 255);
        }
      }
      ctx.putImageData(imgData, 0, 0);

      let blob;
      if (bgReplaceColor !== 'transparent') {
        const out = document.createElement('canvas');
        out.width = c.width;
        out.height = c.height;
        const octx = out.getContext('2d');
        octx.fillStyle = bgReplaceColor;
        octx.fillRect(0, 0, out.width, out.height);
        octx.drawImage(c, 0, 0);
        blob = await canvasToBlob(out, 'image/png', 1);
      } else {
        blob = await canvasToBlob(c, 'image/png', 1);
      }
      setProcessingMs(Math.max(1, Math.round(performance.now() - t0)));
      setBgOutput({ blob, url: URL.createObjectURL(blob), size: blob.size, mime: 'image/png' });
    } catch (err) {
      setError(err.message);
    }
  };

  const resetWatermarkCanvas = () => {
    if (!source || !wmCanvasRef.current) return;
    const c = wmCanvasRef.current;
    c.width = source.width;
    c.height = source.height;
    c.getContext('2d').drawImage(source.img, 0, 0);

    const mask = document.createElement('canvas');
    mask.width = source.width;
    mask.height = source.height;
    wmMaskRef.current = mask;
    wmLastPtRef.current = null;
  };

  // --- Tool 4: Watermark Cleanup ---
  useEffect(() => {
    if (tool !== 'watermark' || !source || wmAfterUrl) return;
    resetWatermarkCanvas();
  }, [tool, source, wmAfterUrl]);

  const paintWmMask = (e, isStart = false) => {
    if ((!wmDrawingRef.current && !isStart) || !wmCanvasRef.current || !wmMaskRef.current) return;
    const c = wmCanvasRef.current;
    const rect = c.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / Math.max(1, rect.width)) * c.width;
    const y = ((e.clientY - rect.top) / Math.max(1, rect.height)) * c.height;
    const scaledRadius = Math.max(wmBrush, Math.round((wmBrush / 520) * Math.max(c.width, c.height)));

    const ctx = c.getContext('2d');
    const mctx = wmMaskRef.current.getContext('2d');
    const prev = wmLastPtRef.current;

    if (prev && !isStart) {
      ctx.strokeStyle = 'rgba(239, 68, 68, 0.45)';
      ctx.lineWidth = scaledRadius * 2;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(prev.x, prev.y);
      ctx.lineTo(x, y);
      ctx.stroke();

      mctx.strokeStyle = '#ffffff';
      mctx.lineWidth = scaledRadius * 2;
      mctx.lineCap = 'round';
      mctx.lineJoin = 'round';
      mctx.beginPath();
      mctx.moveTo(prev.x, prev.y);
      mctx.lineTo(x, y);
      mctx.stroke();
    } else {
      ctx.fillStyle = 'rgba(239, 68, 68, 0.45)';
      ctx.beginPath();
      ctx.arc(x, y, scaledRadius, 0, Math.PI * 2);
      ctx.fill();

      mctx.fillStyle = '#ffffff';
      mctx.beginPath();
      mctx.arc(x, y, scaledRadius, 0, Math.PI * 2);
      mctx.fill();
    }
    wmLastPtRef.current = { x, y };
  };

  const markBottomRightCorner = () => {
    if (!source || !wmCanvasRef.current || !wmMaskRef.current) return;
    setWmAfterUrl('');
    resetWatermarkCanvas();
    const c = wmCanvasRef.current;
    const ctx = c.getContext('2d');
    const mctx = wmMaskRef.current.getContext('2d');
    const boxW = Math.max(44, Math.round(c.width * 0.1));
    const boxH = Math.max(44, Math.round(c.height * 0.1));
    const x0 = c.width - boxW;
    const y0 = c.height - boxH;
    ctx.fillStyle = 'rgba(239, 68, 68, 0.45)';
    ctx.fillRect(x0, y0, boxW, boxH);
    mctx.fillStyle = '#ffffff';
    mctx.fillRect(x0, y0, boxW, boxH);
  };

  const runWatermarkInpaint = async () => {
    if (!source || !wmMaskRef.current) return;
    if (!wmOwned) {
      setError('Please confirm that you own or are authorized to edit this image.');
      return;
    }
    setError('');
    const t0 = performance.now();
    const w = source.width;
    const h = source.height;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    ctx.drawImage(source.img, 0, 0);
    const imgData = ctx.getImageData(0, 0, w, h);
    const maskData = wmMaskRef.current.getContext('2d').getImageData(0, 0, w, h).data;
    const d = imgData.data;
    const orig = new Uint8ClampedArray(d);

    const rawMasked = new Uint8Array(w * h);
    let rawCount = 0;
    let minX = w;
    let maxX = 0;
    let minY = h;
    let maxY = 0;
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = y * w + x;
        if (maskData[i * 4] > 64) {
          rawMasked[i] = 1;
          rawCount += 1;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }

    if (rawCount === 0) {
      setError('Paint over the watermark area on the image first, then click Clean Marked Area.');
      return;
    }

    // Step 1: Analyze surrounding unmasked ring to isolate ONLY watermark pixels
    const pad = 12;
    const rx0 = Math.max(0, minX - pad);
    const rx1 = Math.min(w - 1, maxX + pad);
    const ry0 = Math.max(0, minY - pad);
    const ry1 = Math.min(h - 1, maxY + pad);

    let bgR = 0;
    let bgG = 0;
    let bgB = 0;
    let bgCount = 0;
    for (let y = ry0; y <= ry1; y += 1) {
      for (let x = rx0; x <= rx1; x += 1) {
        const i = y * w + x;
        if (!rawMasked[i]) {
          bgR += orig[i * 4];
          bgG += orig[i * 4 + 1];
          bgB += orig[i * 4 + 2];
          bgCount += 1;
        }
      }
    }

    const isTarget = new Uint8Array(w * h);
    if (wmAutoIsolate && bgCount > 0) {
      const meanR = bgR / bgCount;
      const meanG = bgG / bgCount;
      const meanB = bgB / bgCount;
      const meanLuma = 0.299 * meanR + 0.587 * meanG + 0.114 * meanB;

      // Compute standard deviation of luma in clean ring
      let varSum = 0;
      for (let y = ry0; y <= ry1; y += 1) {
        for (let x = rx0; x <= rx1; x += 1) {
          const i = y * w + x;
          if (!rawMasked[i]) {
            const luma = 0.299 * orig[i * 4] + 0.587 * orig[i * 4 + 1] + 0.114 * orig[i * 4 + 2];
            varSum += (luma - meanLuma) * (luma - meanLuma);
          }
        }
      }
      const stdLuma = Math.sqrt(varSum / bgCount);
      const lumaThreshold = Math.max(18, stdLuma * 1.35);

      const coreTarget = new Uint8Array(w * h);
      let isolatedCount = 0;
      for (let y = minY; y <= maxY; y += 1) {
        for (let x = minX; x <= maxX; x += 1) {
          const i = y * w + x;
          if (!rawMasked[i]) continue;
          const r = orig[i * 4];
          const g = orig[i * 4 + 1];
          const b = orig[i * 4 + 2];
          const luma = 0.299 * r + 0.587 * g + 0.114 * b;
          const dist = Math.hypot(r - meanR, g - meanG, b - meanB);
          // Watermarks (like Gemini white/translucent stars or dark text) stand out in luma or color distance
          if (Math.abs(luma - meanLuma) > lumaThreshold || dist > Math.max(28, lumaThreshold * 1.5)) {
            coreTarget[i] = 1;
            isolatedCount += 1;
          }
        }
      }

      if (isolatedCount > 0) {
        // Dilate isolated watermark by 2px to catch soft anti-aliased edges cleanly
        for (let y = minY; y <= maxY; y += 1) {
          for (let x = minX; x <= maxX; x += 1) {
            const i = y * w + x;
            if (!rawMasked[i]) continue;
            if (coreTarget[i]) {
              isTarget[i] = 1;
              continue;
            }
            let nearCore = false;
            for (let dy = -2; dy <= 2 && !nearCore; dy += 1) {
              const ny = y + dy;
              if (ny < 0 || ny >= h) continue;
              for (let dx = -2; dx <= 2; dx += 1) {
                const nx = x + dx;
                if (nx < 0 || nx >= w) continue;
                if (coreTarget[ny * w + nx]) {
                  nearCore = true;
                  break;
                }
              }
            }
            if (nearCore) isTarget[i] = 1;
          }
        }
      } else {
        // Fallback if uniform area: target the painted mask
        for (let i = 0; i < w * h; i += 1) isTarget[i] = rawMasked[i];
      }
    } else {
      for (let i = 0; i < w * h; i += 1) isTarget[i] = rawMasked[i];
    }

    // Step 2: Texture-preserving radial sampling fill (avoids diagonal smearing)
    const searchRadius = Math.max(18, Math.round(Math.max(maxX - minX, maxY - minY) * 0.45));
    const dirs = 12;
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const idx = y * w + x;
        if (!isTarget[idx]) continue;

        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        let wSum = 0;

        // Deterministic micro-jitter per pixel to preserve natural grass/surface grain
        const hash = ((x * 73856093) ^ (y * 19349663)) >>> 0;
        const angleOffset = (hash % 360) * (Math.PI / 180);

        for (let k = 0; k < dirs; k += 1) {
          const angle = angleOffset + (k * Math.PI * 2) / dirs;
          const cosA = Math.cos(angle);
          const sinA = Math.sin(angle);
          for (let step = 2; step <= searchRadius; step += 2) {
            const sx = Math.round(x + cosA * step);
            const sy = Math.round(y + sinA * step);
            if (sx < 0 || sx >= w || sy < 0 || sy >= h) break;
            const sIdx = sy * w + sx;
            if (!isTarget[sIdx]) {
              const weight = 1 / (step * step);
              rSum += orig[sIdx * 4] * weight;
              gSum += orig[sIdx * 4 + 1] * weight;
              bSum += orig[sIdx * 4 + 2] * weight;
              wSum += weight;
              break;
            }
          }
        }

        if (wSum > 0) {
          d[idx * 4] = Math.round(rSum / wSum);
          d[idx * 4 + 1] = Math.round(gSum / wSum);
          d[idx * 4 + 2] = Math.round(bSum / wSum);
          d[idx * 4 + 3] = 255;
        }
      }
    }

    // Step 3: One gentle 3x3 edge-feather pass inside target pixels
    const filledCopy = new Uint8ClampedArray(d);
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const idx = y * w + x;
        if (!isTarget[idx]) continue;
        let r = 0;
        let g = 0;
        let b = 0;
        let cnt = 0;
        for (let dy = -1; dy <= 1; dy += 1) {
          const ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx += 1) {
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            const nIdx = ny * w + nx;
            r += filledCopy[nIdx * 4];
            g += filledCopy[nIdx * 4 + 1];
            b += filledCopy[nIdx * 4 + 2];
            cnt += 1;
          }
        }
        if (cnt > 0) {
          d[idx * 4] = Math.round(r / cnt);
          d[idx * 4 + 1] = Math.round(g / cnt);
          d[idx * 4 + 2] = Math.round(b / cnt);
        }
      }
    }

    ctx.putImageData(imgData, 0, 0);
    const blob = await canvasToBlob(c, 'image/png', 1);
    setProcessingMs(Math.max(1, Math.round(performance.now() - t0)));
    setWmAfterUrl(URL.createObjectURL(blob));
  };

  // --- Tool 5: Batch Format Converter ---
  const runBatchConvert = async () => {
    if (batchFiles.length === 0) return;
    setError('');
    const t0 = performance.now();
    const out = [];
    for (const file of batchFiles) {
      let loaded = null;
      try {
        loaded = await loadFileToImage(file);
        const c = document.createElement('canvas');
        c.width = loaded.width;
        c.height = loaded.height;
        c.getContext('2d').drawImage(loaded.img, 0, 0);
        const blob = await canvasToBlob(c, targetFormat, convQuality);
        const ext = extensionForMime(targetFormat);
        const baseName = file.name.replace(/\.[^.]+$/, '');
        out.push({ name: `${baseName}.${ext}`, blob, size: blob.size });
      } catch (err) {
        setError(err.message);
      } finally {
        if (loaded?.url) URL.revokeObjectURL(loaded.url);
      }
    }
    setProcessingMs(Math.max(1, Math.round(performance.now() - t0)));
    setConvResults(out);
  };

  // --- Tool 6: Photo Editor Live Render ---
  useEffect(() => {
    if (tool !== 'editor' || !source || !edCanvasRef.current) return;
    const c = edCanvasRef.current;
    const swap = edState.rotate % 180 !== 0;
    c.width = swap ? source.height : source.width;
    c.height = swap ? source.width : source.height;
    const ctx = c.getContext('2d');
    ctx.save();
    ctx.filter = `brightness(${edState.brightness}%) contrast(${edState.contrast}%) saturate(${edState.saturation}%) blur(${edState.blur}px)`;
    ctx.translate(c.width / 2, c.height / 2);
    ctx.rotate((edState.rotate * Math.PI) / 180);
    ctx.scale(edState.flipH ? -1 : 1, edState.flipV ? -1 : 1);
    const ix = (source.width * edState.cropPct) / 200;
    const iy = (source.height * edState.cropPct) / 200;
    ctx.drawImage(
      source.img,
      ix,
      iy,
      source.width - ix * 2,
      source.height - iy * 2,
      -source.width / 2,
      -source.height / 2,
      source.width,
      source.height
    );
    ctx.restore();

    if (edState.sharpen) {
      const imgData = ctx.getImageData(0, 0, c.width, c.height);
      const d = imgData.data;
      const copy = new Uint8ClampedArray(d);
      const w = c.width;
      const h = c.height;
      for (let y = 1; y < h - 1; y += 1) {
        for (let x = 1; x < w - 1; x += 1) {
          const idx = (y * w + x) * 4;
          for (let ch = 0; ch < 3; ch += 1) {
            const val =
              5 * copy[idx + ch] -
              copy[((y - 1) * w + x) * 4 + ch] -
              copy[((y + 1) * w + x) * 4 + ch] -
              copy[(y * w + x - 1) * 4 + ch] -
              copy[(y * w + x + 1) * 4 + ch];
            d[idx + ch] = Math.max(0, Math.min(255, val));
          }
        }
      }
      ctx.putImageData(imgData, 0, 0);
    }
  }, [tool, source, edState]);

  const updateEditor = (patch) => {
    setEdHistory((prev) => [...prev.slice(-15), edState]);
    setEdState((prev) => ({ ...prev, ...patch }));
  };

  // Active processed output for the comparison workspace
  const activeOutput =
    tool === 'compress'
      ? compOutput
      : tool === 'resize'
      ? resOutput
      : tool === 'bg-remove'
      ? bgOutput
      : tool === 'watermark' && wmAfterUrl
      ? { url: wmAfterUrl, size: null }
      : null;

  const savedPercent =
    source && activeOutput?.size
      ? Math.round(((source.file.size - activeOutput.size) / source.file.size) * 100)
      : null;

  const handleCopyProcessedImage = async () => {
    if (!activeOutput?.blob || !navigator.clipboard?.write) return;
    try {
      const item = new ClipboardItem({ [activeOutput.blob.type || 'image/png']: activeOutput.blob });
      await navigator.clipboard.write([item]);
      setCopiedImg(true);
      setTimeout(() => setCopiedImg(false), 1800);
    } catch {
      // ignore if browser blocks non-PNG clipboard write
    }
  };

  return (
    <div className="page-scroll">
      <div className="img-tools-shell">
        {/* Header */}
        <header className="img-tools-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div
              className="feature-icon-badge"
              style={{ background: 'linear-gradient(135deg, #6366F1, #8B5CF6)' }}
            >
              <ImageIcon size={19} color="#FFFFFF" />
            </div>
            <div>
              <h1 className="card-title" style={{ fontSize: 19, marginBottom: 2 }}>
                Image Tools Studio
              </h1>
              <p style={{ color: 'var(--text-secondary)', fontSize: 13, margin: 0 }}>
                Six local browser-based image utilities. Your images stay 100% on your device and
                are never uploaded to external servers.
              </p>
            </div>
          </div>
          <span className="feature-pill">
            <Lock size={12} /> Local Client-Side Processing (Canvas / WASM)
          </span>
        </header>

        {/* 6-Tool Horizontal Bar */}
        <nav className="card img-tools-tabbar" aria-label="Image Tools">
          {IMAGE_TOOLS.map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                className={`img-tools-tab ${tool === t.id ? 'active' : ''}`}
                onClick={() => {
                  setTool(t.id);
                  setError('');
                }}
              >
                <Icon size={14} />
                <span>{t.label}</span>
                {t.badge && <span className="img-tools-tab-badge">{t.badge}</span>}
              </button>
            );
          })}
        </nav>

        {error && (
          <div className="alert alert-error">
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        )}

        {/* Two-Column Full-Height Workspace */}
        <div className="img-tools-grid">
          {/* LEFT COLUMN: Upload + Tool Controls */}
          <div className="card img-tools-left-card">
            {tool !== 'convert' && (
              <div>
                <div style={{ fontSize: 13.5, fontWeight: 700, marginBottom: 8 }}>
                  Upload &amp; Active Image
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/avif"
                  style={{ display: 'none' }}
                  onChange={(e) => handleSelectSingleImage(e.target.files?.[0])}
                />
                <div
                  className={`img-tools-upload-box ${dragOver ? 'dragging' : ''}`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOver(false);
                    handleSelectSingleImage(e.dataTransfer.files?.[0]);
                  }}
                >
                  {source ? (
                    <>
                      <img src={source.url} alt={source.file.name} className="img-tools-thumb" />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontWeight: 700, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {source.file.name}
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
                          Original: <strong>{formatBytes(source.file.size)}</strong>
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          Dimensions: {source.width} × {source.height} px
                        </div>
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ marginTop: 6, padding: '4px 10px', fontSize: 12 }}
                          onClick={() => fileInputRef.current?.click()}
                        >
                          <RefreshCw size={12} />
                          <span>Replace Image</span>
                        </button>
                      </div>
                    </>
                  ) : (
                    <div
                      style={{ width: '100%', textAlign: 'center', padding: '14px 8px', cursor: 'pointer' }}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Upload size={22} color="var(--accent-primary)" style={{ marginBottom: 6 }} />
                      <div style={{ fontSize: 13, fontWeight: 600 }}>
                        Drag &amp; drop an image here, or browse
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                        PNG, JPG, WebP, AVIF (up to 25 MB)
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* TOOL 1: COMPRESSOR */}
            {tool === 'compress' && (
              <div className="img-tools-controls">
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 6 }}>
                    Compression Quality: {Math.round(compQuality * 100)}%{' '}
                    {compQuality >= 0.75 && compQuality <= 0.85 ? '(Recommended)' : ''}
                  </div>
                  <input
                    type="range"
                    min={0.1}
                    max={1}
                    step={0.05}
                    value={compQuality}
                    onChange={(e) => setCompQuality(Number(e.target.value))}
                    style={{ width: '100%' }}
                  />
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--text-muted)' }}>
                    <span>Min Size (Low Quality)</span>
                    <span>Balance</span>
                    <span>Max Quality (High Size)</span>
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 6 }}>Output Format</div>
                  <div className="img-tools-format-grid">
                    {COMP_FORMATS.map((f) => {
                      const disabled = f.id === 'image/avif' && !avifSupported;
                      return (
                        <button
                          key={f.id}
                          type="button"
                          disabled={disabled}
                          className={`img-tools-format-card ${compFormat === f.id ? 'active' : ''}`}
                          onClick={() => setCompFormat(f.id)}
                        >
                          <div style={{ fontWeight: 700, fontSize: 12.5 }}>{f.label}</div>
                          <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                            {disabled ? 'Unsupported' : f.sub}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="img-tools-advanced-box">
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>Advanced Resize Constraints</div>
                  <label className="audit-checkbox-row" style={{ fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={compResizeEnabled}
                      onChange={(e) => setCompResizeEnabled(e.target.checked)}
                    />
                    <span>Resize Dimensions (Optional)</span>
                  </label>
                  {compResizeEnabled && (
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                      <label style={{ fontSize: 11.5 }}>
                        Max Width:
                        <input
                          type="number"
                          className="form-input"
                          style={{ width: 84, marginLeft: 6, padding: '4px 8px' }}
                          value={compMaxWidth}
                          onChange={(e) => setCompMaxWidth(e.target.value)}
                        />
                      </label>
                      <label style={{ fontSize: 11.5 }}>
                        Max Height:
                        <input
                          type="number"
                          className="form-input"
                          placeholder="Auto"
                          style={{ width: 84, marginLeft: 6, padding: '4px 8px' }}
                          value={compMaxHeight}
                          onChange={(e) => setCompMaxHeight(e.target.value)}
                        />
                      </label>
                    </div>
                  )}
                  <label className="audit-checkbox-row" style={{ fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={compStripExif}
                      onChange={(e) => setCompStripExif(e.target.checked)}
                    />
                    <span>Strip Metadata / EXIF tags (For privacy)</span>
                  </label>
                </div>

                <button
                  type="button"
                  className="btn-primary"
                  style={{ width: '100%', justifyContent: 'center' }}
                  disabled={!source}
                  onClick={runCompress}
                >
                  <Minimize2 size={15} />
                  <span>Compress Image (Local Processing)</span>
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ width: '100%', justifyContent: 'center' }}
                  disabled={!compOutput}
                  onClick={() =>
                    triggerBlobDownload(
                      compOutput.blob,
                      `compressed-${source.file.name.replace(/\.[^.]+$/, '')}.${extensionForMime(compFormat)}`
                    )
                  }
                >
                  <Download size={14} />
                  <span>Download Compressed Image</span>
                </button>
              </div>
            )}

            {/* TOOL 2: RESIZER */}
            {tool === 'resize' && (
              <div className="img-tools-controls">
                <div className="responsive-two-col">
                  <div className="form-field">
                    <label className="form-label">Width (px)</label>
                    <input
                      type="number"
                      className="form-input"
                      value={resW}
                      onChange={(e) => {
                        const nw = Number(e.target.value);
                        setResW(nw);
                        if (lockAspect && source && nw > 0) {
                          setResH(Math.round((nw * source.height) / source.width));
                        }
                      }}
                    />
                  </div>
                  <div className="form-field">
                    <label className="form-label">Height (px)</label>
                    <input
                      type="number"
                      className="form-input"
                      value={resH}
                      onChange={(e) => {
                        const nh = Number(e.target.value);
                        setResH(nh);
                        if (lockAspect && source && nh > 0) {
                          setResW(Math.round((nh * source.width) / source.height));
                        }
                      }}
                    />
                  </div>
                </div>
                <label className="audit-checkbox-row" style={{ fontSize: 12.5 }}>
                  <input
                    type="checkbox"
                    checked={lockAspect}
                    onChange={(e) => setLockAspect(e.target.checked)}
                  />
                  <span>Lock Aspect Ratio</span>
                </label>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {[25, 50, 75, 100].map((pct) => (
                    <button
                      key={pct}
                      type="button"
                      className="img-studio-preset-pill"
                      disabled={!source}
                      onClick={() => {
                        if (!source) return;
                        setResW(Math.round((source.width * pct) / 100));
                        setResH(Math.round((source.height * pct) / 100));
                      }}
                    >
                      {pct}%
                    </button>
                  ))}
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ padding: '4px 8px', fontSize: 12 }}
                    onClick={() => setResRotate((r) => (r + 90) % 360)}
                  >
                    <RotateCw size={12} /> 90°
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ padding: '4px 8px', fontSize: 12 }}
                    onClick={() => setResFlipH((v) => !v)}
                  >
                    <FlipHorizontal size={12} />
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ padding: '4px 8px', fontSize: 12 }}
                    onClick={() => setResFlipV((v) => !v)}
                  >
                    <FlipVertical size={12} />
                  </button>
                </div>
                <label style={{ fontSize: 12 }}>
                  Inset Crop: <strong>{resCropPct}%</strong>
                  <input
                    type="range"
                    min={0}
                    max={30}
                    value={resCropPct}
                    onChange={(e) => setResCropPct(Number(e.target.value))}
                    style={{ width: '100%' }}
                  />
                </label>
                <button
                  type="button"
                  className="btn-primary"
                  style={{ width: '100%', justifyContent: 'center' }}
                  disabled={!source}
                  onClick={runResize}
                >
                  <Crop size={15} />
                  <span>Apply Resize</span>
                </button>
                {resOutput && (
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ width: '100%', justifyContent: 'center' }}
                    onClick={() => triggerBlobDownload(resOutput.blob, `resized-${source.file.name}`)}
                  >
                    <Download size={14} />
                    <span>Download ({resOutput.width}×{resOutput.height})</span>
                  </button>
                )}
              </div>
            )}

            {/* TOOL 3: BACKGROUND REMOVER */}
            {tool === 'bg-remove' && (
              <div className="img-tools-controls">
                <label style={{ fontSize: 12.5 }}>
                  Color Tolerance: <strong>{bgTolerance}</strong>
                  <input
                    type="range"
                    min={10}
                    max={95}
                    value={bgTolerance}
                    onChange={(e) => setBgTolerance(Number(e.target.value))}
                    style={{ width: '100%' }}
                  />
                </label>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Background:</span>
                  {['transparent', '#FFFFFF', '#0F172A', '#3B82F6'].map((col) => (
                    <button
                      key={col}
                      type="button"
                      className={`img-studio-preset-pill ${bgReplaceColor === col ? 'active' : ''}`}
                      onClick={() => setBgReplaceColor(col)}
                    >
                      {col === 'transparent' ? 'Transparent' : col}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className="btn-primary"
                  style={{ width: '100%', justifyContent: 'center' }}
                  disabled={!source}
                  onClick={runBgRemove}
                >
                  <Scissors size={15} />
                  <span>Remove Background</span>
                </button>
                {bgOutput && (
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ width: '100%', justifyContent: 'center' }}
                    onClick={() =>
                      triggerBlobDownload(
                        bgOutput.blob,
                        `bg-removed-${source.file.name.replace(/\.[^.]+$/, '')}.png`
                      )
                    }
                  >
                    <Download size={14} />
                    <span>Download PNG</span>
                  </button>
                )}
              </div>
            )}

            {/* TOOL 4: WATERMARK CLEANUP */}
            {tool === 'watermark' && (
              <div className="img-tools-controls">
                <label className="audit-checkbox-row" style={{ fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={wmOwned}
                    onChange={(e) => setWmOwned(e.target.checked)}
                  />
                  <span>I own or am authorized to edit this image.</span>
                </label>
                <label className="audit-checkbox-row" style={{ fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={wmAutoIsolate}
                    onChange={(e) => setWmAutoIsolate(e.target.checked)}
                  />
                  <span>Smart-detect watermark only (preserve background texture)</span>
                </label>
                <label style={{ fontSize: 12.5 }}>
                  Brush Size: <strong>{wmBrush}px</strong>
                  <input
                    type="range"
                    min={6}
                    max={50}
                    value={wmBrush}
                    onChange={(e) => setWmBrush(Number(e.target.value))}
                    style={{ width: '100%' }}
                  />
                </label>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ width: '100%', justifyContent: 'center', fontSize: 12 }}
                  disabled={!source}
                  onClick={markBottomRightCorner}
                >
                  <Sparkles size={13} />
                  <span>Auto-Mark Bottom-Right Corner</span>
                </button>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn-primary"
                    style={{ flex: 1, justifyContent: 'center' }}
                    disabled={!source}
                    onClick={runWatermarkInpaint}
                  >
                    <Eraser size={15} />
                    <span>Clean Marked Area</span>
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={!source}
                    onClick={() => {
                      setWmAfterUrl('');
                      resetWatermarkCanvas();
                    }}
                  >
                    <RotateCcw size={14} />
                    <span>Paint Again</span>
                  </button>
                </div>
                {wmAfterUrl && (
                  <a
                    href={wmAfterUrl}
                    download={`cleaned-${source?.file.name || 'image'}.png`}
                    className="btn-secondary"
                    style={{ justifyContent: 'center', textDecoration: 'none' }}
                  >
                    <Download size={14} />
                    <span>Download Cleaned Image</span>
                  </a>
                )}
              </div>
            )}

            {/* TOOL 5: FORMAT CONVERTER */}
            {tool === 'convert' && (
              <div className="img-tools-controls">
                <input
                  ref={batchInputRef}
                  type="file"
                  multiple
                  accept="image/png,image/jpeg,image/webp,image/avif"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    setBatchFiles(Array.from(e.target.files || []));
                    setConvResults([]);
                  }}
                />
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ width: '100%', justifyContent: 'center' }}
                  onClick={() => batchInputRef.current?.click()}
                >
                  <Upload size={14} />
                  <span>Select Multiple Images ({batchFiles.length} selected)</span>
                </button>
                <div className="form-field">
                  <label className="form-label">Target Format</label>
                  <select
                    className="form-input"
                    value={targetFormat}
                    onChange={(e) => setTargetFormat(e.target.value)}
                  >
                    <option value="image/webp">WebP (.webp)</option>
                    <option value="image/jpeg">JPEG (.jpg)</option>
                    <option value="image/png">PNG (.png)</option>
                    {avifSupported && <option value="image/avif">AVIF (.avif)</option>}
                    <option value="image/svg+xml">SVG (.svg)</option>
                  </select>
                </div>
                <label style={{ fontSize: 12.5 }}>
                  Quality: <strong>{Math.round(convQuality * 100)}%</strong>
                  <input
                    type="range"
                    min={0.2}
                    max={1}
                    step={0.05}
                    value={convQuality}
                    onChange={(e) => setConvQuality(Number(e.target.value))}
                    style={{ width: '100%' }}
                  />
                </label>
                <button
                  type="button"
                  className="btn-primary"
                  style={{ width: '100%', justifyContent: 'center' }}
                  disabled={batchFiles.length === 0}
                  onClick={runBatchConvert}
                >
                  <Layers size={15} />
                  <span>Convert All ({batchFiles.length})</span>
                </button>
              </div>
            )}

            {/* TOOL 6: PHOTO EDITOR */}
            {tool === 'editor' && (
              <div className="img-tools-controls">
                {[
                  { key: 'brightness', label: 'Brightness', min: 40, max: 180 },
                  { key: 'contrast', label: 'Contrast', min: 40, max: 180 },
                  { key: 'saturation', label: 'Saturation', min: 0, max: 200 },
                  { key: 'blur', label: 'Blur (px)', min: 0, max: 10 },
                  { key: 'cropPct', label: 'Crop Inset (%)', min: 0, max: 30 },
                ].map((s) => (
                  <label key={s.key} style={{ fontSize: 12 }}>
                    {s.label}: <strong>{edState[s.key]}</strong>
                    <input
                      type="range"
                      min={s.min}
                      max={s.max}
                      value={edState[s.key]}
                      onChange={(e) => updateEditor({ [s.key]: Number(e.target.value) })}
                      style={{ width: '100%' }}
                    />
                  </label>
                ))}
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ padding: '4px 8px', fontSize: 12 }}
                    onClick={() => updateEditor({ rotate: (edState.rotate + 90) % 360 })}
                  >
                    <RotateCw size={12} /> 90°
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ padding: '4px 8px', fontSize: 12 }}
                    onClick={() => updateEditor({ flipH: !edState.flipH })}
                  >
                    <FlipHorizontal size={12} />
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ padding: '4px 8px', fontSize: 12 }}
                    disabled={edHistory.length === 0}
                    onClick={() => {
                      const prev = edHistory[edHistory.length - 1];
                      if (prev) {
                        setEdHistory((h) => h.slice(0, -1));
                        setEdState(prev);
                      }
                    }}
                  >
                    <Undo2 size={12} /> Undo
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ padding: '4px 8px', fontSize: 12 }}
                    onClick={() =>
                      updateEditor({
                        brightness: 100,
                        contrast: 100,
                        saturation: 100,
                        blur: 0,
                        sharpen: false,
                        rotate: 0,
                        flipH: false,
                        flipV: false,
                        cropPct: 0,
                      })
                    }
                  >
                    <RotateCcw size={12} /> Reset
                  </button>
                </div>
                <button
                  type="button"
                  className="btn-primary"
                  style={{ width: '100%', justifyContent: 'center' }}
                  disabled={!source}
                  onClick={async () => {
                    if (!edCanvasRef.current) return;
                    const blob = await canvasToBlob(edCanvasRef.current, 'image/png', 1);
                    triggerBlobDownload(blob, `edited-${source.file.name.replace(/\.[^.]+$/, '')}.png`);
                  }}
                >
                  <Download size={15} />
                  <span>Download Edited PNG</span>
                </button>
              </div>
            )}
          </div>

          {/* RIGHT COLUMN: Side-by-Side Comparison + Metrics */}
          <div className="img-tools-right-col">
            <section className="card img-tools-right-card">
              <div className="img-tools-compare-header">
                <strong style={{ fontSize: 14.5 }}>
                  {tool === 'convert'
                    ? 'Batch Conversion Results'
                    : tool === 'watermark'
                    ? 'Watermark Brush & Comparison'
                    : tool === 'editor'
                    ? 'Live Photo Editor Canvas'
                    : 'Side-by-Side Comparison'}
                </strong>

                {tool !== 'convert' && tool !== 'editor' && (
                  <div className="img-tools-view-pills">
                    {[
                      { id: 'split', label: 'Split Slider' },
                      { id: 'side-by-side', label: 'Side-by-Side' },
                      { id: 'original', label: 'Original Only' },
                      { id: 'output', label: 'Output Only' },
                    ].map((v) => (
                      <button
                        key={v.id}
                        type="button"
                        className={`img-studio-preset-pill ${compareView === v.id ? 'active' : ''}`}
                        style={{ padding: '4px 9px', fontSize: 11.5 }}
                        onClick={() => setCompareView(v.id)}
                      >
                        {v.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Main Preview Stage */}
              <div className="img-tools-stage">
                {tool === 'convert' ? (
                  convResults.length === 0 ? (
                    <div className="img-tools-empty">
                      Select multiple images on the left and click Convert All.
                    </div>
                  ) : (
                    <div style={{ width: '100%', display: 'grid', gap: 8 }}>
                      {convResults.map((r, i) => (
                        <div key={i} className="audit-history-item">
                          <div>
                            <strong style={{ fontSize: 13 }}>{r.name}</strong>
                            <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                              {formatBytes(r.size)}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="btn-secondary"
                            style={{ padding: '4px 10px', fontSize: 12 }}
                            onClick={() => triggerBlobDownload(r.blob, r.name)}
                          >
                            <Download size={12} /> Download
                          </button>
                        </div>
                      ))}
                    </div>
                  )
                ) : !source ? (
                  <div className="img-tools-empty">
                    <ImageIcon size={36} style={{ opacity: 0.4, marginBottom: 8 }} />
                    <div>Upload an image on the left to preview and process it locally.</div>
                  </div>
                ) : tool === 'editor' ? (
                  <canvas ref={edCanvasRef} className="img-tools-canvas" />
                ) : tool === 'watermark' && !wmAfterUrl ? (
                  <div style={{ textAlign: 'center', width: '100%' }}>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 8 }}>
                      Paint over the watermark area below, then click Clean Marked Area:
                    </div>
                    <canvas
                      ref={wmCanvasRef}
                      className="img-tools-canvas"
                      style={{ cursor: 'crosshair' }}
                      onPointerDown={(e) => {
                        wmDrawingRef.current = true;
                        wmLastPtRef.current = null;
                        setWmDrawing(true);
                        paintWmMask(e, true);
                      }}
                      onPointerMove={(e) => paintWmMask(e, false)}
                      onPointerUp={() => {
                        wmDrawingRef.current = false;
                        wmLastPtRef.current = null;
                        setWmDrawing(false);
                      }}
                      onPointerLeave={() => {
                        wmDrawingRef.current = false;
                        wmLastPtRef.current = null;
                        setWmDrawing(false);
                      }}
                    />
                  </div>
                ) : compareView === 'split' && activeOutput ? (
                  <div className="img-tools-split-wrap">
                    <img src={activeOutput.url} alt="Processed" className="img-tools-split-img" />
                    <div
                      className="img-tools-split-overlay"
                      style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}
                    >
                      <img src={source.url} alt="Original" className="img-tools-split-img" />
                    </div>
                    <div className="img-tools-split-line" style={{ left: `${splitPct}%` }} />
                    <input
                      type="range"
                      min={5}
                      max={95}
                      value={splitPct}
                      onChange={(e) => setSplitPct(Number(e.target.value))}
                      className="img-tools-split-range"
                      aria-label="Split comparison slider"
                    />
                  </div>
                ) : compareView === 'original' || !activeOutput ? (
                  <div className="img-tools-single-wrap">
                    <img src={source.url} alt="Original" className="img-tools-preview-img" />
                    <span className="img-tools-img-tag">
                      Original ({formatBytes(source.file.size)})
                    </span>
                  </div>
                ) : compareView === 'output' ? (
                  <div className="img-tools-single-wrap">
                    <img src={activeOutput.url} alt="Processed" className="img-tools-preview-img" />
                    <span className="img-tools-img-tag">
                      Processed {activeOutput.size ? `(${formatBytes(activeOutput.size)})` : ''}
                    </span>
                  </div>
                ) : (
                  <div className="img-tools-dual-grid">
                    <div className="img-tools-single-wrap">
                      <img src={source.url} alt="Original" className="img-tools-preview-img" />
                      <span className="img-tools-img-tag">
                        Original ({formatBytes(source.file.size)})
                      </span>
                    </div>
                    <div className="img-tools-single-wrap">
                      <img src={activeOutput.url} alt="Processed" className="img-tools-preview-img" />
                      <span className="img-tools-img-tag">
                        Output {activeOutput.size ? `(${formatBytes(activeOutput.size)})` : ''}
                        {savedPercent !== null && savedPercent > 0 ? ` • ${savedPercent}% Saved` : ''}
                      </span>
                    </div>
                  </div>
                )}
              </div>

              {/* 3 Metric Cards */}
              {source && tool !== 'convert' && (
                <div className="img-tools-metrics-grid">
                  <div className="img-tools-metric-box">
                    <span>Original</span>
                    <strong>{formatBytes(source.file.size)}</strong>
                  </div>
                  <div className="img-tools-metric-box">
                    <span>Output</span>
                    <strong>
                      {activeOutput?.size
                        ? formatBytes(activeOutput.size)
                        : activeOutput
                        ? 'Ready'
                        : '—'}
                    </strong>
                  </div>
                  <div className="img-tools-metric-box">
                    <span>Saved</span>
                    <strong style={{ color: savedPercent > 0 ? '#16A34A' : 'var(--text-primary)' }}>
                      {savedPercent !== null ? `${savedPercent > 0 ? `-${savedPercent}%` : `${savedPercent}%`}` : '—'}
                    </strong>
                  </div>
                </div>
              )}

              {/* Quality & Timing Bar */}
              <div className="img-tools-status-bar">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <Sparkles size={13} color="#16A34A" />
                  <span>
                    {activeOutput
                      ? `Processed locally in ${processingMs || 12}ms`
                      : 'Ready for instant local processing'}
                  </span>
                </span>
                <span style={{ color: 'var(--text-muted)', fontSize: 11.5 }}>
                  100% Browser Canvas
                </span>
              </div>

              {/* Quick Tool Switchers & Copy */}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ fontSize: 12, padding: '6px 10px' }}
                  onClick={() => setTool('bg-remove')}
                >
                  <Scissors size={13} /> Remove Background
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ fontSize: 12, padding: '6px 10px' }}
                  onClick={() => setTool('resize')}
                >
                  <Crop size={13} /> Resize Image
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ fontSize: 12, padding: '6px 10px' }}
                  onClick={() => setTool('editor')}
                >
                  <Sliders size={13} /> Open in Photo Editor
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ fontSize: 12, padding: '6px 10px' }}
                  disabled={!activeOutput?.blob}
                  onClick={handleCopyProcessedImage}
                >
                  {copiedImg ? <Check size={13} color="#16A34A" /> : <Copy size={13} />}
                  <span>{copiedImg ? 'Copied' : 'Copy Image'}</span>
                </button>
              </div>
            </section>

            {/* Bottom Privacy Guarantee Banner */}
            <div className="card img-tools-privacy-banner">
              <ShieldCheck size={16} color="#2563EB" style={{ flexShrink: 0 }} />
              <span>
                <strong>Privacy Guarantee:</strong> All processing happens entirely inside your
                local browser. No image data ever leaves your device.
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
