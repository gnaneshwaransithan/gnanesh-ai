import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  Edit3,
  Eye,
  FileText,
  Loader2,
  RotateCw,
  Sparkles,
  Square,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { api } from '../services/api.js';

const CATEGORY_OPTIONS = [
  { id: 'auto', label: 'Auto Detect (Recommended)' },
  { id: 'biography', label: 'Biography & Life Story' },
  { id: 'educational_guide', label: 'Educational Guide / Textbook' },
  { id: 'learning_roadmap', label: 'Learning Roadmap' },
  { id: 'mind_map', label: 'Mind Map' },
  { id: 'business_report', label: 'Business Report / Plan' },
  { id: 'project_proposal', label: 'Project Proposal' },
  { id: 'software_architecture', label: 'Software Architecture' },
  { id: 'technical_documentation', label: 'Technical Documentation' },
  { id: 'step_by_step_guide', label: 'Tutorial & Step-by-Step Guide' },
  { id: 'research_document', label: 'Research Document' },
  { id: 'company_profile', label: 'Company Profile' },
  { id: 'marketing_document', label: 'Marketing Document' },
  { id: 'project_plan', label: 'Project Plan' },
];

const MOCK_ADVANCED_DOC = {
  title: 'Mobile Responsive UI Preview Document',
  subtitle: 'Dev-only in-memory preview for Document Studio layout verification',
  categoryName: 'Technical Documentation',
  designProfile: {
    palette: {
      primary: '#4F46E5',
      secondary: '#0EA5E9',
      accent: '#F59E0B',
    },
  },
  metadata: {
    totalWords: 120,
    estimatedPages: 2,
    diagramCount: 0,
  },
  sections: [
    {
      id: 'preview-sec-1',
      heading: 'Responsive Layout & Typography',
      summary: 'Sample section for verifying mobile canvas padding, buttons, and slide navigation.',
      paragraphs: [
        'This preview uses in-memory mock data only when running in Vite dev mode with ?uiPreview=1.',
        'Protected backend APIs are not called in preview mode.',
      ],
      bullets: [
        'Responsive header and zoom controls wrap cleanly on 320px–430px screens.',
        'Paper canvas uses adaptive padding on mobile viewports.',
      ],
    },
  ],
};

export default function AdvancedDocumentCreator({ selectedModel, onExported, previewMode = false }) {
  const [instructions, setInstructions] = useState('');
  const [documentType, setDocumentType] = useState('auto');
  const [requestedPages, setRequestedPages] = useState(5);
  const [language, setLanguage] = useState('auto');
  const [detailLevel, setDetailLevel] = useState('detailed');
  const [designStyle, setDesignStyle] = useState('auto');
  const [includeDiagrams, setIncludeDiagrams] = useState(true);
  const [includeMindMaps, setIncludeMindMaps] = useState(true);
  const [includeRoadmaps, setIncludeRoadmaps] = useState(true);
  const [includeIllustrations, setIncludeIllustrations] = useState(true);

  const [generating, setGenerating] = useState(false);
  const [progress, setProgress] = useState(null);
  const [docData, setDocData] = useState(() => (previewMode ? MOCK_ADVANCED_DOC : null));
  const [activeSlide, setActiveSlide] = useState(0); // 0 = Cover/Overview, 1..N = Section index + 1
  const [zoom, setZoom] = useState(100);
  const [editMode, setEditMode] = useState(false);
  const [regeneratingIdx, setRegeneratingIdx] = useState(null);
  const [exportingFormat, setExportingFormat] = useState('');
  const [lastDownload, setLastDownload] = useState(null);
  const [error, setError] = useState('');
  const [statusMsg, setStatusMsg] = useState('');

  const abortRef = useRef(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const handleGenerate = async () => {
    if (previewMode) {
      setStatusMsg('Dev UI Preview active: showing in-memory mock document (no protected API call made).');
      return;
    }
    if (!instructions.trim() || generating) return;
    setError('');
    setStatusMsg('');
    setLastDownload(null);
    setDocData(null);
    setActiveSlide(0);
    setGenerating(true);
    setProgress({ stage: 'analyzing', message: 'Analyzing topic...', percent: 5 });

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      await api.documents.advancedGenerate(
        {
          instructions: instructions.trim(),
          documentType,
          requestedPages: Math.max(1, Number(requestedPages) || 5),
          language,
          detailLevel,
          designStyle,
          includeDiagrams,
          includeMindMaps,
          includeRoadmaps,
          includeIllustrations,
          model: selectedModel,
        },
        {
          signal: controller.signal,
          onProgress: (ev) => setProgress(ev),
          onDone: (data) => {
            if (data?.document) {
              setDocData(data.document);
              setActiveSlide(0);
              setStatusMsg(
                `Generated "${data.document.title}" (${data.document.sections.length} sections, ~${data.document.metadata?.totalWords || 0} words).`
              );
            }
          },
          onError: (err) => {
            setError(err.message || 'Document generation failed.');
          },
        }
      );
    } catch (err) {
      if (err.name !== 'AbortError') {
        setError(err.message || 'Document generation failed.');
      }
    } finally {
      abortRef.current = null;
      setGenerating(false);
    }
  };

  const handleStop = () => {
    abortRef.current?.abort();
    setGenerating(false);
    setProgress(null);
    setStatusMsg('Generation stopped.');
  };

  const handleRegenerateSection = async (sectionIndex) => {
    if (previewMode) {
      setStatusMsg('Dev UI Preview active: section regeneration disabled in preview mode.');
      return;
    }
    if (!docData || regeneratingIdx !== null) return;
    setError('');
    setStatusMsg('');
    setRegeneratingIdx(sectionIndex);
    try {
      const res = await api.documents.regenerateSection({
        documentData: docData,
        sectionIndex,
        model: selectedModel,
      });
      if (res?.section) {
        setDocData((prev) => {
          if (!prev) return prev;
          const nextSections = [...prev.sections];
          nextSections[sectionIndex] = res.section;
          return { ...prev, sections: nextSections };
        });
        setStatusMsg(`Regenerated Section ${sectionIndex + 1}: "${res.section.heading}".`);
      }
    } catch (err) {
      setError(err.message || 'Failed to regenerate section.');
    } finally {
      setRegeneratingIdx(null);
    }
  };

  const handleDownload = async (format) => {
    if (previewMode) {
      setStatusMsg('Dev UI Preview active: export disabled in preview mode.');
      return;
    }
    if (!docData || exportingFormat) return;
    setError('');
    setExportingFormat(format);
    try {
      const res = await api.documents.exportFile({
        format,
        template: 'professional',
        contentJson: docData,
      });
      setLastDownload(res.generated);
      setStatusMsg(`${format.toUpperCase()} ready (${Math.round((res.generated.sizeBytes || 0) / 1024)} KB).`);
      onExported?.();

      const fallbackName = `${(docData.title || 'document').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.${format}`;
      await api.documents.downloadGenerated(res.generated.downloadUrl, fallbackName);
    } catch (err) {
      setError(err.message || `Failed to export ${format.toUpperCase()}.`);
    } finally {
      setExportingFormat('');
    }
  };

  const updateSectionField = (sectionIndex, field, value) => {
    setDocData((prev) => {
      if (!prev) return prev;
      const next = [...prev.sections];
      next[sectionIndex] = { ...next[sectionIndex], [field]: value };
      return { ...prev, sections: next };
    });
  };

  const totalSlides = docData ? 1 + (docData.sections?.length || 0) : 0;
  const currentSectionIdx = activeSlide > 0 ? activeSlide - 1 : -1;
  const currentSection = currentSectionIdx >= 0 ? docData?.sections?.[currentSectionIdx] : null;
  const palette = docData?.designProfile?.palette || {
    primary: '#4F46E5',
    secondary: '#0891B2',
    accent: '#D97706',
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* Configuration Card */}
      <div className="card form-grid">
        <div className="form-field">
          <label className="form-label">Topic or Detailed Instructions</label>
          <textarea
            className="form-input"
            rows={4}
            placeholder='e.g. "Create a complete biography of Dr. A.P.J. Abdul Kalam from 1931 to 2015" or "Create a 10-page AI Full Stack Developer roadmap with diagrams"'
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            disabled={generating}
          />
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10 }}>
          <div className="form-field">
            <label className="form-label">Document Type</label>
            <select
              className="form-input"
              value={documentType}
              onChange={(e) => setDocumentType(e.target.value)}
              disabled={generating}
            >
              {CATEGORY_OPTIONS.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>

          <div className="form-field">
            <label className="form-label">Requested Pages</label>
            <div style={{ display: 'flex', gap: 6 }}>
              <select
                className="form-input"
                value={[2, 5, 10, 20, 30, 50, 100].includes(Number(requestedPages)) ? Number(requestedPages) : 'custom'}
                onChange={(e) => {
                  if (e.target.value !== 'custom') setRequestedPages(Number(e.target.value));
                }}
                disabled={generating}
                style={{ flex: 1 }}
              >
                {[2, 5, 10, 20, 30, 50, 100].map((p) => (
                  <option key={p} value={p}>
                    {p} Pages
                  </option>
                ))}
                <option value="custom">Custom</option>
              </select>
              <input
                type="number"
                min={1}
                max={200}
                className="form-input"
                value={requestedPages}
                onChange={(e) => setRequestedPages(Math.max(1, Number(e.target.value) || 1))}
                disabled={generating}
                style={{ width: 72 }}
                title="Custom page count"
              />
            </div>
          </div>

          <div className="form-field">
            <label className="form-label">Language</label>
            <select
              className="form-input"
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
              disabled={generating}
            >
              <option value="auto">Auto Detect</option>
              <option value="english">English</option>
              <option value="tamil">Tamil</option>
            </select>
          </div>

          <div className="form-field">
            <label className="form-label">Detail Level</label>
            <select
              className="form-input"
              value={detailLevel}
              onChange={(e) => setDetailLevel(e.target.value)}
              disabled={generating}
            >
              <option value="brief">Brief</option>
              <option value="standard">Standard</option>
              <option value="detailed">Detailed</option>
              <option value="comprehensive">Comprehensive</option>
            </select>
          </div>

          <div className="form-field">
            <label className="form-label">Design Style</label>
            <select
              className="form-input"
              value={designStyle}
              onChange={(e) => setDesignStyle(e.target.value)}
              disabled={generating}
            >
              <option value="auto">Category Auto-Design</option>
              <option value="modern">Modern</option>
              <option value="executive">Executive</option>
              <option value="minimal">Minimal</option>
              <option value="academic">Academic</option>
            </select>
          </div>
        </div>

        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 13 }}>
          {[
            ['Include Diagrams', includeDiagrams, setIncludeDiagrams],
            ['Include Mind Maps', includeMindMaps, setIncludeMindMaps],
            ['Include Roadmaps', includeRoadmaps, setIncludeRoadmaps],
            ['Include Visual Cards', includeIllustrations, setIncludeIllustrations],
          ].map(([label, checked, setter]) => (
            <label key={label} style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={checked}
                onChange={(e) => setter(e.target.checked)}
                disabled={generating}
              />
              <span>{label}</span>
            </label>
          ))}
        </div>

        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn-primary"
            disabled={!instructions.trim() || generating}
            onClick={handleGenerate}
          >
            {generating ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
            <span>{generating ? 'Generating Document...' : 'Generate Document'}</span>
          </button>

          {generating && (
            <button type="button" className="btn-secondary" onClick={handleStop}>
              <Square size={13} />
              <span>Stop</span>
            </button>
          )}
        </div>

        {progress && generating && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, color: 'var(--text-secondary)' }}>
              <span>{progress.message}</span>
              <span>{progress.percent || 0}%</span>
            </div>
            <div style={{ height: 6, borderRadius: 999, background: 'var(--bg-root)', overflow: 'hidden' }}>
              <div
                style={{
                  height: '100%',
                  width: `${Math.min(100, progress.percent || 5)}%`,
                  background: 'var(--accent-primary)',
                  transition: 'width 0.25s ease',
                }}
              />
            </div>
          </div>
        )}
      </div>

      {error && (
        <div className="alert alert-error">
          <AlertCircle size={15} />
          <span>{error}</span>
        </div>
      )}

      {statusMsg && !error && (
        <div className="alert alert-success">
          <Check size={15} />
          <span>{statusMsg}</span>
        </div>
      )}

      {/* Interactive Visual Preview & Export Bar */}
      {docData && (
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15 }}>{docData.title}</div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {docData.categoryName} • {docData.sections.length} Sections • ~{docData.metadata?.totalWords || 0} Words •{' '}
                {docData.metadata?.actualPages
                  ? `${docData.metadata.actualPages}${docData.metadata?.maxPages ? ` / max ${docData.metadata.maxPages}` : ''} PDF Pages`
                  : `~${docData.metadata?.estimatedPages || 1} Pages`}{' '}
                {docData.metadata?.lastContentOccupancyPct != null
                  ? `• Last Page ${docData.metadata.lastContentOccupancyPct}% `
                  : ''}
                • {(docData.metadata?.diagramCount || 0) + (docData.metadata?.imageCount || 0)} Visuals
              </div>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setZoom((z) => Math.max(75, z - 15))}
                title="Zoom Out"
              >
                <ZoomOut size={14} />
              </button>
              <span style={{ fontSize: 12, minWidth: 38, textAlign: 'center' }}>{zoom}%</span>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setZoom((z) => Math.min(130, z + 15))}
                title="Zoom In"
              >
                <ZoomIn size={14} />
              </button>

              <button type="button" className="btn-secondary" onClick={() => setEditMode((m) => !m)}>
                {editMode ? <Eye size={14} /> : <Edit3 size={14} />}
                <span>{editMode ? 'Preview' : 'Edit Content'}</span>
              </button>

              <button
                type="button"
                className="btn-primary"
                disabled={Boolean(exportingFormat)}
                onClick={() => handleDownload('pdf')}
              >
                {exportingFormat === 'pdf' ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
                <span>Download PDF</span>
              </button>

              <button
                type="button"
                className="btn-secondary"
                disabled={Boolean(exportingFormat)}
                onClick={() => handleDownload('docx')}
              >
                {exportingFormat === 'docx' ? <Loader2 size={14} className="spin" /> : <FileText size={14} />}
                <span>Download DOCX</span>
              </button>
            </div>
          </div>

          {(docData.metadata?.limitWarning || docData.metadata?.pageLimitExceeded || docData.metadata?.missingSections?.length > 0) && (
            <div
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: 8,
                padding: '10px 12px',
                borderRadius: 8,
                border: '1px solid rgba(217, 119, 6, 0.45)',
                background: 'rgba(245, 158, 11, 0.12)',
                color: 'var(--text-primary)',
                fontSize: 12.5,
                lineHeight: 1.45,
              }}
            >
              <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 2, color: '#D97706' }} />
              <span>
                {docData.metadata?.limitWarning ||
                  `Missing requested section(s): ${(docData.metadata?.missingSections || []).join(', ')}.`}
              </span>
            </div>
          )}

          {lastDownload && (
            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
              Saved to Generated Files:{' '}
              <button
                type="button"
                className="btn-ghost"
                onClick={() =>
                  api.documents
                    .downloadGenerated(
                      lastDownload.downloadUrl,
                      `${(docData.title || 'document').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.${lastDownload.format || 'pdf'}`
                    )
                    .catch((err) => setError(err.message))
                }
                style={{ color: 'var(--accent-primary)', fontWeight: 600, padding: '2px 4px' }}
              >
                Click here if download did not start automatically
              </button>
            </div>
          )}

          {/* Page / Section Navigation */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setActiveSlide(0)}
                style={activeSlide === 0 ? { borderColor: 'var(--accent-primary)', background: 'var(--accent-muted)' } : undefined}
              >
                Cover & TOC
              </button>
              {docData.sections.map((s, idx) => (
                <button
                  key={s.id || idx}
                  type="button"
                  className="btn-secondary"
                  onClick={() => setActiveSlide(idx + 1)}
                  style={
                    activeSlide === idx + 1
                      ? { borderColor: 'var(--accent-primary)', background: 'var(--accent-muted)' }
                      : undefined
                  }
                >
                  {idx + 1}. {s.heading.slice(0, 22)}{s.heading.length > 22 ? '…' : ''}
                </button>
              ))}
            </div>

            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <button
                type="button"
                className="btn-secondary"
                disabled={activeSlide === 0}
                onClick={() => setActiveSlide((s) => Math.max(0, s - 1))}
              >
                <ChevronLeft size={14} />
              </button>
              <span style={{ fontSize: 12 }}>
                {activeSlide + 1} / {totalSlides}
              </span>
              <button
                type="button"
                className="btn-secondary"
                disabled={activeSlide >= totalSlides - 1}
                onClick={() => setActiveSlide((s) => Math.min(totalSlides - 1, s + 1))}
              >
                <ChevronRight size={14} />
              </button>
            </div>
          </div>

          {/* Paper Canvas */}
          <div style={{ overflowX: 'auto', width: '100%' }}>
            <div
              className="doc-paper-canvas"
              style={{
                background: '#FFFFFF',
                color: '#0F172A',
                borderRadius: 10,
                borderTop: `8px solid ${palette.primary}`,
                transform: zoom !== 100 ? `scale(${zoom / 100})` : undefined,
                transformOrigin: 'top left',
                transition: 'transform 0.15s ease',
              }}
            >
            {activeSlide === 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.1em', color: palette.secondary }}>
                  {docData.categoryName}
                </div>
                {editMode ? (
                  <>
                    <input
                      className="form-input"
                      style={{ background: '#F8FAFC', color: '#0F172A', fontSize: 20, fontWeight: 700 }}
                      value={docData.title}
                      onChange={(e) => setDocData((p) => ({ ...p, title: e.target.value }))}
                    />
                    <input
                      className="form-input"
                      style={{ background: '#F8FAFC', color: '#475569' }}
                      value={docData.subtitle || ''}
                      onChange={(e) => setDocData((p) => ({ ...p, subtitle: e.target.value }))}
                    />
                    <textarea
                      className="form-input"
                      rows={3}
                      style={{ background: '#F8FAFC', color: '#0F172A' }}
                      value={docData.executiveSummary || ''}
                      onChange={(e) => setDocData((p) => ({ ...p, executiveSummary: e.target.value }))}
                    />
                  </>
                ) : (
                  <>
                    <h1 style={{ margin: 0, fontSize: 26, color: palette.primary }}>{docData.title}</h1>
                    {docData.subtitle && <p style={{ margin: 0, fontSize: 15, color: '#475569' }}>{docData.subtitle}</p>}
                    {docData.executiveSummary && (
                      <div style={{ background: '#F8FAFC', borderLeft: `4px solid ${palette.accent}`, padding: '12px 16px', borderRadius: 6, fontSize: 14, lineHeight: 1.6 }}>
                        {docData.executiveSummary}
                      </div>
                    )}
                  </>
                )}

                <div style={{ marginTop: 8 }}>
                  <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 8, color: palette.primary }}>Table of Contents</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {docData.sections.map((s, idx) => (
                      <div
                        key={s.id || idx}
                        onClick={() => setActiveSlide(idx + 1)}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          padding: '6px 10px',
                          borderBottom: '1px dashed #CBD5E1',
                          cursor: 'pointer',
                          fontSize: 13.5,
                        }}
                      >
                        <span><strong>{idx + 1}.</strong> {s.heading}</span>
                        {s.diagram && <span style={{ fontSize: 11, color: palette.secondary }}>{s.diagram.type}</span>}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {currentSection && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                  <h2 style={{ margin: 0, fontSize: 20, color: palette.primary }}>
                    {currentSectionIdx + 1}. {currentSection.heading}
                  </h2>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={regeneratingIdx !== null}
                    onClick={() => handleRegenerateSection(currentSectionIdx)}
                  >
                    {regeneratingIdx === currentSectionIdx ? <Loader2 size={13} className="spin" /> : <RotateCw size={13} />}
                    <span>{regeneratingIdx === currentSectionIdx ? 'Regenerating...' : 'Regenerate Section'}</span>
                  </button>
                </div>

                {editMode ? (
                  <>
                    <input
                      className="form-input"
                      style={{ background: '#F8FAFC', color: '#0F172A', fontWeight: 700 }}
                      value={currentSection.heading}
                      onChange={(e) => updateSectionField(currentSectionIdx, 'heading', e.target.value)}
                    />
                    <textarea
                      className="form-input"
                      rows={6}
                      style={{ background: '#F8FAFC', color: '#0F172A' }}
                      value={(currentSection.paragraphs || []).join('\n\n')}
                      onChange={(e) =>
                        updateSectionField(
                          currentSectionIdx,
                          'paragraphs',
                          e.target.value.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
                        )
                      }
                    />
                    <textarea
                      className="form-input"
                      rows={4}
                      style={{ background: '#F8FAFC', color: '#0F172A' }}
                      placeholder="One bullet per line"
                      value={(currentSection.bullets || []).join('\n')}
                      onChange={(e) =>
                        updateSectionField(
                          currentSectionIdx,
                          'bullets',
                          e.target.value.split(/\n/).map((b) => b.trim()).filter(Boolean)
                        )
                      }
                    />
                  </>
                ) : (
                  <>
                    {currentSection.summary && (
                      <p style={{ margin: 0, fontStyle: 'italic', color: '#475569', fontSize: 13.5 }}>{currentSection.summary}</p>
                    )}
                    {(currentSection.paragraphs || []).map((p, pIdx) => (
                      <p key={pIdx} style={{ margin: 0, fontSize: 14, lineHeight: 1.65 }}>{p}</p>
                    ))}
                    {currentSection.image?.dataUrl &&
                      /^data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(
                        String(currentSection.image.dataUrl).trim()
                      ) && (
                      <div style={{ background: '#F8FAFC', border: '1px solid #CBD5E1', borderRadius: 8, padding: 12 }}>
                        <img
                          src={currentSection.image.dataUrl}
                          alt={currentSection.image.alt || currentSection.image.caption || currentSection.heading}
                          style={{ display: 'block', maxWidth: '100%', maxHeight: 320, width: 'auto', height: 'auto', objectFit: 'contain', borderRadius: 6, margin: '0 auto' }}
                        />
                        <div style={{ marginTop: 8, fontWeight: 700, fontSize: 12.5, color: palette.primary }}>
                          {currentSection.image.caption || currentSection.image.title}
                        </div>
                        {currentSection.image.explanation && (
                          <div style={{ marginTop: 4, fontSize: 12, color: '#475569' }}>
                            {currentSection.image.explanation}
                          </div>
                        )}
                      </div>
                    )}
                    {currentSection.diagram?.svg && (
                      <div style={{ background: '#F8FAFC', border: '1px solid #CBD5E1', borderRadius: 8, padding: 12 }}>
                        <img
                          src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(currentSection.diagram.svg)}`}
                          alt={currentSection.diagram.caption || currentSection.diagram.title || 'Generated diagram'}
                          style={{ display: 'block', maxWidth: '100%', height: 'auto', margin: '0 auto' }}
                        />
                        <div style={{ marginTop: 8, fontWeight: 700, fontSize: 12.5, color: palette.primary }}>
                          {currentSection.diagram.caption || currentSection.diagram.title}
                        </div>
                        {currentSection.diagram.explanation && (
                          <div style={{ marginTop: 4, fontSize: 12, color: '#475569' }}>
                            {currentSection.diagram.explanation}
                          </div>
                        )}
                      </div>
                    )}
                    {currentSection.bullets?.length > 0 && (
                      <ul style={{ margin: 0, paddingLeft: 20, fontSize: 14, lineHeight: 1.6 }}>
                        {currentSection.bullets.map((b, bIdx) => (
                          <li key={bIdx}>{b}</li>
                        ))}
                      </ul>
                    )}
                    {currentSection.codeBlock?.code && (
                      <pre style={{ background: '#0F172A', color: '#E2E8F0', padding: 12, borderRadius: 8, fontSize: 12.5, overflowX: 'auto' }}>
                        <code>{currentSection.codeBlock.code}</code>
                      </pre>
                    )}
                    {currentSection.callout?.text && (
                      <div style={{ background: '#FEF3C7', borderLeft: `4px solid ${palette.accent}`, padding: '10px 14px', borderRadius: 6, fontSize: 13.5 }}>
                        <strong>{currentSection.callout.title || 'Key Note'}: </strong>
                        {currentSection.callout.text}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
