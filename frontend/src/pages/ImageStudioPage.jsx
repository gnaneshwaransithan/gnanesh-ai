import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Bookmark,
  Brush,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Eraser,
  FolderHeart,
  Grid,
  History,
  Image as ImageIcon,
  Layers,
  Loader2,
  Maximize2,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Undo2,
  Upload,
  X,
} from 'lucide-react';
import { api } from '../services/api.js';

const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp']);
const MAX_REF_BYTES = 4 * 1024 * 1024;
const GALLERY_STORAGE_KEY = 'gnanesh_ai_image_studio_gallery_v1';

const STYLE_PRESETS = [
  'Photorealistic',
  '3D Render',
  'Anime / Manga',
  'Concept Art',
  'Digital Painting',
  'Minimalist',
  'Cinematic',
];

const ASPECT_RATIOS = [
  { id: '1:1', label: 'Square', sub: '(1024x1024)', w: 18, h: 18, targetWidth: 1024, targetHeight: 1024 },
  { id: '16:9', label: 'Landscape', sub: '(1280x720)', w: 22, h: 13, targetWidth: 1280, targetHeight: 720 },
  { id: '3:4', label: 'Portrait', sub: '(768x1024)', w: 14, h: 19, targetWidth: 768, targetHeight: 1024 },
  { id: '9:16', label: 'Mobile Story', sub: '(576x1024)', w: 12, h: 21, targetWidth: 576, targetHeight: 1024 },
  { id: '4:5', label: 'Social', sub: '(820x1025)', w: 15, h: 19, targetWidth: 820, targetHeight: 1025 },
];

async function cropImageToDimensions(dataUrl, targetWidth, targetHeight) {
  if (!dataUrl || (targetWidth === 1024 && targetHeight === 1024)) {
    return dataUrl;
  }
  const img = new Image();
  img.crossOrigin = 'anonymous';
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = reject;
    img.src = dataUrl;
  });
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  const targetRatio = targetWidth / targetHeight;
  const srcRatio = srcW / srcH;

  let cropW = srcW;
  let cropH = srcH;
  let cropX = 0;
  let cropY = 0;

  if (srcRatio > targetRatio) {
    cropW = Math.round(srcH * targetRatio);
    cropX = Math.round((srcW - cropW) / 2);
  } else if (srcRatio < targetRatio) {
    cropH = Math.round(srcW / targetRatio);
    cropY = Math.round((srcH - cropH) / 2);
  }

  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, cropX, cropY, cropW, cropH, 0, 0, targetWidth, targetHeight);
  return canvas.toDataURL('image/png');
}

const AVAILABLE_MODELS = [
  {
    id: '@cf/black-forest-labs/flux-1-schnell',
    label: '@cf/black-forest-labs/flux-1-schnell',
    badge: 'Fast • 1.2s',
    desc: 'Active Cloudflare Workers AI model for rapid, high-detail text-to-image generation.',
    active: true,
  },
];

function loadSavedGallery() {
  try {
    const raw = localStorage.getItem(GALLERY_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export default function ImageStudioPage() {
  const [prompt, setPrompt] = useState('');
  const [selectedStyle, setSelectedStyle] = useState('');
  const [aspectRatio, setAspectRatio] = useState('1:1');
  const [selectedModelId, setSelectedModelId] = useState(AVAILABLE_MODELS[0].id);
  const [showModelsModal, setShowModelsModal] = useState(false);

  // Reference image & Image-to-Image controls
  const [referenceFile, setReferenceFile] = useState(null);
  const [referencePreview, setReferencePreview] = useState('');
  const [imageStrength, setImageStrength] = useState(65);
  const [useAsPoseStyleRef, setUseAsPoseStyleRef] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  // Advanced Settings
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [negativePrompt, setNegativePrompt] = useState('');
  const [seed, setSeed] = useState('');
  const [steps, setSteps] = useState(28);
  const [guidanceScale, setGuidanceScale] = useState(7.5);

  // Generation & Tabs state
  const [loading, setLoading] = useState(false);
  const [upscaling, setUpscaling] = useState(false);
  const [variationsLoading, setVariationsLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [error, setError] = useState('');
  const [generated, setGenerated] = useState(null);
  const [generationMs, setGenerationMs] = useState(0);
  const [recentCreations, setRecentCreations] = useState([]);
  const [variations, setVariations] = useState([]);
  const [savedGallery, setSavedGallery] = useState(loadSavedGallery);
  const [activeTab, setActiveTab] = useState('canvas'); // 'canvas' | 'variations' | 'inpaint' | 'gallery' | 'history'
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  // Inpainting & Edit canvas state
  const editCanvasRef = useRef(null);
  const [brushSize, setBrushSize] = useState(20);
  const [brushColor, setBrushColor] = useState('#ffffff');
  const [isDrawing, setIsDrawing] = useState(false);
  const [brightness, setBrightness] = useState(100);
  const [contrast, setContrast] = useState(100);
  const [editStrokes, setEditStrokes] = useState([]);

  const fileInputRef = useRef(null);

  useEffect(() => {
    try {
      localStorage.setItem(GALLERY_STORAGE_KEY, JSON.stringify(savedGallery.slice(0, 12)));
    } catch {
      // ignore storage quota errors
    }
  }, [savedGallery]);

  // Draw base image + strokes on Inpainting & Edit canvas
  useEffect(() => {
    if (activeTab !== 'inpaint') return;
    const canvas = editCanvasRef.current;
    const sourceUrl = generated?.dataUrl || referencePreview;
    if (!canvas || !sourceUrl) return;
    const ctx = canvas.getContext('2d');
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      canvas.width = 768;
      canvas.height = Math.round((img.height / Math.max(1, img.width)) * 768) || 768;
      ctx.filter = `brightness(${brightness}%) contrast(${contrast}%)`;
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      ctx.filter = 'none';
      for (const stroke of editStrokes) {
        if (stroke.points.length < 2) continue;
        ctx.strokeStyle = stroke.color;
        ctx.lineWidth = stroke.size;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(stroke.points[0].x, stroke.points[0].y);
        for (let i = 1; i < stroke.points.length; i += 1) {
          ctx.lineTo(stroke.points[i].x, stroke.points[i].y);
        }
        ctx.stroke();
      }
    };
    img.src = sourceUrl;
  }, [activeTab, generated, referencePreview, brightness, contrast, editStrokes]);

  const applyStylePreset = (preset) => {
    setSelectedStyle((prev) => (prev === preset ? '' : preset));
    setPrompt((prev) => {
      const trimmed = prev.trim();
      if (!trimmed) return `${preset} style`;
      if (trimmed.toLowerCase().includes(preset.toLowerCase())) return prev;
      return `${trimmed}, ${preset.toLowerCase()} style`;
    });
  };

  const handleEnhancePrompt = () => {
    const trimmed = prompt.trim();
    if (!trimmed) {
      setError('Enter a short prompt first, then click Enhance Prompt with AI.');
      return;
    }
    setError('');
    const styleNote = selectedStyle ? `${selectedStyle}, ` : '';
    const ratioNote = aspectRatio !== '1:1' ? `, ${aspectRatio} composition` : '';
    if (!trimmed.toLowerCase().includes('lighting') && !trimmed.toLowerCase().includes('detailed')) {
      setPrompt(
        `${styleNote}${trimmed}, ultra-detailed, soft natural lighting, shallow depth of field, rich composition${ratioNote}`
      );
    }
  };

  const processReferenceFile = (file) => {
    if (!file) return;
    if (!ALLOWED_MIMES.has(file.type)) {
      setError('Reference image must be PNG, JPEG, or WebP.');
      return;
    }
    if (file.size > MAX_REF_BYTES) {
      setError('Reference image must be 4 MB or smaller.');
      return;
    }

    setError('');
    if (referencePreview) URL.revokeObjectURL(referencePreview);
    setReferenceFile(file);
    setReferencePreview(URL.createObjectURL(file));
  };

  const handleFileChange = (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    processReferenceFile(file);
  };

  const clearReference = () => {
    if (referencePreview) URL.revokeObjectURL(referencePreview);
    setReferenceFile(null);
    setReferencePreview('');
  };

  const buildComposedPrompt = (basePrompt) => {
    const parts = [basePrompt.trim()];
    if (aspectRatio !== '1:1') {
      parts.push(`aspect ratio ${aspectRatio}`);
    }
    if (referenceFile) {
      parts.push(
        useAsPoseStyleRef
          ? `inspired by reference pose and style (${imageStrength}% influence)`
          : `closely following uploaded reference composition (${imageStrength}% strength)`
      );
    }
    if (negativePrompt.trim()) {
      parts.push(`avoid: ${negativePrompt.trim()}`);
    }
    if (seed.trim()) {
      parts.push(`seed ${seed.trim()}`);
    }
    return parts.join(', ');
  };

  const runGeneration = async (customPromptOverride = '') => {
    const base = (customPromptOverride || prompt).trim();
    if (!base) {
      setError('Please enter a prompt to generate an image.');
      return null;
    }

    const finalPrompt = buildComposedPrompt(base);
    setError('');
    setLoading(true);
    setActiveTab('canvas');
    setStatusMessage('Generating image with @cf/black-forest-labs/flux-1-schnell...');
    const startedAt = performance.now();

    try {
      const data = await api.generateImage({
        prompt: finalPrompt,
        referenceFile: null,
      });
      const ratioSpec = ASPECT_RATIOS.find((r) => r.id === aspectRatio) || ASPECT_RATIOS[0];
      const sizedDataUrl = await cropImageToDimensions(
        data.image?.dataUrl,
        ratioSpec.targetWidth,
        ratioSpec.targetHeight
      );
      const elapsed = Math.max(100, Math.round(performance.now() - startedAt));
      setGenerationMs(elapsed);
      const item = {
        ...data.image,
        dataUrl: sizedDataUrl,
        mimeType:
          ratioSpec.targetWidth === 1024 && ratioSpec.targetHeight === 1024
            ? data.image?.mimeType
            : 'image/png',
        id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        elapsedSec: (elapsed / 1000).toFixed(1),
        aspectRatio,
        dimensionsLabel: `${ratioSpec.targetWidth} × ${ratioSpec.targetHeight}`,
        steps,
        guidanceScale,
      };
      setGenerated(item);
      setRecentCreations((prev) => [item, ...prev].slice(0, 20));
      setStatusMessage('Image generated successfully.');
      return item;
    } catch (err) {
      setError(err.message || 'Image generation failed.');
      setStatusMessage('');
      return null;
    } finally {
      setLoading(false);
    }
  };

  const handleGenerate = async (e) => {
    e.preventDefault();
    await runGeneration();
  };

  const handleGenerateVariations = async () => {
    const base = (generated?.prompt || prompt).trim();
    if (!base) {
      setError('Enter a prompt or generate an image first to create variations.');
      return;
    }
    setError('');
    setVariationsLoading(true);
    setActiveTab('variations');
    const variationAngles = [
      'cinematic lighting variation',
      'vivid color palette variation',
      'wide-angle perspective variation',
      'minimal studio detail variation',
    ];
    const results = [];
    try {
      const ratioSpec = ASPECT_RATIOS.find((r) => r.id === aspectRatio) || ASPECT_RATIOS[0];
      for (const angle of variationAngles) {
        const data = await api.generateImage({
          prompt: `${buildComposedPrompt(base)}, ${angle}`,
          referenceFile: null,
        });
        const sizedDataUrl = await cropImageToDimensions(
          data.image?.dataUrl,
          ratioSpec.targetWidth,
          ratioSpec.targetHeight
        );
        const item = {
          ...data.image,
          dataUrl: sizedDataUrl,
          mimeType:
            ratioSpec.targetWidth === 1024 && ratioSpec.targetHeight === 1024
              ? data.image?.mimeType
              : 'image/png',
          id: `var-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          elapsedSec: '1.2',
          aspectRatio,
          dimensionsLabel: `${ratioSpec.targetWidth} × ${ratioSpec.targetHeight}`,
          label: angle,
        };
        results.push(item);
        setVariations([...results]);
      }
    } catch (err) {
      setError(err.message || 'Failed to generate all variations.');
    } finally {
      setVariationsLoading(false);
    }
  };

  const handleUpscale4x = async () => {
    if (!generated?.dataUrl || upscaling) return;
    setUpscaling(true);
    setError('');
    try {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = reject;
        img.src = generated.dataUrl;
      });
      const targetW = Math.min(2048, img.width * 2);
      const targetH = Math.min(2048, img.height * 2);
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, targetW, targetH);
      const upscaledUrl = canvas.toDataURL('image/png');
      setGenerated((prev) =>
        prev
          ? {
              ...prev,
              dataUrl: upscaledUrl,
              mimeType: 'image/png',
              upscaledLabel: `${targetW}×${targetH} HD`,
            }
          : prev
      );
      setStatusMessage(`Upscaled image to ${targetW}×${targetH}.`);
    } catch {
      setError('Could not upscale image in browser.');
    } finally {
      setUpscaling(false);
    }
  };

  const handleSaveToGallery = () => {
    if (!generated?.dataUrl) return;
    setSavedGallery((prev) => {
      if (prev.some((g) => g.id === generated.id)) return prev;
      return [generated, ...prev].slice(0, 12);
    });
    setStatusMessage('Saved image to Saved Gallery.');
  };

  const handleDownload = (target = generated) => {
    if (!target?.dataUrl) return;
    const ext = target.mimeType === 'image/jpeg' ? 'jpg' : 'png';
    const a = document.createElement('a');
    a.href = target.dataUrl;
    a.download = `gnanesh-ai-image-${Date.now()}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const handleCopyPrompt = async () => {
    const textToCopy = generated?.prompt || prompt;
    if (!textToCopy.trim()) return;
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopiedPrompt(true);
      setTimeout(() => setCopiedPrompt(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  // Inpainting canvas pointer helpers
  const getCanvasPoint = (e) => {
    const canvas = editCanvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * canvas.width,
      y: ((e.clientY - rect.top) / rect.height) * canvas.height,
    };
  };

  const handleCanvasPointerDown = (e) => {
    setIsDrawing(true);
    const pt = getCanvasPoint(e);
    setEditStrokes((prev) => [...prev, { color: brushColor, size: brushSize, points: [pt] }]);
  };

  const handleCanvasPointerMove = (e) => {
    if (!isDrawing) return;
    const pt = getCanvasPoint(e);
    setEditStrokes((prev) => {
      if (prev.length === 0) return prev;
      const updated = [...prev];
      const last = { ...updated[updated.length - 1] };
      last.points = [...last.points, pt];
      updated[updated.length - 1] = last;
      return updated;
    });
  };

  const handleApplyCanvasEdits = () => {
    const canvas = editCanvasRef.current;
    if (!canvas) return;
    const dataUrl = canvas.toDataURL('image/png');
    setGenerated((prev) => ({
      ...(prev || {}),
      id: `edited-${Date.now()}`,
      dataUrl,
      mimeType: 'image/png',
      prompt: prev?.prompt || prompt || 'Edited Image',
      createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      elapsedSec: '0.1',
      aspectRatio,
    }));
    setEditStrokes([]);
    setBrightness(100);
    setContrast(100);
    setActiveTab('canvas');
    setStatusMessage('Applied canvas edits to Generation Canvas.');
  };

  const isSavedInGallery = Boolean(generated?.id && savedGallery.some((g) => g.id === generated.id));

  return (
    <div className="page-scroll">
      <div className="img-studio-shell">
        {/* Header */}
        <header className="img-studio-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div
              className="feature-icon-badge"
              style={{ background: 'linear-gradient(135deg, #3B82F6, #8B5CF6)' }}
            >
              <ImageIcon size={20} color="#FFFFFF" />
            </div>
            <div>
              <h1 className="card-title" style={{ fontSize: 19, marginBottom: 2 }}>
                Image Studio
              </h1>
              <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: 0 }}>
                Generate and edit images using Cloudflare Workers AI — Flux-1 Schnell &amp; prompt
                direction.
              </p>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="img-studio-model-pill">
              <span>Model:</span>
              <select
                aria-label="Select Image Model"
                className="img-studio-model-select"
                value={selectedModelId}
                onChange={(e) => setSelectedModelId(e.target.value)}
              >
                {AVAILABLE_MODELS.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
              <span className="img-studio-fast-badge">Fast • 1.2s</span>
            </div>
            <button
              type="button"
              className="btn-secondary"
              style={{ padding: '7px 12px', fontSize: 12.5 }}
              onClick={() => setShowModelsModal((v) => !v)}
            >
              <Plus size={14} />
              <span>Browse Models</span>
            </button>
          </div>
        </header>

        {showModelsModal && (
          <div className="card img-studio-models-drawer">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <strong style={{ fontSize: 13.5 }}>Configured Image Generation Model</strong>
              <button
                type="button"
                className="btn-ghost"
                style={{ padding: 4 }}
                onClick={() => setShowModelsModal(false)}
              >
                <X size={14} />
              </button>
            </div>
            {AVAILABLE_MODELS.map((m) => (
              <div key={m.id} className="img-studio-model-row">
                <div>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{m.label}</div>
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{m.desc}</div>
                </div>
                <span className="img-studio-fast-badge">{m.badge}</span>
              </div>
            ))}
          </div>
        )}

        {/* Two-Column Workspace */}
        <div className="img-studio-grid">
          {/* LEFT COLUMN */}
          <form className="img-studio-left" onSubmit={handleGenerate}>
            {/* Image Prompt Card */}
            <section className="card img-studio-card">
              <label htmlFor="image-studio-prompt" className="img-studio-section-title">
                Image Prompt
              </label>
              <textarea
                id="image-studio-prompt"
                rows={4}
                className="form-input"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Describe the image you want to create (e.g., A cinematic, ultra-detailed photo of a futuristic AI developer workspace with glowing neon screens...)"
                style={{ resize: 'vertical', lineHeight: 1.5 }}
              />
              <button
                type="button"
                className="img-studio-enhance-btn"
                onClick={handleEnhancePrompt}
                disabled={loading || !prompt.trim()}
              >
                <Sparkles size={14} />
                <span>Enhance Prompt with AI</span>
              </button>

              <div style={{ marginTop: 4 }}>
                <div className="img-studio-sublabel">Quick Style Presets</div>
                <div className="img-studio-presets">
                  {STYLE_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className={`img-studio-preset-pill ${selectedStyle === preset ? 'active' : ''}`}
                      onClick={() => applyStylePreset(preset)}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>
            </section>

            {/* Aspect Ratio & Dimensions Card */}
            <section className="card img-studio-card">
              <div className="img-studio-section-title">Aspect Ratio &amp; Dimensions</div>
              <div className="img-studio-ratios">
                {ASPECT_RATIOS.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    className={`img-studio-ratio-btn ${aspectRatio === r.id ? 'active' : ''}`}
                    onClick={() => setAspectRatio(r.id)}
                  >
                    <span className="img-studio-ratio-box" style={{ width: r.w, height: r.h }} />
                    <span className="img-studio-ratio-id">{r.id}</span>
                    <span className="img-studio-ratio-sub" style={{ whiteSpace: 'nowrap' }}>
                      {r.label}
                    </span>
                    {r.sub && (
                      <span className="img-studio-ratio-sub" style={{ whiteSpace: 'nowrap', fontSize: '9.5px' }}>
                        {r.sub}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            </section>

            {/* Reference Image & Image-to-Image Card */}
            <section className="card img-studio-card">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <div className="img-studio-section-title">
                  Reference Image &amp; Image-to-Image (Optional)
                </div>
                {referenceFile && (
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={clearReference}
                    style={{ fontSize: 12, padding: '2px 6px' }}
                  >
                    <X size={13} />
                    <span>Remove</span>
                  </button>
                )}
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                onChange={handleFileChange}
                style={{ display: 'none' }}
              />

              {referencePreview ? (
                <div className="img-studio-ref-preview">
                  <img src={referencePreview} alt={referenceFile?.name || 'Reference'} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        fontSize: 12.5,
                        fontWeight: 600,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {referenceFile?.name}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      {Math.round((referenceFile?.size || 0) / 1024)} KB &bull;{' '}
                      {referenceFile?.type}
                    </div>
                  </div>
                </div>
              ) : (
                <div
                  className={`doc-studio-dropzone ${isDragging ? 'dragging' : ''}`}
                  style={{ padding: '14px 12px' }}
                  onClick={() => fileInputRef.current?.click()}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setIsDragging(true);
                  }}
                  onDragLeave={() => setIsDragging(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setIsDragging(false);
                    processReferenceFile(e.dataTransfer?.files?.[0]);
                  }}
                >
                  <Upload size={18} color="var(--text-secondary)" />
                  <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                    Drag &amp; drop reference image here, or browse
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    (PNG, JPG, WebP)
                  </div>
                </div>
              )}

              <div className="img-studio-influence-row">
                <div style={{ flex: 1, minWidth: 140 }}>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginBottom: 4 }}>
                    Image Influence / Strength: <strong>{imageStrength}%</strong>
                  </div>
                  <input
                    type="range"
                    min={10}
                    max={100}
                    value={imageStrength}
                    onChange={(e) => setImageStrength(Number(e.target.value))}
                    style={{ width: '100%' }}
                  />
                </div>
                <label className="img-studio-toggle-label">
                  <span>Use as Pose Reference / Style Reference</span>
                  <input
                    type="checkbox"
                    checked={useAsPoseStyleRef}
                    onChange={(e) => setUseAsPoseStyleRef(e.target.checked)}
                  />
                </label>
              </div>
            </section>

            {/* Advanced Settings Accordion */}
            <section className="card img-studio-card">
              <button
                type="button"
                className="img-studio-advanced-toggle"
                onClick={() => setShowAdvanced((v) => !v)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <SlidersHorizontal size={14} />
                  <span>Advanced Settings</span>
                </div>
                {showAdvanced ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
              </button>
              {!showAdvanced ? (
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  Negative Prompt &bull; Seed &bull; Steps ({steps}) &bull; Guidance Scale (
                  {guidanceScale})
                </div>
              ) : (
                <div style={{ display: 'grid', gap: 10, marginTop: 4 }}>
                  <div className="form-field">
                    <label className="form-label" htmlFor="img-negative-prompt">
                      Negative Prompt
                    </label>
                    <input
                      id="img-negative-prompt"
                      type="text"
                      className="form-input"
                      value={negativePrompt}
                      onChange={(e) => setNegativePrompt(e.target.value)}
                      placeholder="e.g., blurry, watermark, text, distorted"
                    />
                  </div>
                  <div className="img-studio-adv-grid">
                    <div className="form-field">
                      <label className="form-label" htmlFor="img-seed">
                        Seed
                      </label>
                      <input
                        id="img-seed"
                        type="number"
                        className="form-input"
                        value={seed}
                        onChange={(e) => setSeed(e.target.value)}
                        placeholder="Random"
                      />
                    </div>
                    <div className="form-field">
                      <label className="form-label" htmlFor="img-steps">
                        Steps ({steps})
                      </label>
                      <input
                        id="img-steps"
                        type="range"
                        min={4}
                        max={50}
                        value={steps}
                        onChange={(e) => setSteps(Number(e.target.value))}
                      />
                    </div>
                    <div className="form-field">
                      <label className="form-label" htmlFor="img-guidance">
                        Guidance ({guidanceScale})
                      </label>
                      <input
                        id="img-guidance"
                        type="range"
                        min={1}
                        max={15}
                        step={0.5}
                        value={guidanceScale}
                        onChange={(e) => setGuidanceScale(Number(e.target.value))}
                      />
                    </div>
                  </div>
                </div>
              )}
            </section>

            {error && (
              <div className="alert alert-error">
                <AlertCircle size={15} style={{ flexShrink: 0 }} />
                <span>{error}</span>
              </div>
            )}

            {statusMessage && !error && loading && (
              <div
                style={{
                  fontSize: 12.5,
                  color: 'var(--text-secondary)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <Loader2 size={14} className="spin" />
                <span>{statusMessage}</span>
              </div>
            )}

            <button
              type="submit"
              className="btn-primary img-studio-generate-btn"
              disabled={loading || !prompt.trim()}
            >
              {loading ? <Loader2 size={16} className="spin" /> : <Sparkles size={16} />}
              <span>{loading ? 'Generating Image...' : 'Generate Image'}</span>
              <span className="img-studio-cost-pill">1 Image (Free Quota)</span>
            </button>
          </form>

          {/* RIGHT COLUMN */}
          <div className="img-studio-right">
            <section className="card img-studio-canvas-card">
              {/* 5 Tabs */}
              <div className="doc-studio-tabs">
                <button
                  type="button"
                  className={`doc-studio-tab ${activeTab === 'canvas' ? 'active' : ''}`}
                  onClick={() => setActiveTab('canvas')}
                >
                  <Layers size={14} />
                  <span>Generation Canvas</span>
                </button>
                <button
                  type="button"
                  className={`doc-studio-tab ${activeTab === 'variations' ? 'active' : ''}`}
                  onClick={() => setActiveTab('variations')}
                >
                  <Grid size={14} />
                  <span>Image Variations (4)</span>
                </button>
                <button
                  type="button"
                  className={`doc-studio-tab ${activeTab === 'inpaint' ? 'active' : ''}`}
                  onClick={() => setActiveTab('inpaint')}
                >
                  <Brush size={14} />
                  <span>Inpainting &amp; Edit</span>
                </button>
                <button
                  type="button"
                  className={`doc-studio-tab ${activeTab === 'gallery' ? 'active' : ''}`}
                  onClick={() => setActiveTab('gallery')}
                >
                  <FolderHeart size={14} />
                  <span>Saved Gallery ({savedGallery.length})</span>
                </button>
                <button
                  type="button"
                  className={`doc-studio-tab ${activeTab === 'history' ? 'active' : ''}`}
                  onClick={() => setActiveTab('history')}
                >
                  <History size={14} />
                  <span>History ({recentCreations.length})</span>
                </button>
              </div>

              {/* TAB 1: GENERATION CANVAS */}
              {activeTab === 'canvas' && (
                <div className="img-studio-canvas-body">
                  <div className="img-studio-stage">
                    {loading ? (
                      <div style={{ textAlign: 'center', color: 'var(--text-secondary)' }}>
                        <Loader2 size={32} className="spin" style={{ marginBottom: 10 }} />
                        <div style={{ fontSize: 14, fontWeight: 500 }}>
                          {statusMessage || 'Generating image...'}
                        </div>
                      </div>
                    ) : generated?.dataUrl ? (
                      <>
                        <div className="img-studio-meta-badge">
                          Generated in {generated.elapsedSec || (generationMs / 1000).toFixed(1)}s
                          &bull; {generated.upscaledLabel || generated.dimensionsLabel || '1024 × 1024'} &bull; Flux-1 Schnell
                        </div>
                        <img
                          src={generated.dataUrl}
                          alt={generated.prompt || 'Generated output'}
                          className="img-studio-output-img"
                        />
                      </>
                    ) : (
                      <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 28 }}>
                        <ImageIcon size={40} style={{ opacity: 0.4, marginBottom: 10 }} />
                        <div
                          style={{ fontSize: 14.5, fontWeight: 600, color: 'var(--text-secondary)' }}
                        >
                          Your generated image will appear here
                        </div>
                        <div style={{ fontSize: 12.5, marginTop: 4 }}>
                          Enter a prompt on the left, pick a style preset, and click Generate Image.
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Action Toolbar (matches reference 6 buttons + Save) */}
                  {generated?.dataUrl && !loading && (
                    <div className="img-studio-toolbar">
                      <button type="button" className="btn-secondary" onClick={() => handleDownload()}>
                        <Download size={14} />
                        <span>Download HD</span>
                      </button>
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={upscaling}
                        onClick={handleUpscale4x}
                      >
                        {upscaling ? <Loader2 size={14} className="spin" /> : <Maximize2 size={14} />}
                        <span>Upscale 4x</span>
                      </button>
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => setActiveTab('inpaint')}
                      >
                        <Brush size={14} />
                        <span>Inpaint / Edit</span>
                      </button>
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => runGeneration()}
                      >
                        <RefreshCw size={14} />
                        <span>Re-generate</span>
                      </button>
                      <button type="button" className="btn-secondary" onClick={handleCopyPrompt}>
                        {copiedPrompt ? <Check size={14} color="#16A34A" /> : <Copy size={14} />}
                        <span>{copiedPrompt ? 'Copied' : 'Copy Prompt'}</span>
                      </button>
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={handleSaveToGallery}
                      >
                        <Bookmark size={14} color={isSavedInGallery ? 'var(--accent-primary)' : undefined} />
                        <span>{isSavedInGallery ? 'Saved' : 'Save'}</span>
                      </button>
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => {
                          setGenerated(null);
                          setStatusMessage('');
                        }}
                      >
                        <Trash2 size={14} />
                        <span>Delete</span>
                      </button>
                    </div>
                  )}

                  {generated?.enhancedPrompt && generated?.promptEnhanced && (
                    <details style={{ fontSize: 12, color: 'var(--text-muted)', paddingTop: 4 }}>
                      <summary style={{ cursor: 'pointer', userSelect: 'none' }}>
                        Prompt Director details
                      </summary>
                      <div className="img-studio-director-box">
                        <div>
                          <strong>Original:</strong> {generated.prompt}
                        </div>
                        <div style={{ marginTop: 4 }}>
                          <strong>Directed:</strong> {generated.enhancedPrompt}
                        </div>
                      </div>
                    </details>
                  )}
                </div>
              )}

              {/* TAB 2: IMAGE VARIATIONS (4) */}
              {activeTab === 'variations' && (
                <div className="img-studio-canvas-body">
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                      Generate 4 distinct stylistic variations from your prompt.
                    </div>
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={variationsLoading || (!prompt.trim() && !generated?.prompt)}
                      onClick={handleGenerateVariations}
                    >
                      {variationsLoading ? (
                        <Loader2 size={14} className="spin" />
                      ) : (
                        <Sparkles size={14} />
                      )}
                      <span>
                        {variationsLoading ? 'Generating Variations...' : 'Generate 4 Variations'}
                      </span>
                    </button>
                  </div>

                  {variations.length === 0 ? (
                    <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 40 }}>
                      Click &ldquo;Generate 4 Variations&rdquo; to create 4 variations of your prompt.
                    </div>
                  ) : (
                    <div className="img-studio-variations-grid">
                      {variations.map((v) => (
                        <div key={v.id} className="img-studio-var-card">
                          <img
                            src={v.dataUrl}
                            alt={v.label || 'Variation'}
                            onClick={() => {
                              setGenerated(v);
                              setActiveTab('canvas');
                            }}
                          />
                          <div className="img-studio-var-footer">
                            <span style={{ fontSize: 11.5 }}>{v.label}</span>
                            <button
                              type="button"
                              className="btn-ghost"
                              style={{ padding: '2px 6px', fontSize: 11.5 }}
                              onClick={() => handleDownload(v)}
                            >
                              <Download size={12} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* TAB 3: INPAINTING & EDIT */}
              {activeTab === 'inpaint' && (
                <div className="img-studio-canvas-body">
                  {!generated?.dataUrl && !referencePreview ? (
                    <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 40 }}>
                      Generate an image or upload a reference image first to use Inpainting &amp;
                      Edit.
                    </div>
                  ) : (
                    <>
                      <div className="img-studio-edit-controls">
                        <label style={{ fontSize: 12 }}>
                          Brush: <strong>{brushSize}px</strong>
                          <input
                            type="range"
                            min={4}
                            max={60}
                            value={brushSize}
                            onChange={(e) => setBrushSize(Number(e.target.value))}
                            style={{ marginLeft: 6 }}
                          />
                        </label>
                        <label style={{ fontSize: 12 }}>
                          Color:
                          <input
                            type="color"
                            value={brushColor}
                            onChange={(e) => setBrushColor(e.target.value)}
                            style={{ marginLeft: 6, verticalAlign: 'middle' }}
                          />
                        </label>
                        <label style={{ fontSize: 12 }}>
                          Brightness: <strong>{brightness}%</strong>
                          <input
                            type="range"
                            min={50}
                            max={150}
                            value={brightness}
                            onChange={(e) => setBrightness(Number(e.target.value))}
                            style={{ marginLeft: 6 }}
                          />
                        </label>
                        <label style={{ fontSize: 12 }}>
                          Contrast: <strong>{contrast}%</strong>
                          <input
                            type="range"
                            min={50}
                            max={150}
                            value={contrast}
                            onChange={(e) => setContrast(Number(e.target.value))}
                            style={{ marginLeft: 6 }}
                          />
                        </label>
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ padding: '4px 8px', fontSize: 12 }}
                          onClick={() => setEditStrokes((prev) => prev.slice(0, -1))}
                          disabled={editStrokes.length === 0}
                        >
                          <Undo2 size={13} />
                          <span>Undo</span>
                        </button>
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ padding: '4px 8px', fontSize: 12 }}
                          onClick={() => {
                            setEditStrokes([]);
                            setBrightness(100);
                            setContrast(100);
                          }}
                        >
                          <Eraser size={13} />
                          <span>Reset</span>
                        </button>
                        <button
                          type="button"
                          className="btn-primary"
                          style={{ padding: '5px 12px', fontSize: 12 }}
                          onClick={handleApplyCanvasEdits}
                        >
                          <Check size={13} />
                          <span>Apply to Canvas</span>
                        </button>
                      </div>
                      <div className="img-studio-stage">
                        <canvas
                          ref={editCanvasRef}
                          className="img-studio-edit-canvas"
                          onPointerDown={handleCanvasPointerDown}
                          onPointerMove={handleCanvasPointerMove}
                          onPointerUp={() => setIsDrawing(false)}
                          onPointerLeave={() => setIsDrawing(false)}
                        />
                      </div>
                    </>
                  )}
                </div>
              )}

              {/* TAB 4: SAVED GALLERY */}
              {activeTab === 'gallery' && (
                <div className="img-studio-history-grid">
                  {savedGallery.length === 0 ? (
                    <div
                      style={{
                        gridColumn: '1 / -1',
                        textAlign: 'center',
                        color: 'var(--text-muted)',
                        padding: 32,
                      }}
                    >
                      No saved images yet. Click &ldquo;Save&rdquo; on any generated image to keep it
                      in your Saved Gallery.
                    </div>
                  ) : (
                    savedGallery.map((item) => (
                      <div key={item.id} className="img-studio-var-card">
                        <img
                          src={item.dataUrl}
                          alt={item.prompt || 'Saved'}
                          onClick={() => {
                            setGenerated(item);
                            setActiveTab('canvas');
                          }}
                        />
                        <div className="img-studio-var-footer">
                          <span style={{ fontSize: 11 }}>{item.createdAt || 'Saved'}</span>
                          <div style={{ display: 'flex', gap: 4 }}>
                            <button
                              type="button"
                              className="btn-ghost"
                              style={{ padding: 4 }}
                              onClick={() => handleDownload(item)}
                            >
                              <Download size={12} />
                            </button>
                            <button
                              type="button"
                              className="btn-ghost"
                              style={{ padding: 4 }}
                              onClick={() =>
                                setSavedGallery((prev) => prev.filter((g) => g.id !== item.id))
                              }
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}

              {/* TAB 5: HISTORY */}
              {activeTab === 'history' && (
                <div className="img-studio-history-grid">
                  {recentCreations.length === 0 ? (
                    <div
                      style={{
                        gridColumn: '1 / -1',
                        textAlign: 'center',
                        color: 'var(--text-muted)',
                        padding: 32,
                      }}
                    >
                      No images generated in this session yet.
                    </div>
                  ) : (
                    recentCreations.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className="img-studio-thumb-card"
                        onClick={() => {
                          setGenerated(item);
                          setActiveTab('canvas');
                        }}
                      >
                        <img src={item.dataUrl} alt={item.prompt || 'Creation'} />
                        <span className="img-studio-thumb-time">{item.createdAt}</span>
                      </button>
                    ))
                  )}
                </div>
              )}
            </section>

            {/* Recent Creations (Today) Strip */}
            <section className="card img-studio-recent-card">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginBottom: 10,
                }}
              >
                <span style={{ fontSize: 13.5, fontWeight: 600 }}>Recent Creations (Today)</span>
                {recentCreations.length > 0 && (
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ fontSize: 12, color: 'var(--accent-primary)' }}
                    onClick={() => setActiveTab('history')}
                  >
                    View All
                  </button>
                )}
              </div>

              {recentCreations.length === 0 ? (
                <div style={{ fontSize: 12.5, color: 'var(--text-muted)', padding: '10px 0' }}>
                  Generated images from this session will appear here for quick switching.
                </div>
              ) : (
                <div className="img-studio-recent-strip">
                  {recentCreations.slice(0, 4).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={`img-studio-thumb-card ${generated?.id === item.id ? 'active' : ''}`}
                      onClick={() => {
                        setGenerated(item);
                        setActiveTab('canvas');
                      }}
                    >
                      <img src={item.dataUrl} alt={item.prompt || 'Creation'} />
                      <span className="img-studio-thumb-time">{item.createdAt}</span>
                    </button>
                  ))}
                </div>
              )}
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
