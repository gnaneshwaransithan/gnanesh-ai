import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Download,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  GitCompare,
  Loader2,
  RotateCw,
  Send,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import MarkdownRenderer from '../components/MarkdownRenderer.jsx';
import AdvancedDocumentCreator from '../components/AdvancedDocumentCreator.jsx';
import DocumentToolsPanel from '../components/DocumentToolsPanel.jsx';
import { api, streamPost } from '../services/api.js';

function formatBytes(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const MOCK_UPLOADED_DOCS = [
  {
    id: 'preview-doc-1',
    filename: 'architecture-spec.pdf',
    fileType: 'pdf',
    sizeBytes: 245760,
    createdAt: '2026-12-01T10:00:00.000Z',
  },
  {
    id: 'preview-doc-2',
    filename: 'api-notes.md',
    fileType: 'md',
    sizeBytes: 18432,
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
          paragraphs: ['In-memory preview document for local mobile responsiveness testing.'],
        },
      ],
    },
  },
];

export default function DocumentStudioPage({ selectedModel, previewMode = false }) {
  const [tab, setTab] = useState('ask'); // 'ask' | 'create' | 'history' | 'generated'
  const [documents, setDocuments] = useState([]);
  const [generatedDocs, setGeneratedDocs] = useState([]);

  // Upload & Ask state
  const [selectedDocId, setSelectedDocId] = useState('');
  const [secondDocId, setSecondDocId] = useState('');
  const [qaHistory, setQaHistory] = useState([]);
  const [question, setQuestion] = useState('');
  const [uploading, setUploading] = useState(false);
  const [asking, setAsking] = useState(false);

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

  const loadData = useCallback(async () => {
    if (previewMode) {
      setDocuments(MOCK_UPLOADED_DOCS);
      setGeneratedDocs(MOCK_GENERATED_DOCS);
      if (!selectedDocId) {
        setSelectedDocId(MOCK_UPLOADED_DOCS[0].id);
      }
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
      if (docsList.length > 0 && !selectedDocId) {
        setSelectedDocId(docsList[0].id);
      }
    } catch (err) {
      setError(err.message);
    }
  }, [previewMode, selectedDocId]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleUploadDocument = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError('');
    setStatusMsg('');
    setUploading(true);
    try {
      const res = await api.documents.upload(file);
      const doc = res.document;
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
      e.target.value = '';
    }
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
        ? 'Compare Document A and Document B'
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

  const activeDoc = documents.find((d) => d.id === selectedDocId);

  return (
    <div className="page-scroll">
      <div className="page-container" style={{ maxWidth: 980 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 12,
          }}
        >
          <div>
            <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>Document Studio</h2>
            <p style={{ color: 'var(--text-secondary)', fontSize: 13.5 }}>
              Upload PDF, DOCX, TXT, or XLSX files to analyze &amp; ask questions, or generate
              formatted reports and Excel sheets.
            </p>
          </div>

          <div style={{ display: 'flex', gap: 8 }}>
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
              {uploading ? <Loader2 size={14} className="spin" /> : <Upload size={14} />}
              <span>{uploading ? 'Uploading...' : 'Upload Document'}</span>
            </button>
          </div>
        </div>

        {/* Sub-navigation Tabs */}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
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
                className="btn-secondary"
                onClick={() => setTab(t.id)}
                style={
                  tab === t.id
                    ? { borderColor: 'var(--accent-primary)', background: 'var(--accent-muted)' }
                    : undefined
                }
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
        {statusMsg && !error && (
          <div className="alert alert-success">
            <Check size={15} />
            <span>{statusMsg}</span>
          </div>
        )}

        {/* TAB 1: ASK ABOUT DOCUMENT */}
        {tab === 'tools' && <DocumentToolsPanel />}

        {tab === 'ask' && (
          <div className="card form-grid">
            <div className="responsive-two-col">
              <div className="form-field">
                <label className="form-label">Primary Document</label>
                <select
                  className="form-input"
                  value={selectedDocId}
                  onChange={(e) => {
                    setSelectedDocId(e.target.value);
                    setQaHistory([]);
                  }}
                >
                  <option value="">-- Select uploaded document --</option>
                  {documents.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.filename} ({d.fileType.toUpperCase()})
                    </option>
                  ))}
                </select>
              </div>

              <div className="form-field">
                <label className="form-label">Second Document (Optional, for Compare)</label>
                <select
                  className="form-input"
                  value={secondDocId}
                  onChange={(e) => setSecondDocId(e.target.value)}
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
              </div>
            </div>

            {activeDoc && (
              <div
                style={{
                  fontSize: 12,
                  color: 'var(--text-secondary)',
                  padding: '8px 10px',
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--bg-root)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <strong>{activeDoc.filename}</strong> • {formatBytes(activeDoc.sizeBytes)} •{' '}
                {activeDoc.metadata?.charCount?.toLocaleString() || 0} chars
                {activeDoc.metadata?.pageCount ? ` • ${activeDoc.metadata.pageCount} page(s)` : ''}
                {activeDoc.metadata?.sheetCount
                  ? ` • ${activeDoc.metadata.sheetCount} worksheet(s)`
                  : ''}
              </div>
            )}

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {[
                { id: 'summarize', label: 'Summarize' },
                { id: 'explain', label: 'Explain Simply' },
                { id: 'extract', label: 'Extract Dates / Amounts / Key Points' },
                { id: 'translate', label: 'Translate to Tanglish' },
                { id: 'compare', label: 'Compare Two Docs', icon: GitCompare },
              ].map((act) => (
                <button
                  key={act.id}
                  type="button"
                  className="btn-secondary"
                  disabled={!selectedDocId || asking}
                  onClick={() =>
                    handleRunDocAi(
                      act.id,
                      act.id === 'translate'
                        ? 'Translate the key points of this document into simple Tanglish.'
                        : ''
                    )
                  }
                >
                  <span>{act.label}</span>
                </button>
              ))}
            </div>

            {qaHistory.length > 0 && (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 12,
                  maxHeight: 420,
                  overflowY: 'auto',
                  padding: 12,
                  background: 'var(--bg-root)',
                  borderRadius: 'var(--radius-sm)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                {qaHistory.map((m) => (
                  <div key={m.id} className={`message-row ${m.role}`}>
                    <div className={`message-avatar ${m.role === 'user' ? 'user' : 'ai'}`}>
                      {m.role === 'user' ? 'You' : 'GA'}
                    </div>
                    <div className="message-bubble">
                      {m.role === 'assistant' ? (
                        m.content ? (
                          <MarkdownRenderer content={m.content} />
                        ) : (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <Loader2 size={14} className="spin" />
                            <span>Reading document...</span>
                          </div>
                        )
                      ) : (
                        <div>{m.content}</div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div style={{ display: 'flex', gap: 8 }}>
              <input
                type="text"
                className="form-input"
                style={{ flex: 1 }}
                placeholder="Ask a question about the document (English, Tamil, or Tanglish)..."
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleRunDocAi('ask');
                }}
              />
              <button
                type="button"
                className="btn-primary"
                disabled={!selectedDocId || !question.trim() || asking}
                onClick={() => handleRunDocAi('ask')}
              >
                <Send size={14} />
                <span>Ask</span>
              </button>
            </div>
          </div>
        )}

        {/* TAB 2A: AI CREATE DOCUMENT */}
        {tab === 'ai-create' && (
          <AdvancedDocumentCreator
            selectedModel={selectedModel}
            onExported={loadData}
            previewMode={previewMode}
          />
        )}

        {/* TAB 2: CREATE DOCUMENT */}
        {tab === 'create' && (
          <div className="card form-grid">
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
                  Editable Document Structure (edit any title, text, table, or Excel formula before
                  exporting)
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
        )}

        {/* TAB 3: DOCUMENT HISTORY */}
        {tab === 'history' && (
          <div style={{ display: 'grid', gap: 10 }}>
            {documents.length === 0 ? (
              <div className="card" style={{ textAlign: 'center', color: 'var(--text-secondary)' }}>
                No uploaded documents yet.
              </div>
            ) : (
              documents.map((doc) => (
                <div
                  key={doc.id}
                  className="card"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: 12,
                  }}
                >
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

        {/* TAB 4: GENERATED FILES */}
        {tab === 'generated' && (
          <div style={{ display: 'grid', gap: 10 }}>
            {generatedDocs.length === 0 ? (
              <div className="card" style={{ textAlign: 'center', color: 'var(--text-secondary)' }}>
                No generated documents yet.
              </div>
            ) : (
              generatedDocs.map((g) => (
                <div
                  key={g.id}
                  className="card"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: 12,
                  }}
                >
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
  );
}
