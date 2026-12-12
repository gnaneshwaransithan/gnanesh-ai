import React, { useRef, useState } from 'react';
import {
  AlertCircle,
  Download,
  Image as ImageIcon,
  Loader2,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { api } from '../services/api.js';

const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp']);
const MAX_REF_BYTES = 4 * 1024 * 1024;
const SUPPORTS_REFERENCE_IMAGE_EDITING = false; // @cf/black-forest-labs/flux-1-schnell supports text-to-image only

export default function ImageStudioPage() {
  const [prompt, setPrompt] = useState('');
  const [referenceFile, setReferenceFile] = useState(null);
  const [referencePreview, setReferencePreview] = useState('');
  const [loading, setLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [error, setError] = useState('');
  const [generated, setGenerated] = useState(null);
  const fileInputRef = useRef(null);

  const handleFileChange = (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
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

  const clearReference = () => {
    if (referencePreview) URL.revokeObjectURL(referencePreview);
    setReferenceFile(null);
    setReferencePreview('');
  };

  const handleGenerate = async (e) => {
    e.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed) {
      setError('Please enter a prompt to generate an image.');
      return;
    }

    setError('');
    setLoading(true);
    setStatusMessage(
      referenceFile
        ? 'Sending image request to @cf/black-forest-labs/flux-1-schnell...'
        : 'Generating image with @cf/black-forest-labs/flux-1-schnell...'
    );

    try {
      const data = await api.generateImage({
        prompt: trimmed,
        referenceFile: SUPPORTS_REFERENCE_IMAGE_EDITING ? referenceFile : null,
      });
      setGenerated(data.image);
      setStatusMessage('Image generated successfully.');
    } catch (err) {
      setError(err.message || 'Image generation failed.');
      setStatusMessage('');
    } finally {
      setLoading(false);
    }
  };

  const handleDownload = () => {
    if (!generated?.dataUrl) return;
    const ext = generated.mimeType === 'image/jpeg' ? 'jpg' : 'png';
    const a = document.createElement('a');
    a.href = generated.dataUrl;
    a.download = `gnanesh-ai-image-${Date.now()}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  return (
    <div className="page-scroll">
      <div className="page-container" style={{ maxWidth: 1080 }}>
        <div className="card">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 12,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div
                className="feature-icon-badge"
                style={{ background: 'linear-gradient(135deg, #00D2FF, #8B5CF6)' }}
              >
                <ImageIcon size={20} />
              </div>
              <div>
                <h1 className="card-title" style={{ fontSize: 18, marginBottom: 2 }}>
                  Image Studio
                </h1>
                <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                  Generate images using Cloudflare Workers AI&apos;s{' '}
                  <code>@cf/black-forest-labs/flux-1-schnell</code> model.
                </p>
              </div>
            </div>
            <span className="feature-pill">Model: @cf/black-forest-labs/flux-1-schnell</span>
          </div>

          <div
            style={{
              marginTop: 12,
              padding: '9px 12px',
              borderRadius: 'var(--radius-sm)',
              background: 'var(--bg-surface-elevated)',
              border: '1px solid var(--border-subtle)',
              fontSize: 12.5,
              color: 'var(--text-secondary)',
            }}
          >
            Uses Cloudflare Workers AI REST API (<code>@cf/black-forest-labs/flux-1-schnell</code>).
            Uploaded reference images are validated (PNG, JPEG, WebP &le; 4 MB); text-to-image
            prompts work directly without a reference image.
          </div>
        </div>

        <div className="image-studio-grid">
          <form className="card" onSubmit={handleGenerate} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div>
              <label
                htmlFor="image-studio-prompt"
                style={{ display: 'block', fontWeight: 600, fontSize: 13, marginBottom: 6 }}
              >
                Image Prompt
              </label>
              <textarea
                id="image-studio-prompt"
                rows={4}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Describe the image you want to create, or describe edits to your uploaded reference image..."
                style={{ width: '100%', padding: '10px 12px', fontSize: 13.5, resize: 'vertical' }}
              />
            </div>

            <div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginBottom: 6,
                }}
              >
                <span style={{ fontWeight: 600, fontSize: 13 }}>
                  Reference Image Editing
                </span>
                {SUPPORTS_REFERENCE_IMAGE_EDITING && referenceFile && (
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

              {!SUPPORTS_REFERENCE_IMAGE_EDITING ? (
                <div
                  style={{
                    padding: '10px 12px',
                    borderRadius: 'var(--radius-sm)',
                    border: '1px solid var(--border-subtle)',
                    background: 'var(--bg-surface-elevated)',
                    fontSize: 12.5,
                    color: 'var(--text-secondary)',
                  }}
                >
                  Reference-image editing is currently disabled because{' '}
                  <code>@cf/black-forest-labs/flux-1-schnell</code> supports text-to-image
                  generation only. Normal text-to-image generation remains active.
                </div>
              ) : (
                <>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    onChange={handleFileChange}
                    style={{ display: 'none' }}
                  />

                  {referencePreview ? (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 10,
                        padding: 8,
                        borderRadius: 'var(--radius-sm)',
                        border: '1px solid var(--border-subtle)',
                        background: 'var(--bg-surface-elevated)',
                      }}
                    >
                      <img
                        src={referencePreview}
                        alt={referenceFile?.name || 'Reference'}
                        style={{ width: 56, height: 56, objectFit: 'cover', borderRadius: 8 }}
                      />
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
                          {Math.round((referenceFile?.size || 0) / 1024)} KB &bull; {referenceFile?.type}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => fileInputRef.current?.click()}
                      style={{ width: '100%', justifyContent: 'center' }}
                    >
                      <Upload size={14} />
                      <span>Upload Reference Image (PNG, JPG, WebP &le; 4 MB)</span>
                    </button>
                  )}
                </>
              )}
            </div>

            {error && (
              <div className="alert alert-error">
                <AlertCircle size={15} style={{ flexShrink: 0 }} />
                <span>{error}</span>
              </div>
            )}

            {statusMessage && !error && (
              <div
                style={{
                  fontSize: 12.5,
                  color: 'var(--text-secondary)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                {loading && <Loader2 size={14} className="spin" />}
                <span>{statusMessage}</span>
              </div>
            )}

            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <button
                type="submit"
                className="btn-primary"
                disabled={loading || !prompt.trim()}
                style={{ flex: 1 }}
              >
                {loading ? <Loader2 size={15} className="spin" /> : <Sparkles size={15} />}
                <span>{loading ? 'Generating...' : 'Generate Image'}</span>
              </button>
              {(prompt || generated || referenceFile) && (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={loading}
                  onClick={() => {
                    setPrompt('');
                    setError('');
                    setStatusMessage('');
                    setGenerated(null);
                    clearReference();
                  }}
                >
                  <Trash2 size={14} />
                  <span>Reset</span>
                </button>
              )}
            </div>
          </form>

          <div
            className="card"
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              minHeight: 340,
              gap: 12,
            }}
          >
            {loading ? (
              <div style={{ textAlign: 'center', color: 'var(--text-secondary)' }}>
                <Loader2 size={28} className="spin" style={{ marginBottom: 8 }} />
                <div style={{ fontSize: 13.5, fontWeight: 500 }}>
                  {statusMessage || 'Generating image...'}
                </div>
              </div>
            ) : generated?.dataUrl ? (
              <>
                <img
                  src={generated.dataUrl}
                  alt={generated.prompt || 'Generated output'}
                  className="generated-image-preview"
                  style={{ maxHeight: 420, width: '100%', objectFit: 'contain' }}
                />
                {generated.text && (
                  <p style={{ fontSize: 12.5, color: 'var(--text-secondary)', width: '100%' }}>
                    {generated.text}
                  </p>
                )}
                {generated.enhancedPrompt && generated.promptEnhanced && (
                  <details style={{ width: '100%', fontSize: 12, color: 'var(--text-muted)' }}>
                    <summary style={{ cursor: 'pointer', userSelect: 'none' }}>
                      Prompt Director details
                    </summary>
                    <div
                      style={{
                        marginTop: 6,
                        padding: '8px 10px',
                        borderRadius: 'var(--radius-sm)',
                        background: 'var(--bg-surface-elevated)',
                        border: '1px solid var(--border-subtle)',
                        color: 'var(--text-secondary)',
                        lineHeight: 1.45,
                      }}
                    >
                      <div>
                        <strong>Original:</strong> {generated.prompt}
                      </div>
                      <div style={{ marginTop: 4 }}>
                        <strong>Directed:</strong> {generated.enhancedPrompt}
                      </div>
                    </div>
                  </details>
                )}
                <div
                  style={{
                    width: '100%',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    flexWrap: 'wrap',
                  }}
                >
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    {generated.model} &bull; {generated.mimeType}
                  </span>
                  <button type="button" className="btn-primary" onClick={handleDownload}>
                    <Download size={14} />
                    <span>Download Image</span>
                  </button>
                </div>
              </>
            ) : (
              <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 24 }}>
                <ImageIcon size={36} style={{ opacity: 0.45, marginBottom: 8 }} />
                <div style={{ fontSize: 13.5, fontWeight: 500 }}>
                  Your generated image will appear here
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
