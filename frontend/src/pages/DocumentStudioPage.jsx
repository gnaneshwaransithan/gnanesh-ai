import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Download,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  GitCompare,
  Loader2,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Paperclip,
  Plus,
  RotateCw,
  Send,
  Sparkles,
  Trash2,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import MarkdownRenderer from '../components/MarkdownRenderer.jsx';
import AdvancedDocumentCreator from '../components/AdvancedDocumentCreator.jsx';
import DocumentToolsPanel from '../components/DocumentToolsPanel.jsx';
import { api, streamPost } from '../services/api.js';
import { downloadTextFile } from '../utils/languageUtils.js';
import {
  getSpeechRecognitionClass,
  mapSpeechRecognitionError,
} from '../utils/voiceUtils.js';

function formatBytes(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function buildContentJsonFromMarkdown(title, markdown) {
  const lines = String(markdown || '').split('\n');
  const sections = [];
  let current = { heading: 'Key Insights', paragraphs: [] };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const headingMatch = line.match(/^#{1,4}\s+(.+)/);
    if (headingMatch) {
      if (current.paragraphs.length > 0) sections.push(current);
      current = { heading: headingMatch[1].trim(), paragraphs: [] };
    } else {
      current.paragraphs.push(line.replace(/^[-*]\s+/, '• '));
    }
  }
  if (current.paragraphs.length > 0 || sections.length === 0) {
    sections.push(current);
  }
  return { title: title || 'Document Insights', sections };
}

function csvSafeCell(val) {
  let str = String(val ?? '').trim();
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

function extractCsvFromMarkdown(markdown) {
  const lines = String(markdown || '').split('\n');
  const tableRows = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith('|') || !line.endsWith('|')) continue;
    if (/^\|[\s:-]+\|$/.test(line.replace(/\|/g, '|').replace(/[^|\s:-]/g, ''))) {
      const cells = line.slice(1, -1).split('|').map((c) => c.trim());
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
    }
    const cells = line
      .slice(1, -1)
      .split('|')
      .map((c) => csvSafeCell(c));
    tableRows.push(cells.join(','));
  }
  if (tableRows.length > 0) return tableRows.join('\n');

  const fallbackRows = ['"Item","Details"'];
  lines
    .map((l) => l.trim())
    .filter(Boolean)
    .forEach((l, idx) => {
      const cleaned = l.replace(/^[-*#>\s]+/, '');
      const colonIdx = cleaned.indexOf(':');
      if (colonIdx > 0 && colonIdx < 48) {
        const k = csvSafeCell(cleaned.slice(0, colonIdx));
        const v = csvSafeCell(cleaned.slice(colonIdx + 1));
        fallbackRows.push(`${k},${v}`);
      } else {
        fallbackRows.push(`${csvSafeCell(`Line ${idx + 1}`)},${csvSafeCell(cleaned)}`);
      }
    });
  return fallbackRows.join('\n');
}

const MOCK_UPLOADED_DOCS = [
  {
    id: 'preview-doc-1',
    filename: 'architecture-spec.pdf',
    fileType: 'pdf',
    sizeBytes: 245760,
    metadata: { charCount: 1420, pageCount: 2 },
    preview: 'Gnanesh AI Architecture Specification\nOverview of API, SSE streaming, and security.',
    createdAt: '2026-12-01T10:00:00.000Z',
  },
  {
    id: 'preview-doc-2',
    filename: 'api-notes.md',
    fileType: 'md',
    sizeBytes: 18432,
    metadata: { charCount: 640, pageCount: 1 },
    preview: 'API Endpoint Notes & Checklist',
    createdAt: '2026-12-02T14:30:00.000Z',
  },
];

const MOCK_GENERATED_DOCS = [
  {
    id: 'preview-gen-1',
    title: 'Sample Technical Architecture Guide',
    format: 'pdf',
    template: 'professional',
    sizeBytes: 184320,
    createdAt: '2026-12-03T09:15:00.000Z',
    downloadUrl: '#',
    contentJson: {
      title: 'Sample Technical Architecture Guide',
      sections: [
        {
          heading: 'Overview',
          paragraphs: ['In-memory preview document for local responsiveness testing.'],
        },
      ],
    },
  },
];

function parseSpreadsheetSheets(text) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const sheetBlocks = raw.split(/^### Worksheet:\s*/m).filter(Boolean);
  return sheetBlocks
    .map((block) => {
      const lines = block.split('\n');
      const headerLine = (lines[0] || '').trim();
      const name = headerLine.replace(/\s*\(\d+\s+rows?\)\s*$/i, '').trim() || 'Sheet';
      const rows = lines
        .slice(1)
        .filter((l) => l.trim().length > 0)
        .map((l) => l.split(' | ').map((c) => c.trim()));
      return { name, rows };
    })
    .filter((s) => s.rows.length > 0);
}

export default function DocumentStudioPage({ selectedModel, previewMode = false }) {
  const [tab, setTab] = useState('ask');
  const [documents, setDocuments] = useState([]);
  const [generatedDocs, setGeneratedDocs] = useState([]);

  // Upload & Ask state
  const [selectedDocId, setSelectedDocId] = useState('');
  const [secondDocId, setSecondDocId] = useState('');
  const [showSecondPicker, setShowSecondPicker] = useState(false);
  const [qaHistory, setQaHistory] = useState([]);
  const [question, setQuestion] = useState('');
  const [uploading, setUploading] = useState(false);
  const [asking, setAsking] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  // Real Document Preview state
  const [docDetailsMap, setDocDetailsMap] = useState({});
  const [localPdfUrls, setLocalPdfUrls] = useState({});
  const localPreviewInputRef = useRef(null);
  const [previewPage, setPreviewPage] = useState(1);
  const [previewZoom, setPreviewZoom] = useState(100);
  const [isPreviewFullScreen, setIsPreviewFullScreen] = useState(false);
  const [summaryExpanded, setSummaryExpanded] = useState(true);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [copiedMsgId, setCopiedMsgId] = useState('');
  const [exportingMsgId, setExportingMsgId] = useState('');

  // Voice input state
  const [isListening, setIsListening] = useState(false);
  const recognitionRef = useRef(null);

  // Create Document state
  const [genFormat, setGenFormat] = useState('pdf');
  const [genTemplate, setGenTemplate] = useState('professional');
  const [genInstructions, setGenInstructions] = useState('');
  const [plannedJson, setPlannedJson] = useState(null);
  const [editableJsonText, setEditableJsonText] = useState('');
  const [planning, setPlanning] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [lastExported, setLastExported] = useState(null);

  const [error, setError] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const fileInputRef = useRef(null);
  const localPdfUrlsRef = useRef({});

  useEffect(() => {
    localPdfUrlsRef.current = localPdfUrls;
  }, [localPdfUrls]);

  useEffect(() => {
    return () => {
      Object.values(localPdfUrlsRef.current).forEach((url) => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      });
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
    };
  }, []);

  const loadData = useCallback(async () => {
    if (previewMode) {
      setDocuments(MOCK_UPLOADED_DOCS);
      setGeneratedDocs(MOCK_GENERATED_DOCS);
      setSelectedDocId((prev) => prev || MOCK_UPLOADED_DOCS[0].id);
      return;
    }
    try {
      const [docsRes, genRes] = await Promise.all([
        api.documents.list(),
        api.documents.listGenerated(),
      ]);
      const docsList = docsRes.documents || [];
      setDocuments(docsList);
      setGeneratedDocs(genRes.generated || []);
      if (docsList.length > 0) {
        setSelectedDocId((prev) => prev || docsList[0].id);
      }
    } catch (err) {
      setError(err.message);
    }
  }, [previewMode]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Fetch full document details & original PDF binary/HTML preview when selectedDocId changes
  useEffect(() => {
    setPreviewPage(1);
    if (!selectedDocId || previewMode) return;
    let cancelled = false;
    const cachedDetail = docDetailsMap[selectedDocId];

    if (!cachedDetail) {
      setLoadingPreview(true);
      api.documents
        .get(selectedDocId)
        .then(async (res) => {
          if (cancelled || !res?.document) return;
          setDocDetailsMap((prev) => ({ ...prev, [selectedDocId]: res.document }));
          if (
            res.document.fileType === 'pdf' &&
            res.document.hasOriginalFile &&
            !localPdfUrlsRef.current[selectedDocId]
          ) {
            try {
              const blob = await api.documents.fetchFileBlob(selectedDocId);
              if (!cancelled) {
                const url = URL.createObjectURL(blob);
                setLocalPdfUrls((prev) => ({ ...prev, [selectedDocId]: url }));
              }
            } catch {
              // ignore if original file is unavailable on disk
            }
          }
        })
        .catch(() => {
          // fallback to list preview text silently
        })
        .finally(() => {
          if (!cancelled) setLoadingPreview(false);
        });
    } else if (
      cachedDetail.fileType === 'pdf' &&
      cachedDetail.hasOriginalFile &&
      !localPdfUrlsRef.current[selectedDocId]
    ) {
      api.documents
        .fetchFileBlob(selectedDocId)
        .then((blob) => {
          if (!cancelled) {
            const url = URL.createObjectURL(blob);
            setLocalPdfUrls((prev) => ({ ...prev, [selectedDocId]: url }));
          }
        })
        .catch(() => {});
    }

    return () => {
      cancelled = true;
    };
  }, [selectedDocId, previewMode, docDetailsMap]);

  const uploadFileObject = async (file) => {
    if (!file) return;
    setError('');
    setStatusMsg('');
    setUploading(true);
    try {
      const res = await api.documents.upload(file);
      const doc = res.document;
      if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
        const blobUrl = URL.createObjectURL(file);
        setLocalPdfUrls((prev) => ({ ...prev, [doc.id]: blobUrl }));
      }
      if (doc.htmlPreview) {
        setDocDetailsMap((prev) => ({ ...prev, [doc.id]: doc }));
      }
      setDocuments((prev) => [doc, ...prev]);
      setSelectedDocId(doc.id);
      setQaHistory([]);
      if (doc.metadata?.isScannedPdf) {
        setError(doc.metadata.warning);
      } else {
        setStatusMsg(`Uploaded "${doc.filename}" (${doc.fileType.toUpperCase()}).`);
      }
      setTab('ask');
    } catch (err) {
      setError(err.message);
    } finally {
      setUploading(false);
    }
  };

  const handleAttachLocalPreview = (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !selectedDocId) return;
    if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
      const blobUrl = URL.createObjectURL(file);
      setLocalPdfUrls((prev) => {
        if (prev[selectedDocId]) {
          try {
            URL.revokeObjectURL(prev[selectedDocId]);
          } catch {
            // ignore
          }
        }
        return { ...prev, [selectedDocId]: blobUrl };
      });
    }
  };

  const handleUploadDocument = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    await uploadFileObject(file);
  };

  const handleDrop = async (e) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) await uploadFileObject(file);
  };

  const handleRunDocAi = async (actionOverride, questionOverride) => {
    if (!selectedDocId || asking) return;
    const action = actionOverride || 'ask';
    const qText = (questionOverride ?? question).trim();
    if (action === 'ask' && !qText) return;
    if (action === 'compare' && !secondDocId) {
      setError('Select a second document to compare.');
      return;
    }

    setError('');
    const userLabel =
      qText ||
      (action === 'compare'
        ? 'Compare Primary Document and Second Document'
        : `Run ${action} on document`);

    const userMsg = { id: `u-${Date.now()}`, role: 'user', content: userLabel };
    const aiMsgId = `a-${Date.now()}`;
    const aiMsg = { id: aiMsgId, role: 'assistant', content: '' };
    const priorHistory = qaHistory.slice(-6).map((m) => ({ role: m.role, content: m.content }));

    setQaHistory((prev) => [...prev, userMsg, aiMsg]);
    if (action === 'ask' && !questionOverride) setQuestion('');
    setAsking(true);

    try {
      await streamPost(
        '/documents/ask',
        {
          documentId: selectedDocId,
          secondDocumentId: action === 'compare' ? secondDocId : null,
          action,
          question: qText,
          history: priorHistory,
          model: selectedModel,
        },
        {
          onToken: (token) => {
            setQaHistory((prev) =>
              prev.map((m) => (m.id === aiMsgId ? { ...m, content: m.content + token } : m))
            );
          },
          onDone: (data) => {
            if (data?.answer) {
              setQaHistory((prev) =>
                prev.map((m) => (m.id === aiMsgId ? { ...m, content: data.answer } : m))
              );
            }
          },
          onError: (err) => {
            setError(err.message);
            setQaHistory((prev) => prev.filter((m) => !(m.id === aiMsgId && !m.content)));
          },
        }
      );
    } catch (err) {
      setError(err.message);
      setQaHistory((prev) => prev.filter((m) => !(m.id === aiMsgId && !m.content)));
    } finally {
      setAsking(false);
    }
  };

  const handleToggleMic = () => {
    if (isListening) {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
      setIsListening(false);
      return;
    }
    const Recognition = getSpeechRecognitionClass();
    if (!Recognition) {
      setError('Speech recognition is not supported in this browser.');
      return;
    }
    setError('');
    try {
      const rec = new Recognition();
      rec.lang = 'en-US';
      rec.interimResults = true;
      rec.continuous = false;
      const base = question.trim();
      rec.onresult = (event) => {
        let t = '';
        for (let i = 0; i < event.results.length; i += 1) {
          t += event.results[i][0]?.transcript || '';
        }
        setQuestion(base ? `${base} ${t.trim()}` : t.trim());
      };
      rec.onerror = (ev) => {
        setError(mapSpeechRecognitionError(ev.error));
        setIsListening(false);
      };
      rec.onend = () => setIsListening(false);
      recognitionRef.current = rec;
      rec.start();
      setIsListening(true);
    } catch (err) {
      setError(err.message || 'Could not start microphone.');
      setIsListening(false);
    }
  };

  const handleCopyAnswer = async (msgId, content) => {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedMsgId(msgId);
      setTimeout(() => setCopiedMsgId(''), 1800);
    } catch {
      setError('Could not copy response to clipboard.');
    }
  };

  const handleExportAnswerPdf = async (msgId, content) => {
    if (exportingMsgId) return;
    setExportingMsgId(msgId);
    setError('');
    try {
      const title = activeDoc ? `${activeDoc.filename} - Insights` : 'Document Insights';
      const contentJson = buildContentJsonFromMarkdown(title, content);
      const res = await api.documents.exportFile({
        format: 'pdf',
        template: 'professional',
        contentJson,
      });
      if (res?.generated?.downloadUrl) {
        await api.documents.downloadGenerated(
          res.generated.downloadUrl,
          `${res.generated.title || 'insights'}.pdf`
        );
      }
      loadData();
    } catch (err) {
      setError(err.message || 'Failed to export insights to PDF.');
    } finally {
      setExportingMsgId('');
    }
  };

  const handleExportAnswerCsv = (content) => {
    const csv = extractCsvFromMarkdown(content);
    const nameBase = (activeDoc?.filename || 'document-insights').replace(/\.[^.]+$/, '');
    downloadTextFile(`${nameBase}-insights.csv`, csv);
  };

  const handlePlanDocument = async () => {
    if (!genInstructions.trim() || planning) return;
    setError('');
    setStatusMsg('');
    setLastExported(null);
    setPlanning(true);
    try {
      const res = await api.documents.plan({
        instructions: genInstructions,
        format: genFormat,
        template: genTemplate,
        model: selectedModel,
      });
      setPlannedJson(res.contentJson);
      setEditableJsonText(JSON.stringify(res.contentJson, null, 2));
      setStatusMsg('Preview ready! You can edit the structured content below before downloading.');
    } catch (err) {
      setError(err.message);
    } finally {
      setPlanning(false);
    }
  };

  const handleExportDocument = async () => {
    if (!editableJsonText.trim() || exporting) return;
    setError('');
    setStatusMsg('');
    let parsed;
    try {
      parsed = JSON.parse(editableJsonText);
    } catch (err) {
      setError(`Invalid JSON in editable preview: ${err.message}`);
      return;
    }

    setExporting(true);
    try {
      const res = await api.documents.exportFile({
        format: genFormat,
        template: genTemplate,
        contentJson: parsed,
      });
      setLastExported(res.generated);
      setStatusMsg(`Generated ${res.generated.format.toUpperCase()} file successfully.`);
      loadData();
    } catch (err) {
      setError(err.message);
    } finally {
      setExporting(false);
    }
  };

  const handleDeleteUploaded = async (id) => {
    try {
      await api.documents.remove(id);
      setDocuments((prev) => prev.filter((d) => d.id !== id));
      if (selectedDocId === id) setSelectedDocId('');
      if (secondDocId === id) setSecondDocId('');
    } catch (err) {
      setError(err.message);
    }
  };

  const handleDeleteGenerated = async (id) => {
    try {
      await api.documents.removeGenerated(id);
      setGeneratedDocs((prev) => prev.filter((g) => g.id !== id));
    } catch (err) {
      setError(err.message);
    }
  };

  const activeDoc = documents.find((d) => d.id === selectedDocId) || null;
  const secondDoc = documents.find((d) => d.id === secondDocId) || null;
  const activeDetail = selectedDocId ? docDetailsMap[selectedDocId] : null;
  const activePdfUrl = selectedDocId ? localPdfUrls[selectedDocId] : '';

  // Split ONLY on authentic form-feed page breaks when present; never arbitrary char slicing
  const extractedPages = useMemo(() => {
    const raw = activeDetail?.extractedText || activeDoc?.preview || '';
    if (!raw.trim()) return [];
    const split = raw
      .split('\f')
      .map((p) => p.trim())
      .filter(Boolean);
    return split.length > 0 ? split : [raw];
  }, [activeDetail, activeDoc]);

  const parsedSheets = useMemo(() => {
    if (activeDoc?.fileType !== 'xlsx') return [];
    return parseSpreadsheetSheets(activeDetail?.extractedText || activeDoc?.preview || '');
  }, [activeDoc, activeDetail]);

  const totalPages = Math.max(
    1,
    activeDoc?.fileType === 'xlsx' && parsedSheets.length > 0
      ? parsedSheets.length
      : Number(activeDoc?.metadata?.pageCount) || extractedPages.length || 1
  );
  const currentPageContent = extractedPages[Math.min(previewPage - 1, extractedPages.length - 1)] || '';
  const wordCount = useMemo(() => {
    const txt = activeDetail?.extractedText || activeDoc?.preview || '';
    const trimmed = txt.trim();
    return trimmed ? trimmed.split(/\s+/).length : 0;
  }, [activeDetail, activeDoc]);

  const renderDocumentPreviewContent = (fullScreen = false) => {
    if (activePdfUrl) {
      return (
        <iframe
          key={`${activePdfUrl}-${previewPage}-${previewZoom}-${fullScreen ? 'fs' : 'inline'}`}
          title={`${fullScreen ? 'Full screen preview' : 'Preview'} of ${activeDoc?.filename || 'PDF'}`}
          src={`${activePdfUrl}#page=${previewPage}&zoom=${previewZoom}`}
          className={fullScreen ? 'doc-studio-fullscreen-iframe' : 'doc-studio-preview-iframe'}
        />
      );
    }

    if (!activeDoc) {
      return (
        <div
          className={fullScreen ? 'doc-studio-fullscreen-paper' : 'doc-studio-preview-paper'}
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: '#64748B',
            fontSize: 12.5,
          }}
        >
          Upload or select a document to preview its contents.
        </div>
      );
    }

    const paperClass = fullScreen ? 'doc-studio-fullscreen-paper' : 'doc-studio-preview-paper';
    const baseFont = fullScreen ? 14 : 12;

    if (loadingPreview) {
      return (
        <div className={paperClass}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#64748B' }}>
            <Loader2 size={14} className="spin" />
            <span style={{ fontSize: 12.5 }}>Loading document preview...</span>
          </div>
        </div>
      );
    }

    if (activeDoc.fileType === 'xlsx' && parsedSheets.length > 0) {
      const activeSheet = parsedSheets[Math.min(previewPage - 1, parsedSheets.length - 1)] || parsedSheets[0];
      return (
        <div className={paperClass} style={{ padding: fullScreen ? '20px 24px' : '10px 12px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8, gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, fontWeight: 700, color: '#1E293B' }}>
              Worksheet: {activeSheet.name}
            </span>
            <span style={{ fontSize: 11, color: '#64748B' }}>
              {activeSheet.rows.length} rows
            </span>
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table
              className="doc-studio-sheet-table"
              style={{ fontSize: `${Math.round(baseFont * (previewZoom / 100))}px` }}
            >
              <tbody>
                {activeSheet.rows.slice(0, fullScreen ? 300 : 80).map((row, rIdx) => (
                  <tr key={rIdx} className={rIdx === 0 ? 'doc-studio-sheet-header-row' : ''}>
                    <td className="doc-studio-sheet-rownum">{rIdx + 1}</td>
                    {row.map((cell, cIdx) => (
                      <td key={cIdx}>{cell}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      );
    }

    return (
      <div className={paperClass}>
        {activeDoc.fileType === 'pdf' && (
          <div className="doc-studio-pdf-notice">
            <span>
              Original PDF pages are rendered directly when uploaded in this session.
            </span>
            <button
              type="button"
              className="btn-secondary"
              style={{ padding: '4px 10px', fontSize: 11.5 }}
              onClick={() => localPreviewInputRef.current?.click()}
            >
              <Upload size={12} />
              <span>Open Local PDF</span>
            </button>
          </div>
        )}

        {activeDoc.fileType === 'docx' && activeDetail?.htmlPreview ? (
          <iframe
            title="DOCX Document Preview"
            sandbox=""
            className="doc-studio-docx-html"
            style={{
              width: '100%',
              minHeight: 520,
              border: 'none',
              background: '#fff',
            }}
            srcDoc={`<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:${Math.round(baseFont * (previewZoom / 100))}px;line-height:1.6;color:#0f172a;padding:8px 4px;margin:0;word-break:break-word;}table{border-collapse:collapse;max-width:100%;}td,th{border:1px solid #cbd5e1;padding:6px 8px;}img{max-width:100%;height:auto;}</style></head><body>${activeDetail.htmlPreview}</body></html>`}
          />
        ) : currentPageContent ? (
          <div
            style={{
              fontSize: `${Math.round(baseFont * (previewZoom / 100))}px`,
              lineHeight: 1.6,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            {currentPageContent}
          </div>
        ) : (
          <div style={{ fontSize: 12.5, color: '#64748B' }}>
            No extractable text preview available for this file.
          </div>
        )}
      </div>
    );
  };

  useEffect(() => {
    if (!isPreviewFullScreen) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        setIsPreviewFullScreen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isPreviewFullScreen]);

  return (
    <div className="page-scroll doc-studio-page">
      <div className="doc-studio-shell">
        {/* 1. PAGE HEADER */}
        <header className="doc-studio-header">
          <div>
            <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>Document Studio</h2>
            <p style={{ color: 'var(--text-secondary)', fontSize: 13.5, margin: 0 }}>
              Upload PDF, DOCX, TXT, or XLSX files to analyze, ask questions, or generate formatted
              reports and Excel sheets.
            </p>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              ref={fileInputRef}
              type="file"
              accept=".pdf,.docx,.txt,.xlsx"
              onChange={handleUploadDocument}
              style={{ display: 'none' }}
            />
            <button
              type="button"
              className="btn-primary"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
            >
              {uploading ? <Loader2 size={14} className="spin" /> : <Plus size={14} />}
              <span>{uploading ? 'Uploading...' : 'Upload Document'}</span>
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setTab('history')}
            >
              <FolderOpen size={14} />
              <span>View History</span>
            </button>
          </div>
        </header>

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

        {/* 2. TWO-COLUMN DOCUMENT WORKSPACE */}
        <div className="doc-studio-grid">
          {/* LEFT COLUMN */}
          <div className="doc-studio-left">
            {/* Upload & Primary/Second Document Card */}
            <section className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div
                role="button"
                tabIndex={0}
                className={`doc-studio-dropzone ${isDragging ? 'dragging' : ''}`}
                onClick={() => fileInputRef.current?.click()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDrop}
              >
                {uploading ? (
                  <Loader2 size={24} className="spin" color="var(--accent-primary)" />
                ) : (
                  <Upload size={24} color="var(--text-secondary)" />
                )}
                <div style={{ fontSize: 13.5, fontWeight: 500 }}>
                  Drag &amp; drop files here, or{' '}
                  <span style={{ color: 'var(--accent-primary)', fontWeight: 600 }}>browse</span>
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  Supports PDF, DOCX, TXT, XLSX (max 10MB)
                </div>
              </div>

              {/* Primary Document */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: 12.5, fontWeight: 600 }}>Primary Document</span>
                  {documents.length > 1 && (
                    <select
                      aria-label="Switch primary document"
                      className="form-input"
                      style={{ width: 'auto', padding: '3px 8px', fontSize: 11.5 }}
                      value={selectedDocId}
                      onChange={(e) => {
                        setSelectedDocId(e.target.value);
                        setQaHistory([]);
                      }}
                    >
                      <option value="">-- Select --</option>
                      {documents.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.filename}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                {activeDoc ? (
                  <div className="doc-studio-doc-card">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                      <FileText size={18} color="#EF4444" style={{ flexShrink: 0 }} />
                      <div style={{ minWidth: 0 }}>
                        <div
                          style={{
                            fontSize: 13,
                            fontWeight: 600,
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                          title={activeDoc.filename}
                        >
                          {activeDoc.filename}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          {formatBytes(activeDoc.sizeBytes)}
                        </div>
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                      <CheckCircle2 size={14} color="#16A34A" title="Ready" />
                      <button
                        type="button"
                        className="btn-ghost"
                        style={{ padding: '4px 6px', fontSize: 12 }}
                        onClick={() => setTab('ask')}
                      >
                        View
                      </button>
                      <button
                        type="button"
                        className="btn-ghost btn-danger-ghost"
                        style={{ padding: '4px 6px', fontSize: 12 }}
                        onClick={() => handleDeleteUploaded(activeDoc.id)}
                        title="Remove document"
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                ) : (
                  <div
                    style={{
                      fontSize: 12.5,
                      color: 'var(--text-muted)',
                      padding: '10px 12px',
                      border: '1px dashed var(--border-subtle)',
                      borderRadius: 'var(--radius-sm)',
                    }}
                  >
                    No document selected. Upload or pick one from History.
                  </div>
                )}
              </div>

              {/* Second Document (Optional, for Compare) */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                  Second Document (Optional, for Compare)
                </span>
                <div style={{ display: 'flex', gap: 8, alignItems: 'stretch', flexWrap: 'wrap' }}>
                  {secondDoc ? (
                    <div className="doc-studio-doc-card" style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                        <FileText size={16} color="#EF4444" style={{ flexShrink: 0 }} />
                        <div style={{ minWidth: 0 }}>
                          <div
                            style={{
                              fontSize: 12.5,
                              fontWeight: 600,
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {secondDoc.filename}
                          </div>
                          <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                            {formatBytes(secondDoc.sizeBytes)}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn-ghost"
                        style={{ padding: '3px 6px', fontSize: 11.5 }}
                        onClick={() => setSecondDocId('')}
                      >
                        Clear
                      </button>
                    </div>
                  ) : null}

                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ flex: secondDoc ? '0 0 auto' : 1, justifyContent: 'center' }}
                    onClick={() => setShowSecondPicker((v) => !v)}
                  >
                    <Plus size={13} />
                    <span>{secondDoc ? 'Change' : 'Add for Comparison'}</span>
                  </button>
                </div>

                {showSecondPicker && (
                  <select
                    aria-label="Second document for comparison"
                    className="form-input"
                    value={secondDocId}
                    onChange={(e) => {
                      setSecondDocId(e.target.value);
                      setShowSecondPicker(false);
                    }}
                  >
                    <option value="">-- None --</option>
                    {documents
                      .filter((d) => d.id !== selectedDocId)
                      .map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.filename} ({d.fileType.toUpperCase()})
                        </option>
                      ))}
                  </select>
                )}
              </div>
            </section>

            {/* Visual Document Preview / Key Insights Card */}
            <section className="card doc-studio-preview-card">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  flexShrink: 0,
                }}
              >
                <div style={{ fontSize: 13.5, fontWeight: 600 }}>
                  Visual Document Preview / Key Insights
                </div>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '4px 10px', fontSize: 12 }}
                  disabled={!activeDoc && !activePdfUrl}
                  onClick={() => setIsPreviewFullScreen(true)}
                  title="Open full-screen document viewer"
                  aria-label="Full screen document preview"
                >
                  <Maximize2 size={13} />
                  <span>Full Screen</span>
                </button>
              </div>

              <input
                ref={localPreviewInputRef}
                type="file"
                accept=".pdf"
                style={{ display: 'none' }}
                onChange={handleAttachLocalPreview}
              />
              <div className="doc-studio-preview-box">
                {renderDocumentPreviewContent(false)}

                {/* Page Navigation & Zoom Controls */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <button
                      type="button"
                      className="btn-secondary"
                      style={{ padding: '4px 6px' }}
                      disabled={previewPage <= 1}
                      onClick={() => setPreviewPage((p) => Math.max(1, p - 1))}
                      aria-label="Previous page"
                    >
                      <ChevronLeft size={13} />
                    </button>
                    <span
                      style={{
                        fontSize: 12,
                        padding: '4px 10px',
                        borderRadius: 'var(--radius-sm)',
                        background: 'var(--bg-surface)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      Page {previewPage} of {totalPages}
                    </span>
                    <button
                      type="button"
                      className="btn-secondary"
                      style={{ padding: '4px 6px' }}
                      disabled={previewPage >= totalPages}
                      onClick={() => setPreviewPage((p) => Math.min(totalPages, p + 1))}
                      aria-label="Next page"
                    >
                      <ChevronRight size={13} />
                    </button>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <button
                      type="button"
                      className="btn-secondary"
                      style={{ padding: '4px 7px' }}
                      disabled={previewZoom <= 75}
                      onClick={() => setPreviewZoom((z) => Math.max(75, z - 15))}
                      aria-label="Zoom out"
                    >
                      <ZoomOut size={13} />
                    </button>
                    <span style={{ fontSize: 11.5, color: 'var(--text-secondary)', minWidth: 38, textAlign: 'center' }}>
                      {previewZoom}%
                    </span>
                    <button
                      type="button"
                      className="btn-secondary"
                      style={{ padding: '4px 7px' }}
                      disabled={previewZoom >= 160}
                      onClick={() => setPreviewZoom((z) => Math.min(160, z + 15))}
                      aria-label="Zoom in"
                    >
                      <ZoomIn size={13} />
                    </button>
                  </div>
                </div>

                {/* Document Summary */}
                <button
                  type="button"
                  className="doc-studio-summary-bar"
                  onClick={() => setSummaryExpanded((v) => !v)}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
                      Document Summary
                    </div>
                    {summaryExpanded && (
                      <div style={{ marginTop: 2 }}>
                        {activeDoc
                          ? `${activeDoc.metadata?.pageCount ? `${activeDoc.metadata.pageCount} pages` : activeDoc.metadata?.sheetCount ? `${activeDoc.metadata.sheetCount} sheets` : activeDoc.fileType.toUpperCase()} • ${wordCount.toLocaleString()} words • ${(activeDoc.metadata?.charCount || 0).toLocaleString()} chars`
                          : 'Select a document to view summary metrics.'}
                      </div>
                    )}
                  </div>
                  {summaryExpanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                </button>
              </div>
            </section>
          </div>

          {/* RIGHT COLUMN */}
          <div className="card doc-studio-right">
            {/* Tab Navigation */}
            <nav className="doc-studio-tabs" aria-label="Document Studio sections">
              {[
                { id: 'ask', label: 'Ask About Document', icon: Sparkles },
                { id: 'ai-create', label: 'AI Create Document', icon: FileText },
                { id: 'create', label: 'Quick / Spreadsheet', icon: FileSpreadsheet },
                { id: 'tools', label: 'PDF, Diff & ZIP Tools', icon: GitCompare },
                { id: 'history', label: `Document History (${documents.length})`, icon: FolderOpen },
                { id: 'generated', label: `Generated Files (${generatedDocs.length})`, icon: FileText },
              ].map((t) => {
                const Icon = t.icon;
                return (
                  <button
                    key={t.id}
                    type="button"
                    className={`doc-studio-tab ${tab === t.id ? 'active' : ''}`}
                    onClick={() => setTab(t.id)}
                  >
                    <Icon size={14} />
                    <span>{t.label}</span>
                  </button>
                );
              })}
            </nav>

            {/* TAB: ASK ABOUT DOCUMENT */}
            {tab === 'ask' && (
              <>
                <div className="doc-studio-actions-row">
                  {[
                    { id: 'summarize', label: 'Summarize' },
                    { id: 'explain', label: 'Explain Simply' },
                    { id: 'extract', label: 'Extract Dates / Amounts / Key Points' },
                    { id: 'translate', label: 'Translate Summary' },
                    { id: 'compare', label: 'Compare Two Docs', icon: GitCompare },
                  ].map((act) => {
                    const ActIcon = act.icon;
                    return (
                      <button
                        key={act.id}
                        type="button"
                        className="btn-secondary"
                        style={{ padding: '6px 11px', fontSize: 12.5 }}
                        disabled={!selectedDocId || asking}
                        onClick={() =>
                          handleRunDocAi(
                            act.id,
                            act.id === 'translate'
                              ? 'Translate the key points of this document into clear, simple English.'
                              : ''
                          )
                        }
                      >
                        {ActIcon && <ActIcon size={13} />}
                        <span>{act.label}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="doc-studio-workspace">
                  {qaHistory.length === 0 ? (
                    <div
                      style={{
                        flex: 1,
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        textAlign: 'center',
                        padding: '36px 16px',
                        color: 'var(--text-secondary)',
                        gap: 8,
                      }}
                    >
                      <Sparkles size={24} color="var(--accent-primary)" />
                      <div style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
                        {activeDoc
                          ? `Ready to analyze ${activeDoc.filename}`
                          : 'Upload or select a document'}
                      </div>
                      <div style={{ fontSize: 13, maxWidth: 420 }}>
                        Use the quick action pills above or ask any question below.
                      </div>
                    </div>
                  ) : (
                    qaHistory.map((m) =>
                      m.role === 'user' ? (
                        <div key={m.id} className="doc-studio-user-pill">
                          {m.content}
                        </div>
                      ) : (
                        <div key={m.id} className="doc-studio-ai-card">
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 6,
                              fontSize: 12,
                              color: 'var(--text-secondary)',
                            }}
                          >
                            <Sparkles size={13} color="var(--accent-primary)" />
                            <strong style={{ color: 'var(--text-primary)' }}>AI Assistant</strong>
                            <span>•</span>
                            <span>
                              Generating insights based on {activeDoc?.filename || 'document'}
                            </span>
                          </div>

                          {m.content ? (
                            <MarkdownRenderer content={m.content} />
                          ) : (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                              <Loader2 size={14} className="spin" />
                              <span>Reading document...</span>
                            </div>
                          )}

                          {m.content && (
                            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', paddingTop: 4 }}>
                              <button
                                type="button"
                                className="btn-secondary"
                                style={{ padding: '5px 10px', fontSize: 12 }}
                                onClick={() => handleCopyAnswer(m.id, m.content)}
                              >
                                {copiedMsgId === m.id ? (
                                  <Check size={12} color="#16A34A" />
                                ) : (
                                  <Copy size={12} />
                                )}
                                <span>{copiedMsgId === m.id ? 'Copied' : 'Copy'}</span>
                              </button>
                              <button
                                type="button"
                                className="btn-secondary"
                                style={{ padding: '5px 10px', fontSize: 12 }}
                                disabled={exportingMsgId === m.id}
                                onClick={() => handleExportAnswerPdf(m.id, m.content)}
                              >
                                {exportingMsgId === m.id ? (
                                  <Loader2 size={12} className="spin" />
                                ) : (
                                  <Download size={12} />
                                )}
                                <span>Export to PDF</span>
                              </button>
                              <button
                                type="button"
                                className="btn-secondary"
                                style={{ padding: '5px 10px', fontSize: 12 }}
                                onClick={() => handleExportAnswerCsv(m.content)}
                              >
                                <Download size={12} />
                                <span>Export to CSV</span>
                              </button>
                            </div>
                          )}
                        </div>
                      )
                    )
                  )}
                </div>

                <div className="doc-studio-composer">
                  <input
                    type="text"
                    className="form-input"
                    style={{ flex: 1 }}
                    placeholder="Ask a question about the document..."
                    value={question}
                    onChange={(e) => setQuestion(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleRunDocAi('ask');
                    }}
                  />
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={handleToggleMic}
                    title={isListening ? 'Stop voice input' : 'Speak question'}
                    style={{ padding: 7 }}
                  >
                    {isListening ? <MicOff size={15} color="#EF4444" /> : <Mic size={15} />}
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => fileInputRef.current?.click()}
                    title="Upload document"
                    style={{ padding: 7 }}
                  >
                    <Paperclip size={15} />
                  </button>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={!selectedDocId || !question.trim() || asking}
                    onClick={() => handleRunDocAi('ask')}
                  >
                    <span>Ask</span>
                    <Send size={13} />
                  </button>
                </div>
              </>
            )}

            {/* TAB: AI CREATE DOCUMENT */}
            {tab === 'ai-create' && (
              <div className="doc-studio-tab-scroll">
                <AdvancedDocumentCreator
                  selectedModel={selectedModel}
                  onExported={loadData}
                  previewMode={previewMode}
                />
              </div>
            )}

            {/* TAB: QUICK / SPREADSHEET */}
            {tab === 'create' && (
              <div className="doc-studio-tab-scroll">
                <div className="form-grid">
                  <div className="responsive-two-col">
                  <div className="form-field">
                    <label className="form-label">Output Format</label>
                    <select
                      className="form-input"
                      value={genFormat}
                      onChange={(e) => setGenFormat(e.target.value)}
                    >
                      <option value="pdf">PDF (.pdf)</option>
                      <option value="docx">Microsoft Word (.docx)</option>
                      <option value="xlsx">Microsoft Excel (.xlsx)</option>
                      <option value="txt">Plain Text (.txt)</option>
                      <option value="csv">CSV (.csv)</option>
                      <option value="md">Markdown (.md)</option>
                    </select>
                  </div>

                  <div className="form-field">
                    <label className="form-label">Template Style</label>
                    <select
                      className="form-input"
                      value={genTemplate}
                      onChange={(e) => setGenTemplate(e.target.value)}
                    >
                      <option value="professional">Professional</option>
                      <option value="academic">Academic</option>
                      <option value="corporate">Corporate</option>
                    </select>
                  </div>
                </div>

                <div className="form-field">
                  <label className="form-label">Instructions or Raw Data</label>
                  <textarea
                    className="form-input"
                    rows={5}
                    placeholder={
                      genFormat === 'xlsx' || genFormat === 'csv'
                        ? 'Paste raw text or numerical data (e.g., monthly sales, expenses, student marks) and ask for totals, averages, percentages, or multiple sheets...'
                        : 'Describe the document you want (e.g., "Create a professional project report about an AI chatbot with introduction, objectives, technologies, features, development process, and conclusion.")'
                    }
                    value={genInstructions}
                    onChange={(e) => setGenInstructions(e.target.value)}
                  />
                </div>

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={!genInstructions.trim() || planning}
                    onClick={handlePlanDocument}
                  >
                    {planning ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
                    <span>{planning ? 'Generating Preview...' : 'Generate Preview'}</span>
                  </button>

                  {plannedJson && (
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={planning}
                      onClick={handlePlanDocument}
                    >
                      <RotateCw size={14} />
                      <span>Regenerate</span>
                    </button>
                  )}
                </div>

                {editableJsonText && (
                  <div className="form-field">
                    <label className="form-label">
                      Editable Document Structure (edit any title, text, table, or Excel formula
                      before exporting)
                    </label>
                    <textarea
                      className="form-input"
                      rows={14}
                      style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}
                      value={editableJsonText}
                      onChange={(e) => setEditableJsonText(e.target.value)}
                    />
                    <div style={{ display: 'flex', gap: 10, marginTop: 8, alignItems: 'center' }}>
                      <button
                        type="button"
                        className="btn-primary"
                        disabled={exporting}
                        onClick={handleExportDocument}
                      >
                        {exporting ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
                        <span>
                          {exporting ? 'Exporting...' : `Export & Save .${genFormat.toUpperCase()}`}
                        </span>
                      </button>

                      {lastExported && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() =>
                            api.documents
                              .downloadGenerated(
                                lastExported.downloadUrl,
                                `${lastExported.title}.${lastExported.format}`
                              )
                              .catch((err) => setError(err.message))
                          }
                        >
                          <Download size={14} />
                          <span>Download {lastExported.format.toUpperCase()}</span>
                        </button>
                      )}
                    </div>
                  </div>
                )}
                </div>
              </div>
            )}

            {/* TAB: PDF, DIFF & ZIP TOOLS */}
            {tab === 'tools' && (
              <div className="doc-studio-tab-scroll">
                <DocumentToolsPanel />
              </div>
            )}

            {/* TAB: DOCUMENT HISTORY */}
            {tab === 'history' && (
              <div className="doc-studio-tab-scroll" style={{ display: 'grid', gap: 10, alignContent: 'start' }}>
                {documents.length === 0 ? (
                  <div style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: 24 }}>
                    No uploaded documents yet.
                  </div>
                ) : (
                  documents.map((doc) => (
                    <div key={doc.id} className="doc-studio-doc-card">
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 600 }}>{doc.filename}</div>
                        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                          {doc.fileType.toUpperCase()} • {formatBytes(doc.sizeBytes)} •{' '}
                          {new Date(doc.createdAt).toLocaleString()}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => {
                            setSelectedDocId(doc.id);
                            setQaHistory([]);
                            setTab('ask');
                          }}
                        >
                          <span>Ask AI</span>
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-danger-ghost"
                          onClick={() => handleDeleteUploaded(doc.id)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}

            {/* TAB: GENERATED FILES */}
            {tab === 'generated' && (
              <div className="doc-studio-tab-scroll" style={{ display: 'grid', gap: 10, alignContent: 'start' }}>
                {generatedDocs.length === 0 ? (
                  <div style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: 24 }}>
                    No generated documents yet.
                  </div>
                ) : (
                  generatedDocs.map((g) => (
                    <div key={g.id} className="doc-studio-doc-card">
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 600 }}>{g.title}</div>
                        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                          .{g.format.toUpperCase()} • {g.template} • {formatBytes(g.sizeBytes)} •{' '}
                          {new Date(g.createdAt).toLocaleString()}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => {
                            setGenFormat(g.format);
                            setGenTemplate(g.template);
                            setPlannedJson(g.contentJson);
                            setEditableJsonText(JSON.stringify(g.contentJson, null, 2));
                            setTab('create');
                          }}
                        >
                          <span>Edit</span>
                        </button>
                        <button
                          type="button"
                          className="btn-primary"
                          onClick={() =>
                            api.documents
                              .downloadGenerated(g.downloadUrl, `${g.title}.${g.format}`)
                              .catch((err) => setError(err.message))
                          }
                        >
                          <Download size={14} />
                          <span>Download</span>
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-danger-ghost"
                          onClick={() => handleDeleteGenerated(g.id)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Full-Screen Document Viewer Overlay */}
      {isPreviewFullScreen && (
        <div
          className="doc-studio-fullscreen-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Full Screen Document Viewer"
        >
          <div className="doc-studio-fullscreen-bar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
              <FileText size={16} color="var(--accent-primary)" />
              <span
                style={{
                  fontWeight: 600,
                  fontSize: 14,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {activeDoc?.filename || 'Document Preview'}
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '4px 7px' }}
                  disabled={previewPage <= 1}
                  onClick={() => setPreviewPage((p) => Math.max(1, p - 1))}
                  aria-label="Previous page"
                >
                  <ChevronLeft size={14} />
                </button>
                <span
                  style={{
                    fontSize: 12,
                    padding: '4px 10px',
                    borderRadius: 'var(--radius-sm)',
                    background: 'var(--bg-root)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  Page {previewPage} of {totalPages}
                </span>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '4px 7px' }}
                  disabled={previewPage >= totalPages}
                  onClick={() => setPreviewPage((p) => Math.min(totalPages, p + 1))}
                  aria-label="Next page"
                >
                  <ChevronRight size={14} />
                </button>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '4px 7px' }}
                  disabled={previewZoom <= 75}
                  onClick={() => setPreviewZoom((z) => Math.max(75, z - 15))}
                  aria-label="Zoom out"
                >
                  <ZoomOut size={14} />
                </button>
                <span
                  style={{
                    fontSize: 12,
                    color: 'var(--text-secondary)',
                    minWidth: 40,
                    textAlign: 'center',
                  }}
                >
                  {previewZoom}%
                </span>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '4px 7px' }}
                  disabled={previewZoom >= 160}
                  onClick={() => setPreviewZoom((z) => Math.min(160, z + 15))}
                  aria-label="Zoom in"
                >
                  <ZoomIn size={14} />
                </button>
              </div>

              <button
                type="button"
                className="btn-primary"
                style={{ padding: '6px 12px', fontSize: 12.5 }}
                onClick={() => setIsPreviewFullScreen(false)}
                aria-label="Exit full screen"
              >
                <Minimize2 size={14} />
                <span>Exit Full Screen</span>
              </button>
            </div>
          </div>

          <div className="doc-studio-fullscreen-body">
            {renderDocumentPreviewContent(true)}
          </div>
        </div>
      )}
    </div>
  );
}
