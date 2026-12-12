import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Crop,
  Download,
  Eraser,
  FlipHorizontal,
  FlipVertical,
  Image as ImageIcon,
  Layers,
  Minimize2,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Scissors,
  Sliders,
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
  { id: 'compress', label: 'Image Compressor', icon: Minimize2 },
  { id: 'resize', label: 'Image Resizer', icon: Crop },
  { id: 'bg-remove', label: 'Background Remover', icon: Scissors },
  { id: 'watermark', label: 'Watermark Cleanup', icon: Eraser },
  { id: 'convert', label: 'Image Format Converter', icon: Layers },
  { id: 'editor', label: 'Photo Editor', icon: Sliders },
];

export default function ImageToolsStudioPage() {
  const [tool, setTool] = useState('compress');
  const [error, setError] = useState('');
  const [dragOver, setDragOver] = useState(false);

  // Shared single-image state (tools 1, 2, 3, 4, 6)
  const [source, setSource] = useState(null); // { img, url, width, height, file }

  // Tool 1: Compressor
  const [compQuality, setCompQuality] = useState(0.75);
  const [compOutput, setCompOutput] = useState(null); // { blob, url, size }

  // Tool 2: Resizer
  const [resW, setResW] = useState(800);
  const [resH, setResH] = useState(600);
  const [lockAspect, setLockAspect] = useState(true);
  const [resRotate, setResRotate] = useState(0);
  const [resFlipH, setResFlipH] = useState(false);
  const [resFlipV, setResFlipV] = useState(false);
  const [resCropPct, setResCropPct] = useState(0); // 0..30% inset crop
  const [resOutput, setResOutput] = useState(null);

  // Tool 3: Background Remover
  const [bgTolerance, setBgTolerance] = useState(38);
  const [bgReplaceColor, setBgReplaceColor] = useState('transparent');
  const [bgOutput, setBgOutput] = useState(null);

  // Tool 4: Watermark Cleanup
  const [wmOwned, setWmOwned] = useState(false);
  const [wmBrush, setWmBrush] = useState(18);
  const [wmDrawing, setWmDrawing] = useState(false);
  const [wmAfterUrl, setWmAfterUrl] = useState('');
  const wmCanvasRef = useRef(null);
  const wmMaskRef = useRef(null);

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

  // Check AVIF browser encoding support once
  useEffect(() => {
    const c = document.createElement('canvas');
    c.width = 2;
    c.height = 2;
    c.toBlob((b) => {
      setAvifSupported(Boolean(b && b.type === 'image/avif'));
    }, 'image/avif');
  }, []);

  // Revoke object URLs on unmount/change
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
    try {
      const c = document.createElement('canvas');
      c.width = source.width;
      c.height = source.height;
      c.getContext('2d').drawImage(source.img, 0, 0);
      const outMime =
        source.file.type === 'image/png' ? 'image/webp' : source.file.type || 'image/jpeg';
      const blob = await canvasToBlob(c, outMime, compQuality);
      setCompOutput({ blob, url: URL.createObjectURL(blob), size: blob.size, mime: outMime });
    } catch (err) {
      setError(err.message);
    }
  };

  // --- Tool 2: Resize + Crop + Rotate + Flip ---
  const runResize = async () => {
    if (!source) return;
    setError('');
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
      const outMime = source.file.type === 'image/png' ? 'image/png' : 'image/jpeg';
      const blob = await canvasToBlob(c, outMime, 0.92);
      setResOutput({ blob, url: URL.createObjectURL(blob), width: c.width, height: c.height });
    } catch (err) {
      setError(err.message);
    }
  };

  // --- Tool 3: Local Background Remover ---
  const runBgRemove = async () => {
    if (!source) return;
    setError('');
    try {
      const c = document.createElement('canvas');
      c.width = source.width;
      c.height = source.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(source.img, 0, 0);
      const imgData = ctx.getImageData(0, 0, c.width, c.height);
      const d = imgData.data;

      // Sample 4 corners to estimate background colour
      const corners = [
        0,
        (c.width - 1) * 4,
        (c.height - 1) * c.width * 4,
        (c.width * c.height - 1) * 4,
      ];
      let bgR = 0;
      let bgG = 0;
      let bgB = 0;
      for (const idx of corners) {
        bgR += d[idx];
        bgG += d[idx + 1];
        bgB += d[idx + 2];
      }
      bgR /= 4;
      bgG /= 4;
      bgB /= 4;

      const tol = bgTolerance * 1.8;
      for (let i = 0; i < d.length; i += 4) {
        const dist = Math.sqrt(
          (d[i] - bgR) ** 2 + (d[i + 1] - bgG) ** 2 + (d[i + 2] - bgB) ** 2
        );
        if (dist <= tol) {
          d[i + 3] = 0;
        } else if (dist <= tol + 20) {
          d[i + 3] = Math.round(((dist - tol) / 20) * 255);
        }
      }
      ctx.putImageData(imgData, 0, 0);

      if (bgReplaceColor !== 'transparent') {
        const out = document.createElement('canvas');
        out.width = c.width;
        out.height = c.height;
        const octx = out.getContext('2d');
        octx.fillStyle = bgReplaceColor;
        octx.fillRect(0, 0, out.width, out.height);
        octx.drawImage(c, 0, 0);
        const blob = await canvasToBlob(out, 'image/png', 1);
        setBgOutput({ blob, url: URL.createObjectURL(blob) });
      } else {
        const blob = await canvasToBlob(c, 'image/png', 1);
        setBgOutput({ blob, url: URL.createObjectURL(blob) });
      }
    } catch (err) {
      setError(err.message);
    }
  };

  // --- Tool 4: Watermark Cleanup Canvas Init ---
  useEffect(() => {
    if (tool !== 'watermark' || !source || !wmCanvasRef.current) return;
    const c = wmCanvasRef.current;
    c.width = source.width;
    c.height = source.height;
    c.getContext('2d').drawImage(source.img, 0, 0);

    const mask = document.createElement('canvas');
    mask.width = source.width;
    mask.height = source.height;
    wmMaskRef.current = mask;
  }, [tool, source]);

  const paintWmMask = (e) => {
    if (!wmDrawing || !wmCanvasRef.current || !wmMaskRef.current) return;
    const c = wmCanvasRef.current;
    const rect = c.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * c.width;
    const y = ((e.clientY - rect.top) / rect.height) * c.height;

    const ctx = c.getContext('2d');
    ctx.fillStyle = 'rgba(239, 68, 68, 0.45)';
    ctx.beginPath();
    ctx.arc(x, y, wmBrush, 0, Math.PI * 2);
    ctx.fill();

    const mctx = wmMaskRef.current.getContext('2d');
    mctx.fillStyle = '#ffffff';
    mctx.beginPath();
    mctx.arc(x, y, wmBrush, 0, Math.PI * 2);
    mctx.fill();
  };

  const runWatermarkInpaint = async () => {
    if (!source || !wmMaskRef.current) return;
    if (!wmOwned) {
      setError('Please confirm that you own or are authorized to edit this image.');
      return;
    }
    setError('');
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

    const masked = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i += 1) {
      if (maskData[i * 4 + 3] > 20) masked[i] = 1;
    }

    // Iterative neighbor diffusion inpainting
    for (let pass = 0; pass < 18; pass += 1) {
      const next = new Uint8ClampedArray(d);
      for (let y = 1; y < h - 1; y += 1) {
        for (let x = 1; x < w - 1; x += 1) {
          const idx = y * w + x;
          if (!masked[idx]) continue;
          let r = 0;
          let g = 0;
          let b = 0;
          let count = 0;
          for (const [dx, dy] of [
            [-1, 0],
            [1, 0],
            [0, -1],
            [0, 1],
            [-1, -1],
            [1, 1],
          ]) {
            const nIdx = (y + dy) * w + (x + dx);
            if (!masked[nIdx] || pass > 0) {
              const p = nIdx * 4;
              r += d[p];
              g += d[p + 1];
              b += d[p + 2];
              count += 1;
            }
          }
          if (count > 0) {
            const p = idx * 4;
            next[p] = Math.round(r / count);
            next[p + 1] = Math.round(g / count);
            next[p + 2] = Math.round(b / count);
          }
        }
      }
      d.set(next);
    }

    ctx.putImageData(imgData, 0, 0);
    const blob = await canvasToBlob(c, 'image/png', 1);
    if (wmAfterUrl) URL.revokeObjectURL(wmAfterUrl);
    setWmAfterUrl(URL.createObjectURL(blob));
  };

  // --- Tool 5: Batch Format Converter ---
  const runBatchConvert = async () => {
    if (!batchFiles.length) return;
    setError('');
    const out = [];
    for (const f of batchFiles) {
      try {
        const loaded = await loadFileToImage(f);
        const c = document.createElement('canvas');
        c.width = loaded.width;
        c.height = loaded.height;
        c.getContext('2d').drawImage(loaded.img, 0, 0);
        URL.revokeObjectURL(loaded.url);
        const blob = await canvasToBlob(c, targetFormat, convQuality);
        const ext = targetFormat.split('/')[1].replace('jpeg', 'jpg');
        const base = f.name.replace(/\.[^.]+$/, '');
        out.push({ name: `${base}.${ext}`, blob, size: blob.size });
      } catch (err) {
        setError(err.message);
      }
    }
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

  return (
    <div className="page-scroll">
      <div className="page-container" style={{ maxWidth: 1020 }}>
        <div>
          <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>Image Tools Studio</h2>
          <p style={{ color: 'var(--text-secondary)', fontSize: 13.5 }}>
            Six local browser-based image utilities. Your images stay on your device and are never
            uploaded to external servers.
          </p>
        </div>

        {/* Exactly 6 Tools */}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {IMAGE_TOOLS.map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                className={tool === t.id ? 'btn-primary' : 'btn-secondary'}
                onClick={() => {
                  setTool(t.id);
                  setError('');
                }}
              >
                <Icon size={14} />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>

        {error && (
          <div className="alert alert-error">
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        )}

        {/* Drag & Drop Upload Zone (Tools 1, 2, 3, 4, 6) */}
        {tool !== 'convert' && (
          <div
            className="card"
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
            style={{
              borderStyle: 'dashed',
              borderColor: dragOver ? 'var(--accent-primary)' : 'var(--border-subtle)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 10,
            }}
          >
            <div style={{ fontSize: 13 }}>
              {source ? (
                <>
                  <strong>{source.file.name}</strong> ({source.width} × {source.height} px •{' '}
                  {formatBytes(source.file.size)})
                </>
              ) : (
                <span style={{ color: 'var(--text-secondary)' }}>
                  Drag &amp; drop an image here (PNG, JPG, JPEG, WebP, AVIF) or choose a file.
                </span>
              )}
            </div>
            <label className="btn-secondary" style={{ cursor: 'pointer' }}>
              <Upload size={14} />
              <span>{source ? 'Change Image' : 'Select Image'}</span>
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp,image/avif"
                style={{ display: 'none' }}
                onChange={(e) => handleSelectSingleImage(e.target.files?.[0])}
              />
            </label>
          </div>
        )}

        {/* 1. IMAGE COMPRESSOR */}
        {tool === 'compress' && source && (
          <div className="card" style={{ display: 'grid', gap: 12 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <span style={{ fontSize: 12.5, fontWeight: 600 }}>Quality: {Math.round(compQuality * 100)}%</span>
              <input
                type="range"
                min={0.1}
                max={0.95}
                step={0.05}
                value={compQuality}
                onChange={(e) => setCompQuality(Number(e.target.value))}
              />
              {[
                { label: 'High Compression (45%)', q: 0.45 },
                { label: 'Balanced (75%)', q: 0.75 },
                { label: 'High Quality (90%)', q: 0.9 },
              ].map((p) => (
                <button
                  key={p.label}
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '4px 9px', fontSize: 11.5 }}
                  onClick={() => setCompQuality(p.q)}
                >
                  {p.label}
                </button>
              ))}
              <button type="button" className="btn-primary" onClick={runCompress}>
                <Minimize2 size={14} />
                <span>Compress Image</span>
              </button>
            </div>
            {compOutput && (
              <div style={{ display: 'grid', gap: 10 }}>
                <div style={{ fontSize: 13 }}>
                  Original: <strong>{formatBytes(source.file.size)}</strong> → Compressed:{' '}
                  <strong>{formatBytes(compOutput.size)}</strong> (
                  <strong>
                    {Math.max(0, Math.round(((source.file.size - compOutput.size) / source.file.size) * 100))}% saved
                  </strong>
                  )
                </div>
                <img src={compOutput.url} alt="Compressed" style={{ maxWidth: '100%', maxHeight: 340, objectFit: 'contain', borderRadius: 8 }} />
                <div>
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() =>
                      triggerBlobDownload(
                        compOutput.blob,
                        `compressed-${source.file.name.replace(/\.[^.]+$/, '')}.${compOutput.mime.split('/')[1].replace('jpeg', 'jpg')}`
                      )
                    }
                  >
                    <Download size={14} />
                    <span>Download Compressed</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* 2. IMAGE RESIZER */}
        {tool === 'resize' && source && (
          <div className="card" style={{ display: 'grid', gap: 12 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <label style={{ fontSize: 12 }}>
                Width:
                <input
                  type="number"
                  className="form-input"
                  style={{ width: 90, marginLeft: 6 }}
                  value={resW}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setResW(v);
                    if (lockAspect && source.width) setResH(Math.round((v * source.height) / source.width));
                  }}
                />
              </label>
              <label style={{ fontSize: 12 }}>
                Height:
                <input
                  type="number"
                  className="form-input"
                  style={{ width: 90, marginLeft: 6 }}
                  value={resH}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setResH(v);
                    if (lockAspect && source.height) setResW(Math.round((v * source.width) / source.height));
                  }}
                />
              </label>
              <label style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <input type="checkbox" checked={lockAspect} onChange={(e) => setLockAspect(e.target.checked)} />
                Lock Aspect Ratio
              </label>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {[25, 50, 75, 150].map((pct) => (
                <button
                  key={pct}
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '4px 8px', fontSize: 11.5 }}
                  onClick={() => {
                    setResW(Math.round((source.width * pct) / 100));
                    setResH(Math.round((source.height * pct) / 100));
                  }}
                >
                  {pct}%
                </button>
              ))}
              {[
                [1920, 1080],
                [1280, 720],
                [1080, 1080],
                [800, 600],
              ].map(([pw, ph]) => (
                <button
                  key={`${pw}x${ph}`}
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '4px 8px', fontSize: 11.5 }}
                  onClick={() => {
                    setLockAspect(false);
                    setResW(pw);
                    setResH(ph);
                  }}
                >
                  {pw}×{ph}
                </button>
              ))}
              <button type="button" className="btn-secondary" style={{ padding: '4px 8px', fontSize: 11.5 }} onClick={() => setResRotate((r) => (r + 90) % 360)}>
                <RotateCw size={12} /> Rotate 90°
              </button>
              <button type="button" className="btn-secondary" style={{ padding: '4px 8px', fontSize: 11.5 }} onClick={() => setResFlipH((v) => !v)}>
                <FlipHorizontal size={12} /> Flip H
              </button>
              <button type="button" className="btn-secondary" style={{ padding: '4px 8px', fontSize: 11.5 }} onClick={() => setResFlipV((v) => !v)}>
                <FlipVertical size={12} /> Flip V
              </button>
              <label style={{ fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                Crop %:
                <input type="range" min={0} max={40} value={resCropPct} onChange={(e) => setResCropPct(Number(e.target.value))} />
              </label>
            </div>
            <div>
              <button type="button" className="btn-primary" onClick={runResize}>
                Apply Resize &amp; Transform
              </button>
            </div>
            {resOutput && (
              <div style={{ display: 'grid', gap: 8 }}>
                <div style={{ fontSize: 12.5 }}>
                  Output: {resOutput.width} × {resOutput.height} px • {formatBytes(resOutput.blob.size)}
                </div>
                <img src={resOutput.url} alt="Resized" style={{ maxWidth: '100%', maxHeight: 320, objectFit: 'contain' }} />
                <div>
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => triggerBlobDownload(resOutput.blob, `resized-${source.file.name}`)}
                  >
                    <Download size={14} /> Download Resized
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* 3. BACKGROUND REMOVER */}
        {tool === 'bg-remove' && source && (
          <div className="card" style={{ display: 'grid', gap: 12 }}>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Local browser-based edge-colour segmentation (works best on solid or high-contrast backgrounds; no paid APIs).
            </div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
              <label style={{ fontSize: 12.5 }}>
                Tolerance: {bgTolerance}
                <input type="range" min={10} max={100} value={bgTolerance} onChange={(e) => setBgTolerance(Number(e.target.value))} style={{ marginLeft: 8 }} />
              </label>
              <label style={{ fontSize: 12.5 }}>
                Background:
                <select className="form-input" style={{ width: 'auto', marginLeft: 6 }} value={bgReplaceColor} onChange={(e) => setBgReplaceColor(e.target.value)}>
                  <option value="transparent">Transparent PNG</option>
                  <option value="#ffffff">White (#FFFFFF)</option>
                  <option value="#0f172a">Dark Navy (#0F172A)</option>
                  <option value="#2563eb">Blue (#2563EB)</option>
                </select>
              </label>
              <button type="button" className="btn-primary" onClick={runBgRemove}>
                <Scissors size={14} /> Remove Background
              </button>
            </div>
            {bgOutput && (
              <div style={{ display: 'grid', gap: 8 }}>
                <div style={{ padding: 10, background: 'repeating-conic-gradient(#e5e7eb 0% 25%, #fff 0% 50%) 50% / 16px 16px', borderRadius: 8 }}>
                  <img src={bgOutput.url} alt="Background removed" style={{ maxWidth: '100%', maxHeight: 320, objectFit: 'contain', display: 'block' }} />
                </div>
                <div>
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => triggerBlobDownload(bgOutput.blob, `nobg-${source.file.name.replace(/\.[^.]+$/, '')}.png`)}
                  >
                    <Download size={14} /> Download PNG
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* 4. WATERMARK CLEANUP */}
        {tool === 'watermark' && source && (
          <div className="card" style={{ display: 'grid', gap: 12 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, fontWeight: 600 }}>
              <input type="checkbox" checked={wmOwned} onChange={(e) => setWmOwned(e.target.checked)} />
              <span>I confirm I own or am authorized to edit this image (do not remove third-party copyright marks without authorization).</span>
            </label>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
              <label style={{ fontSize: 12.5 }}>
                Brush Size: {wmBrush}px
                <input type="range" min={6} max={50} value={wmBrush} onChange={(e) => setWmBrush(Number(e.target.value))} style={{ marginLeft: 8 }} />
              </label>
              <button type="button" className="btn-primary" onClick={runWatermarkInpaint}>
                <Eraser size={14} /> Clean Painted Region
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  if (wmCanvasRef.current && wmMaskRef.current) {
                    wmCanvasRef.current.getContext('2d').drawImage(source.img, 0, 0);
                    wmMaskRef.current.getContext('2d').clearRect(0, 0, source.width, source.height);
                    setWmAfterUrl('');
                  }
                }}
              >
                <RefreshCw size={13} /> Reset Mask
              </button>
            </div>
            <div className="responsive-two-col">
              <div>
                <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>Before / Paint Mask</div>
                <canvas
                  ref={wmCanvasRef}
                  onMouseDown={(e) => {
                    setWmDrawing(true);
                    paintWmMask(e);
                  }}
                  onMouseMove={paintWmMask}
                  onMouseUp={() => setWmDrawing(false)}
                  onMouseLeave={() => setWmDrawing(false)}
                  style={{ width: '100%', borderRadius: 8, border: '1px solid var(--border-subtle)', cursor: 'crosshair' }}
                />
              </div>
              <div>
                <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>After Cleanup Preview</div>
                {wmAfterUrl ? (
                  <div style={{ display: 'grid', gap: 8 }}>
                    <img src={wmAfterUrl} alt="Cleaned" style={{ width: '100%', borderRadius: 8, border: '1px solid var(--border-subtle)' }} />
                    <a href={wmAfterUrl} download={`cleaned-${source.file.name.replace(/\.[^.]+$/, '')}.png`} className="btn-primary" style={{ textDecoration: 'none', justifyContent: 'center' }}>
                      <Download size={14} /> Download Cleaned PNG
                    </a>
                  </div>
                ) : (
                  <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Paint over the region on the left and click &ldquo;Clean Painted Region&rdquo;.</div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* 5. IMAGE FORMAT CONVERTER */}
        {tool === 'convert' && (
          <div className="card" style={{ display: 'grid', gap: 12 }}>
            <div className="form-field">
              <label className="form-label">Select Images for Batch Conversion</label>
              <input
                type="file"
                multiple
                accept="image/png,image/jpeg,image/webp,image/avif"
                className="form-input"
                onChange={(e) => {
                  setBatchFiles(Array.from(e.target.files || []));
                  setConvResults([]);
                }}
              />
            </div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
              <label style={{ fontSize: 12.5 }}>
                Output Format:
                <select className="form-input" style={{ width: 'auto', marginLeft: 6 }} value={targetFormat} onChange={(e) => setTargetFormat(e.target.value)}>
                  <option value="image/png">PNG</option>
                  <option value="image/jpeg">JPG / JPEG</option>
                  <option value="image/webp">WebP</option>
                  {avifSupported && <option value="image/avif">AVIF</option>}
                </select>
              </label>
              <label style={{ fontSize: 12.5 }}>
                Quality: {Math.round(convQuality * 100)}%
                <input type="range" min={0.2} max={1} step={0.05} value={convQuality} onChange={(e) => setConvQuality(Number(e.target.value))} style={{ marginLeft: 6 }} />
              </label>
              <button type="button" className="btn-primary" disabled={!batchFiles.length} onClick={runBatchConvert}>
                <ImageIcon size={14} /> Convert {batchFiles.length || ''} Image(s)
              </button>
            </div>
            {!avifSupported && (
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                Note: Your current browser does not support client-side AVIF encoding; PNG, JPG/JPEG, and WebP are available.
              </div>
            )}
            {convResults.length > 0 && (
              <div style={{ display: 'grid', gap: 6 }}>
                {convResults.map((r, i) => (
                  <div key={i} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 8, border: '1px solid var(--border-subtle)', borderRadius: 6, fontSize: 12.5 }}>
                    <span><strong>{r.name}</strong> ({formatBytes(r.size)})</span>
                    <button type="button" className="btn-secondary" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => triggerBlobDownload(r.blob, r.name)}>
                      <Download size={12} /> Download
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* 6. PHOTO EDITOR */}
        {tool === 'editor' && source && (
          <div className="card" style={{ display: 'grid', gap: 12 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10, fontSize: 12 }}>
              <label>Brightness ({edState.brightness}%)<input type="range" min={30} max={200} value={edState.brightness} onChange={(e) => updateEditor({ brightness: Number(e.target.value) })} style={{ width: '100%' }} /></label>
              <label>Contrast ({edState.contrast}%)<input type="range" min={30} max={200} value={edState.contrast} onChange={(e) => updateEditor({ contrast: Number(e.target.value) })} style={{ width: '100%' }} /></label>
              <label>Saturation ({edState.saturation}%)<input type="range" min={0} max={200} value={edState.saturation} onChange={(e) => updateEditor({ saturation: Number(e.target.value) })} style={{ width: '100%' }} /></label>
              <label>Blur ({edState.blur}px)<input type="range" min={0} max={10} step={0.5} value={edState.blur} onChange={(e) => updateEditor({ blur: Number(e.target.value) })} style={{ width: '100%' }} /></label>
              <label>Crop ({edState.cropPct}%)<input type="range" min={0} max={40} value={edState.cropPct} onChange={(e) => updateEditor({ cropPct: Number(e.target.value) })} style={{ width: '100%' }} /></label>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className={edState.sharpen ? 'btn-primary' : 'btn-secondary'} onClick={() => updateEditor({ sharpen: !edState.sharpen })}>Sharpen</button>
              <button type="button" className="btn-secondary" onClick={() => updateEditor({ rotate: (edState.rotate + 90) % 360 })}><RotateCw size={13} /> Rotate</button>
              <button type="button" className="btn-secondary" onClick={() => updateEditor({ flipH: !edState.flipH })}><FlipHorizontal size={13} /> Flip H</button>
              <button type="button" className="btn-secondary" onClick={() => updateEditor({ flipV: !edState.flipV })}><FlipVertical size={13} /> Flip V</button>
              <button
                type="button"
                className="btn-secondary"
                disabled={!edHistory.length}
                onClick={() => {
                  const prev = edHistory[edHistory.length - 1];
                  if (prev) {
                    setEdHistory((h) => h.slice(0, -1));
                    setEdState(prev);
                  }
                }}
              >
                <Undo2 size={13} /> Undo
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  setEdHistory([]);
                  setEdState({ brightness: 100, contrast: 100, saturation: 100, blur: 0, sharpen: false, rotate: 0, flipH: false, flipV: false, cropPct: 0 });
                }}
              >
                <RotateCcw size={13} /> Reset
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={async () => {
                  if (!edCanvasRef.current) return;
                  const blob = await canvasToBlob(edCanvasRef.current, 'image/png', 1);
                  triggerBlobDownload(blob, `edited-${source.file.name.replace(/\.[^.]+$/, '')}.png`);
                }}
              >
                <Download size={14} /> Download Edited
              </button>
            </div>
            <canvas ref={edCanvasRef} style={{ maxWidth: '100%', maxHeight: 380, objectFit: 'contain', borderRadius: 8, border: '1px solid var(--border-subtle)' }} />
          </div>
        )}
      </div>
    </div>
  );
}
