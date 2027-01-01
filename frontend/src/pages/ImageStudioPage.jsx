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
import { computeUniformUpscaleSize } from '../utils/imageScaleUtils.js';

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

const PHOENIX_MODEL_ID = '@cf/leonardo/phoenix-1.0';
const FLUX_MODEL_ID = '@cf/black-forest-labs/flux-1-schnell';
const DEFAULT_NEGATIVE_PROMPT =
  'duplicate faces, extra limbs, malformed hands, distorted anatomy, blurry details, unwanted text, watermark, signature';

const ASPECT_RATIOS = [
  { id: '1:1', label: 'Square', sub: '(1024x1024)', w: 18, h: 18, targetWidth: 1024, targetHeight: 1024 },
  { id: '16:9', label: 'Landscape', sub: '(1280x720)', w: 22, h: 13, targetWidth: 1280, targetHeight: 720 },
  { id: '3:4', label: 'Portrait', sub: '(768x1024)', w: 14, h: 19, targetWidth: 768, targetHeight: 1024 },
  { id: '9:16', label: 'Mobile Story', sub: '(576x1024)', w: 12, h: 21, targetWidth: 576, targetHeight: 1024 },
  { id: '4:5', label: 'Social', sub: '(832x1024)', w: 15, h: 19, targetWidth: 832, targetHeight: 1024 },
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

async function ensureMatchingAspect(dataUrl, targetWidth, targetHeight) {
  if (!dataUrl) return dataUrl;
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
  // Skip unnecessary cropping when Phoenix natively returns the requested dimensions/ratio
  if (Math.abs(srcRatio - targetRatio) <= 0.03) {
    return dataUrl;
  }
  return cropImageToDimensions(dataUrl, targetWidth, targetHeight);
}

const AVAILABLE_MODELS = [
  {
    id: PHOENIX_MODEL_ID,
    label: 'Leonardo Phoenix 1.0',
    shortLabel: 'Phoenix 1.0',
    badge: 'Phoenix • Steps 1–50',
    desc: 'High prompt adherence with native aspect ratios, negative prompt, seed, guidance (2–10), and steps (1–50). Text-to-image only.',
    capabilities: ['Negative Prompt', 'Seed', 'Guidance 2–10', 'Steps 1–50', 'Aspect Ratios'],
    active: true,
  },
  {
    id: FLUX_MODEL_ID,
    label: 'FLUX.1-schnell',
    shortLabel: 'FLUX.1-schnell',
    badge: 'FLUX • Steps 1–8',
    desc: 'Fast text-to-image generation with steps (1–8). Does not support negative prompt, seed, guidance, custom aspect ratios, or reference images.',
    capabilities: ['Fast Text-to-Image', 'Steps 1–8'],
    unsupported: ['Negative Prompt', 'Seed', 'Guidance', 'Custom Aspect Ratios', 'Reference Images'],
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

  // Advanced Settings (model-specific defaults preserved independently when switching models)
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [negativePrompt, setNegativePrompt] = useState(DEFAULT_NEGATIVE_PROMPT);
  const [seed, setSeed] = useState('');
  const [guidance, setGuidance] = useState(5);
  const [numSteps, setNumSteps] = useState(20);
  const [fluxSteps, setFluxSteps] = useState(4);

  const selectedModelMeta =
    AVAILABLE_MODELS.find((m) => m.id === selectedModelId) || AVAILABLE_MODELS[0];
  const isFluxSelected = selectedModelId === FLUX_MODEL_ID;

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

  // Model Usage Monitor state (non-blocking application telemetry only)
  const [usageData, setUsageData] = useState(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageError, setUsageError] = useState('');
  const [usageLastRefreshed, setUsageLastRefreshed] = useState(null);

  // Inpainting & Edit canvas state
  const editCanvasRef = useRef(null);
  const [brushSize, setBrushSize] = useState(20);
  const [brushColor, setBrushColor] = useState('#ffffff');
  const [isDrawing, setIsDrawing] = useState(false);
  const [brightness, setBrightness] = useState(100);
  const [contrast, setContrast] = useState(100);
  const [editStrokes, setEditStrokes] = useState([]);

  const fileInputRef = useRef(null);
  const generationAbortRef = useRef(null);
  const usageAbortRef = useRef(null);
  const usageReqIdRef = useRef(0);
  const inFlightRef = useRef(false);
  const isMountedRef = useRef(true);

  const fetchUsage = async (modelId = selectedModelId) => {
    usageAbortRef.current?.abort();
    const ac = new AbortController();
    usageAbortRef.current = ac;
    const reqId = ++usageReqIdRef.current;

    if (isMountedRef.current) {
      setUsageLoading(true);
      setUsageError('');
    }

    try {
      const res = await api.getImageUsage(ac.signal, modelId);
      if (!isMountedRef.current || reqId !== usageReqIdRef.current || ac.signal.aborted) return;
      setUsageData(res?.usage || null);
      setUsageLastRefreshed(new Date());
      setUsageError('');
    } catch (err) {
      if (
        ac.signal.aborted ||
        err?.name === 'AbortError' ||
        err?.code === 'REQUEST_CANCELLED' ||
        !isMountedRef.current ||
        reqId !== usageReqIdRef.current
      ) {
        return;
      }
      setUsageError(err?.message || 'Unable to load usage telemetry.');
    } finally {
      if (usageAbortRef.current === ac) usageAbortRef.current = null;
      if (isMountedRef.current && reqId === usageReqIdRef.current) {
        setUsageLoading(false);
      }
    }
  };

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      generationAbortRef.current?.abort();
      generationAbortRef.current = null;
      usageAbortRef.current?.abort();
      usageAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    void fetchUsage(selectedModelId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedModelId]);

  const handleCancelGeneration = () => {
    generationAbortRef.current?.abort();
  };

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

  useEffect(() => {
    return () => {
      if (referencePreview) URL.revokeObjectURL(referencePreview);
    };
  }, [referencePreview]);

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
    if (isFluxSelected) {
      setError(
        `Reference images are not supported by FLUX.1-schnell (${FLUX_MODEL_ID}). Switch to Leonardo Phoenix 1.0 or remove the reference image.`
      );
      return;
    }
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

  const validateClientSettings = (targetModelId = selectedModelId) => {
    if (targetModelId === FLUX_MODEL_ID) {
      const s = Number(fluxSteps);
      if (!Number.isInteger(s) || s < 1 || s > 8) {
        return 'Steps for FLUX.1-schnell must be an integer between 1 and 8.';
      }
      return '';
    }
    const cleanSeed = String(seed || '').trim();
    if (cleanSeed !== '' && (!/^\d+$/.test(cleanSeed) || Number(cleanSeed) < 0 || Number(cleanSeed) > 2147483647)) {
      return 'Seed must be a non-negative integer (0–2147483647).';
    }
    const g = Number(guidance);
    if (!Number.isFinite(g) || g < 2 || g > 10) {
      return 'Guidance must be between 2 and 10.';
    }
    const s = Number(numSteps);
    if (!Number.isInteger(s) || s < 1 || s > 50) {
      return 'Steps (num_steps) must be an integer between 1 and 50.';
    }
    return '';
  };

  const runGeneration = async (customPromptOverride = '') => {
    if (loading || variationsLoading || inFlightRef.current) return null;
    // Capture selected model at start so switching the dropdown mid-run never interrupts or mislabels it
    const activeModelId = selectedModelId;
    const activeIsFlux = activeModelId === FLUX_MODEL_ID;
    const activeModelLabel = activeIsFlux ? 'FLUX.1-schnell' : 'Leonardo Phoenix 1.0';
    const base = (customPromptOverride || prompt).trim();
    if (!base) {
      setError('Please enter a prompt to generate an image.');
      return null;
    }
    if (referenceFile) {
      setError(
        `Reference images are not supported by ${activeModelLabel} (${activeModelId}) in Image Studio. Remove the reference image to generate.`
      );
      return null;
    }
    const settingsErr = validateClientSettings(activeModelId);
    if (settingsErr) {
      setError(settingsErr);
      return null;
    }

    const ratioSpec = ASPECT_RATIOS.find((r) => r.id === aspectRatio) || ASPECT_RATIOS[0];
    const requestParams = activeIsFlux
      ? {
          prompt: base,
          steps: fluxSteps,
          stylePreset: selectedStyle,
          model: FLUX_MODEL_ID,
        }
      : {
          prompt: base,
          negativePrompt,
          seed,
          guidance,
          numSteps,
          width: ratioSpec.targetWidth,
          height: ratioSpec.targetHeight,
          aspectRatio: ratioSpec.id,
          stylePreset: selectedStyle,
          model: PHOENIX_MODEL_ID,
        };

    const ac = new AbortController();
    generationAbortRef.current = ac;
    inFlightRef.current = true;
    setError('');
    setLoading(true);
    setActiveTab('canvas');
    setStatusMessage(`Generating image with ${activeModelLabel} (${activeModelId})...`);
    const startedAt = performance.now();

    try {
      const data = await api.generateImage({
        ...requestParams,
        signal: ac.signal,
      });
      if (!isMountedRef.current) return null;
      const actualModel = data.image?.model || activeModelId;
      let sizedDataUrl = data.image?.dataUrl;
      let dimensionsLabel;
      if (actualModel === FLUX_MODEL_ID) {
        dimensionsLabel = 'Default (FLUX)';
      } else {
        const returnedW = Number(data.image?.settings?.width) || ratioSpec.targetWidth;
        const returnedH = Number(data.image?.settings?.height) || ratioSpec.targetHeight;
        sizedDataUrl = await ensureMatchingAspect(data.image?.dataUrl, returnedW, returnedH);
        dimensionsLabel = `${returnedW} × ${returnedH}`;
      }
      if (!isMountedRef.current) return null;
      const elapsed = data.image?.durationMs || Math.max(100, Math.round(performance.now() - startedAt));
      setGenerationMs(elapsed);
      const item = {
        ...data.image,
        model: actualModel,
        dataUrl: sizedDataUrl,
        mimeType: data.image?.mimeType || 'image/png',
        id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        elapsedSec: (elapsed / 1000).toFixed(1),
        aspectRatio: actualModel === FLUX_MODEL_ID ? 'default' : ratioSpec.id,
        dimensionsLabel,
        ...(actualModel === FLUX_MODEL_ID
          ? { steps: data.image?.settings?.steps ?? fluxSteps }
          : { numSteps, guidance }),
      };
      setGenerated(item);
      setRecentCreations((prev) => [item, ...prev].slice(0, 20));
      setStatusMessage(
        `Image generated successfully with ${actualModel === FLUX_MODEL_ID ? 'FLUX.1-schnell' : 'Leonardo Phoenix 1.0'}.`
      );
      return item;
    } catch (err) {
      if (!isMountedRef.current) return null;
      if (err?.name === 'AbortError' || err?.code === 'REQUEST_CANCELLED' || ac.signal.aborted) {
        setStatusMessage('Generation cancelled.');
        setError('');
        return null;
      }
      setError(err.message || 'Image generation failed.');
      setStatusMessage('');
      return null;
    } finally {
      if (generationAbortRef.current === ac) generationAbortRef.current = null;
      inFlightRef.current = false;
      if (isMountedRef.current) {
        setLoading(false);
        void fetchUsage(selectedModelId);
      }
    }
  };

  const handleGenerate = async (e) => {
    e.preventDefault();
    await runGeneration();
  };

  const handleGenerateVariations = async () => {
    if (loading || variationsLoading || inFlightRef.current) return;
    // Capture selected model at batch start so all variations use the same model and dropdown switches do not interrupt
    const activeModelId = selectedModelId;
    const activeIsFlux = activeModelId === FLUX_MODEL_ID;
    const activeModelLabel = activeIsFlux ? 'FLUX.1-schnell' : 'Leonardo Phoenix 1.0';
    const base = (generated?.prompt || prompt).trim();
    if (!base) {
      setError('Enter a prompt or generate an image first to create variations.');
      return;
    }
    if (referenceFile) {
      setError(
        `Reference images are not supported by ${activeModelLabel} (${activeModelId}) in Image Studio. Remove the reference image to generate variations.`
      );
      return;
    }
    const settingsErr = validateClientSettings(activeModelId);
    if (settingsErr) {
      setError(settingsErr);
      return;
    }

    const variationAngles = [
      'subtle dramatic lighting shift',
      'richer harmonious color grading',
      'slightly wider framing composition',
      'refined studio detail clarity',
    ];

    const ac = new AbortController();
    generationAbortRef.current = ac;
    inFlightRef.current = true;
    setError('');
    setVariationsLoading(true);
    setActiveTab('variations');
    setStatusMessage(`Generating variations with ${activeModelLabel} (${activeModelId})...`);
    const results = [];
    try {
      const ratioSpec = ASPECT_RATIOS.find((r) => r.id === aspectRatio) || ASPECT_RATIOS[0];
      for (const angle of variationAngles) {
        if (ac.signal.aborted || !isMountedRef.current) break;
        const varPayload = activeIsFlux
          ? {
              prompt: `${base}, ${angle}`,
              steps: fluxSteps,
              stylePreset: selectedStyle,
              model: FLUX_MODEL_ID,
              signal: ac.signal,
            }
          : {
              prompt: `${base}, ${angle}`,
              negativePrompt,
              seed,
              guidance,
              numSteps,
              width: ratioSpec.targetWidth,
              height: ratioSpec.targetHeight,
              aspectRatio: ratioSpec.id,
              stylePreset: selectedStyle,
              model: PHOENIX_MODEL_ID,
              signal: ac.signal,
            };
        const data = await api.generateImage(varPayload);
        if (!isMountedRef.current) break;
        const actualModel = data.image?.model || activeModelId;
        let sizedDataUrl = data.image?.dataUrl;
        let dimensionsLabel;
        if (actualModel === FLUX_MODEL_ID) {
          dimensionsLabel = 'Default (FLUX)';
        } else {
          const returnedW = Number(data.image?.settings?.width) || ratioSpec.targetWidth;
          const returnedH = Number(data.image?.settings?.height) || ratioSpec.targetHeight;
          sizedDataUrl = await ensureMatchingAspect(data.image?.dataUrl, returnedW, returnedH);
          dimensionsLabel = `${returnedW} × ${returnedH}`;
        }
        if (!isMountedRef.current) break;
        const item = {
          ...data.image,
          model: actualModel,
          dataUrl: sizedDataUrl,
          mimeType: data.image?.mimeType || 'image/png',
          id: `var-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          elapsedSec: ((data.image?.durationMs || 1000) / 1000).toFixed(1),
          aspectRatio: actualModel === FLUX_MODEL_ID ? 'default' : ratioSpec.id,
          dimensionsLabel,
          ...(actualModel === FLUX_MODEL_ID
            ? { steps: data.image?.settings?.steps ?? fluxSteps }
            : { numSteps, guidance }),
          label: angle,
        };
        results.push(item);
        setVariations([...results]);
      }
      if (isMountedRef.current && ac.signal.aborted) {
        setStatusMessage(
          results.length > 0
            ? `Cancelled. Preserved ${results.length} completed variation(s).`
            : 'Variation generation cancelled.'
        );
      } else if (isMountedRef.current && results.length > 0) {
        setStatusMessage(`Generated ${results.length} variation(s) with ${activeModelLabel}.`);
      }
    } catch (err) {
      if (!isMountedRef.current) return;
      if (err?.name === 'AbortError' || err?.code === 'REQUEST_CANCELLED' || ac.signal.aborted) {
        setStatusMessage(
          results.length > 0
            ? `Cancelled. Preserved ${results.length} completed variation(s).`
            : 'Variation generation cancelled.'
        );
        setError('');
      } else {
        setError(
          results.length > 0
            ? `Saved ${results.length} variation(s) before stopping: ${err.message || 'Generation failed.'}`
            : err.message || 'Failed to generate variations.'
        );
      }
    } finally {
      if (generationAbortRef.current === ac) generationAbortRef.current = null;
      inFlightRef.current = false;
      if (isMountedRef.current) {
        setVariationsLoading(false);
        void fetchUsage(selectedModelId);
      }
    }
  };

  const handleUpscale2x = async () => {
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
      const scaled = computeUniformUpscaleSize(img.width, img.height, 2048, 2);
      if (scaled.scale <= 1) {
        setStatusMessage(`Image is already at the maximum ${scaled.width}×${scaled.height} HD resolution.`);
        return;
      }
      const targetW = scaled.width;
      const targetH = scaled.height;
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
      setStatusMessage(
        scaled.capped
          ? `Upscaled image uniformly to ${targetW}×${targetH} (capped at 2048px max edge).`
          : `Upscaled image 2× to ${targetW}×${targetH}.`
      );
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
                Generate and edit images using Cloudflare Workers AI — {selectedModelMeta.label}{' '}
                (both models share the same account-level daily Neurons allowance).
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
              <span className="img-studio-fast-badge">
                {selectedModelMeta.badge}
              </span>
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
              <strong style={{ fontSize: 13.5 }}>Configured Image Generation Models</strong>
              <button
                type="button"
                className="btn-ghost"
                style={{ padding: 4 }}
                onClick={() => setShowModelsModal(false)}
              >
                <X size={14} />
              </button>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              Manual selection only (no automatic fallback). Both models share the same Cloudflare
              Workers AI account-level Neurons allowance.
            </div>
            {AVAILABLE_MODELS.map((m) => {
              const isSelected = m.id === selectedModelId;
              return (
                <div
                  key={m.id}
                  className="img-studio-model-row"
                  style={{
                    borderColor: isSelected ? 'var(--accent-primary)' : undefined,
                    cursor: 'pointer',
                  }}
                  onClick={() => setSelectedModelId(m.id)}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>
                      {m.label}{' '}
                      <code style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-muted)' }}>
                        {m.id}
                      </code>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{m.desc}</div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
                      Supported: {m.capabilities.join(' • ')}
                      {m.unsupported?.length ? ` | Unsupported: ${m.unsupported.join(', ')}` : ''}
                    </div>
                  </div>
                  <span className="img-studio-fast-badge">
                    {isSelected ? 'Selected' : m.shortLabel}
                  </span>
                </div>
              );
            })}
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
              {isFluxSelected && (
                <div
                  style={{
                    fontSize: 11.5,
                    color: 'var(--text-secondary)',
                    background: 'rgba(99, 102, 241, 0.08)',
                    border: '1px solid rgba(99, 102, 241, 0.2)',
                    borderRadius: 8,
                    padding: '6px 9px',
                    marginBottom: 8,
                  }}
                >
                  FLUX.1-schnell (<code>{FLUX_MODEL_ID}</code>) uses Cloudflare&apos;s default output size. Custom aspect ratios apply to Leonardo Phoenix 1.0 only.
                </div>
              )}
              <div className="img-studio-ratios" style={isFluxSelected ? { opacity: 0.55 } : undefined}>
                {ASPECT_RATIOS.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    disabled={isFluxSelected}
                    aria-disabled={isFluxSelected}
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

              <div
                style={{
                  fontSize: 11.5,
                  color: 'var(--text-secondary)',
                  background: 'rgba(99, 102, 241, 0.08)',
                  border: '1px solid rgba(99, 102, 241, 0.2)',
                  borderRadius: 8,
                  padding: '6px 9px',
                  marginBottom: 8,
                }}
              >
                {isFluxSelected ? (
                  <>
                    Active FLUX.1-schnell (<code>{FLUX_MODEL_ID}</code>) is text-to-image only and does not accept reference images. Uploads are disabled while FLUX is selected.
                  </>
                ) : (
                  <>
                    Active Leonardo Phoenix 1.0 (<code>{PHOENIX_MODEL_ID}</code>) supports text-to-image only. Attached reference images remain available for Inpaint / Edit.
                  </>
                )}
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                disabled={isFluxSelected}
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
                  className={`doc-studio-dropzone ${isDragging && !isFluxSelected ? 'dragging' : ''}`}
                  style={{
                    padding: '14px 12px',
                    opacity: isFluxSelected ? 0.55 : 1,
                    cursor: isFluxSelected ? 'not-allowed' : 'pointer',
                  }}
                  aria-disabled={isFluxSelected}
                  onClick={() => {
                    if (!isFluxSelected) fileInputRef.current?.click();
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (!isFluxSelected) setIsDragging(true);
                  }}
                  onDragLeave={() => setIsDragging(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setIsDragging(false);
                    if (!isFluxSelected) processReferenceFile(e.dataTransfer?.files?.[0]);
                  }}
                >
                  <Upload size={18} color="var(--text-secondary)" />
                  <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                    {isFluxSelected
                      ? 'Reference image uploads disabled on FLUX.1-schnell'
                      : 'Drag & drop reference image here, or browse'}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    (PNG, JPG, WebP)
                  </div>
                </div>
              )}

              <div className="img-studio-influence-row" style={{ opacity: 0.6 }}>
                <div style={{ flex: 1, minWidth: 140 }}>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginBottom: 4 }}>
                    Image Influence / Strength (disabled on {selectedModelMeta.shortLabel} text-to-image)
                  </div>
                  <input
                    type="range"
                    min={10}
                    max={100}
                    value={imageStrength}
                    onChange={(e) => setImageStrength(Number(e.target.value))}
                    disabled
                    aria-disabled="true"
                    style={{ width: '100%' }}
                  />
                </div>
                <label className="img-studio-toggle-label">
                  <span>Use as Pose Reference / Style Reference</span>
                  <input
                    type="checkbox"
                    checked={useAsPoseStyleRef}
                    onChange={(e) => setUseAsPoseStyleRef(e.target.checked)}
                    disabled
                    aria-disabled="true"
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
                  {isFluxSelected
                    ? `Steps (${fluxSteps}/8) • Negative Prompt, Seed & Guidance not supported on FLUX.1-schnell`
                    : `Negative Prompt • Seed • Guidance (${guidance}) • Steps (${numSteps}/50)`}
                </div>
              ) : isFluxSelected ? (
                <div style={{ display: 'grid', gap: 10, marginTop: 4 }}>
                  <div
                    style={{
                      fontSize: 11.5,
                      color: 'var(--text-secondary)',
                      background: 'rgba(99, 102, 241, 0.08)',
                      border: '1px solid rgba(99, 102, 241, 0.2)',
                      borderRadius: 8,
                      padding: '6px 9px',
                    }}
                  >
                    <strong>FLUX.1-schnell</strong> supports <strong>Steps (1–8)</strong> only.
                    Negative Prompt, Seed, and Guidance are not supported and are not sent to FLUX.
                    Your Phoenix settings are preserved when you switch back.
                  </div>
                  <div className="form-field">
                    <label className="form-label" htmlFor="img-flux-steps">
                      Steps ({fluxSteps} / 8)
                    </label>
                    <input
                      id="img-flux-steps"
                      type="range"
                      min={1}
                      max={8}
                      value={fluxSteps}
                      onChange={(e) => setFluxSteps(Number(e.target.value))}
                    />
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    Cloudflare Workers AI FLUX.1-schnell (<code>{FLUX_MODEL_ID}</code>): steps 1–8 (default 4).
                  </div>
                </div>
              ) : (
                <div style={{ display: 'grid', gap: 10, marginTop: 4 }}>
                  <div className="form-field">
                    <label className="form-label" htmlFor="img-negative-prompt">
                      Negative Prompt (sent separately to Phoenix 1.0)
                    </label>
                    <input
                      id="img-negative-prompt"
                      type="text"
                      className="form-input"
                      value={negativePrompt}
                      onChange={(e) => setNegativePrompt(e.target.value)}
                      placeholder="e.g., duplicate faces, extra limbs, blurry, watermark, text"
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
                        min={0}
                        max={2147483647}
                        step={1}
                        className="form-input"
                        value={seed}
                        onChange={(e) => setSeed(e.target.value)}
                        placeholder="Random"
                      />
                    </div>
                    <div className="form-field">
                      <label className="form-label" htmlFor="img-guidance">
                        Guidance ({guidance})
                      </label>
                      <input
                        id="img-guidance"
                        type="range"
                        min={2}
                        max={10}
                        step={0.5}
                        value={guidance}
                        onChange={(e) => setGuidance(Number(e.target.value))}
                      />
                    </div>
                    <div className="form-field">
                      <label className="form-label" htmlFor="img-steps">
                        Steps ({numSteps} / 50)
                      </label>
                      <input
                        id="img-steps"
                        type="range"
                        min={1}
                        max={50}
                        value={numSteps}
                        onChange={(e) => setNumSteps(Number(e.target.value))}
                      />
                    </div>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    Leonardo Phoenix 1.0 official schema: guidance 2–10, num_steps 1–50 (default 20 to conserve Free-plan neurons).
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

            {(loading || variationsLoading) && (
              <button
                type="button"
                className="btn-secondary"
                style={{ width: '100%', justifyContent: 'center' }}
                onClick={handleCancelGeneration}
              >
                <X size={15} />
                <span>Cancel Active Generation</span>
              </button>
            )}

            <button
              type="submit"
              className="btn-primary img-studio-generate-btn"
              disabled={loading || variationsLoading || !prompt.trim()}
            >
              {loading ? <Loader2 size={16} className="spin" /> : <Sparkles size={16} />}
              <span>{loading ? `Generating with ${selectedModelMeta.shortLabel}...` : 'Generate Image'}</span>
              <span className="img-studio-cost-pill">{selectedModelMeta.shortLabel}</span>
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
                          &bull;{' '}
                          {generated.model === FLUX_MODEL_ID
                            ? `${generated.upscaledLabel || `Steps ${generated.steps ?? 4}`} • FLUX.1-schnell`
                            : `${generated.upscaledLabel || generated.dimensionsLabel || '1024 × 1024'} • Leonardo Phoenix 1.0`}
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
                        onClick={handleUpscale2x}
                      >
                        {upscaling ? <Loader2 size={14} className="spin" /> : <Maximize2 size={14} />}
                        <span>Upscale 2x</span>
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
                      Generate up to 4 stylistic variations using <strong>{selectedModelMeta.label}</strong> (subject to Cloudflare service limits and availability).
                    </div>
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={
                        variationsLoading ||
                        loading ||
                        (!prompt.trim() && !generated?.prompt)
                      }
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

            {/* Model Usage Monitor (non-blocking application telemetry) */}
            <section className="card img-studio-card" aria-label="Model Usage Monitor">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  flexWrap: 'wrap',
                  marginBottom: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 13.5, fontWeight: 600 }}>Model Usage Monitor</span>
                  {usageData?.utcDay && (
                    <span className="img-studio-fast-badge">{usageData.utcDay} UTC</span>
                  )}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    {usageLoading
                      ? 'Refreshing...'
                      : usageLastRefreshed
                        ? `Last refreshed: ${usageLastRefreshed.toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                            second: '2-digit',
                          })}`
                        : 'Not yet refreshed'}
                  </span>
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ padding: '4px 10px', fontSize: 12 }}
                    disabled={usageLoading}
                    onClick={() => fetchUsage(selectedModelId)}
                  >
                    <RefreshCw size={12} className={usageLoading ? 'spin' : ''} />
                    <span>Refresh</span>
                  </button>
                </div>
              </div>

              {usageError && (
                <div
                  className="alert alert-error"
                  style={{ fontSize: 12, padding: '6px 10px', marginBottom: 8 }}
                >
                  <AlertCircle size={14} style={{ flexShrink: 0 }} />
                  <span>{usageError}</span>
                </div>
              )}

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
                  gap: 10,
                }}
              >
                {AVAILABLE_MODELS.map((m) => {
                  const stats =
                    usageData?.byModel?.[m.id] ||
                    (usageData?.model === m.id
                      ? {
                          userGeneratedToday: usageData.userGeneratedToday ?? 0,
                          globalGeneratedToday: usageData.globalGeneratedToday ?? 0,
                          userFailedToday: usageData.userFailedToday ?? 0,
                          globalFailedToday: usageData.globalFailedToday ?? 0,
                        }
                      : {
                          userGeneratedToday: 0,
                          globalGeneratedToday: 0,
                          userFailedToday: 0,
                          globalFailedToday: 0,
                        });
                  const isActive = m.id === selectedModelId;
                  return (
                    <div
                      key={m.id}
                      style={{
                        border: `1px solid ${isActive ? 'var(--accent-primary)' : 'var(--border-color)'}`,
                        borderRadius: 10,
                        padding: '10px 12px',
                        background: 'var(--bg-secondary)',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 6,
                          marginBottom: 6,
                        }}
                      >
                        <strong style={{ fontSize: 12.5 }}>{m.label}</strong>
                        {isActive && <span className="img-studio-fast-badge">Active</span>}
                      </div>
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          fontSize: 12,
                          color: 'var(--text-secondary)',
                          marginBottom: 3,
                        }}
                      >
                        <span>Completed (You / App)</span>
                        <strong>
                          {stats.userGeneratedToday ?? 0} / {stats.globalGeneratedToday ?? 0}
                        </strong>
                      </div>
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          fontSize: 12,
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <span>Failed (You / App)</span>
                        <strong>
                          {stats.userFailedToday ?? 0} / {stats.globalFailedToday ?? 0}
                        </strong>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 8 }}>
                Application telemetry only (today UTC) — not actual Cloudflare Neurons consumption
                or remaining allowance.
              </div>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
