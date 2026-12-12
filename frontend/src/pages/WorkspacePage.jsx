import React, { useRef, useState } from 'react';
import Editor, { DiffEditor } from '@monaco-editor/react';
import {
  AlertCircle,
  Bug,
  Check,
  Code2,
  Copy,
  Download,
  FilePlus,
  GitCompare,
  Loader2,
  Play,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  Upload,
  Wand2,
} from 'lucide-react';
import MarkdownRenderer from '../components/MarkdownRenderer.jsx';
import { api, streamPost } from '../services/api.js';
import {
  ACCEPTED_FILE_EXTENSIONS,
  SUPPORTED_LANGUAGES,
  detectLanguageFromFilename,
  downloadTextFile,
} from '../utils/languageUtils.js';

const DEFAULT_STARTER_FILE = {
  id: 'starter-1',
  name: 'index.js',
  language: 'javascript',
  content: `// Paste your code or upload files to analyze, debug, or modify with Gnanesh AI
function calculateTotal(items) {
  let total = 0;
  for (let i = 0; i <= items.length; i++) {
    total += items[i].price;
  }
  return total;
}
`,
};

export default function WorkspacePage({
  files,
  setFiles,
  activeFileId,
  setActiveFileId,
  selectedModel,
  responseLanguage,
  onProjectSaved,
}) {
  const [viewMode, setViewMode] = useState('editor'); // 'editor' | 'diff'
  const [mobilePane, setMobilePane] = useState('editor'); // 'files' | 'editor' | 'ai'
  const [updatedCode, setUpdatedCode] = useState('');
  const [aiResponse, setAiResponse] = useState('');
  const [aiPrompt, setAiPrompt] = useState('');
  const [selectedAction, setSelectedAction] = useState('analyze');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [newFileName, setNewFileName] = useState('');
  const [showNewFileInput, setShowNewFileInput] = useState(false);

  const fileInputRef = useRef(null);
  const abortRef = useRef(null);

  const activeFile = files.find((f) => f.id === activeFileId) || files[0] || DEFAULT_STARTER_FILE;

  const updateActiveFile = (patch) => {
    setFiles((prev) => prev.map((f) => (f.id === activeFile.id ? { ...f, ...patch } : f)));
  };

  const handleUploadFiles = async (e) => {
    const selected = Array.from(e.target.files || []);
    if (selected.length === 0) return;
    setError('');
    setStatusMsg('');

    try {
      const data = await api.uploadFiles(selected);
      if (data.files?.length) {
        setFiles((prev) => {
          const existingNames = new Set(prev.map((f) => f.name));
          const merged = [...prev];
          for (const uploaded of data.files) {
            if (!existingNames.has(uploaded.name)) {
              merged.push(uploaded);
            } else {
              const idx = merged.findIndex((f) => f.name === uploaded.name);
              merged[idx] = uploaded;
            }
          }
          return merged;
        });
        setActiveFileId(data.files[0].id);
        setUpdatedCode('');
        setViewMode('editor');
        setStatusMsg(`Loaded ${data.files.length} file(s) safely.`);
      }
      if (data.rejected?.length) {
        setError(data.rejected.map((r) => r.error).join(' '));
      }
    } catch (err) {
      setError(err.message);
    } finally {
      e.target.value = '';
    }
  };

  const handleCreateNewFile = (e) => {
    e.preventDefault();
    const clean = newFileName.trim();
    if (!clean) return;
    const created = {
      id: `file-${Date.now()}`,
      name: clean,
      language: detectLanguageFromFilename(clean),
      content: '',
    };
    setFiles((prev) => [...prev, created]);
    setActiveFileId(created.id);
    setNewFileName('');
    setShowNewFileInput(false);
    setViewMode('editor');
  };

  const handleDeleteFile = (id) => {
    if (files.length <= 1) {
      updateActiveFile({ content: '' });
      return;
    }
    const remaining = files.filter((f) => f.id !== id);
    setFiles(remaining);
    if (activeFile.id === id) {
      setActiveFileId(remaining[0].id);
      setUpdatedCode('');
      setViewMode('editor');
    }
  };

  const handleCopyCode = async () => {
    const textToCopy = viewMode === 'diff' && updatedCode ? updatedCode : activeFile.content;
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  const handleDownloadActive = () => {
    const content = viewMode === 'diff' && updatedCode ? updatedCode : activeFile.content;
    const filename =
      viewMode === 'diff' && updatedCode ? `updated-${activeFile.name}` : activeFile.name;
    downloadTextFile(filename, content);
  };

  const handleResetWorkspace = () => {
    setFiles([DEFAULT_STARTER_FILE]);
    setActiveFileId(DEFAULT_STARTER_FILE.id);
    setUpdatedCode('');
    setAiResponse('');
    setAiPrompt('');
    setError('');
    setStatusMsg('');
    setViewMode('editor');
  };

  const handleSaveProject = async () => {
    const projectName = window.prompt(
      'Enter a name for this saved project:',
      activeFile.name.replace(/\.[^.]+$/, '') || 'My Workspace Project'
    );
    if (!projectName || !projectName.trim()) return;
    setError('');
    try {
      await api.createProject({
        name: projectName.trim(),
        description: `${files.length} file(s) • Primary: ${activeFile.name}`,
        activeFile: activeFile.name,
        files,
      });
      setStatusMsg(`Saved project "${projectName.trim()}".`);
      onProjectSaved?.();
    } catch (err) {
      setError(err.message);
    }
  };

  const handleRunAnalysis = async (actionOverride) => {
    const action = actionOverride || selectedAction;
    if (isAnalyzing) return;
    setSelectedAction(action);
    setError('');
    setStatusMsg('');
    setAiResponse('');
    setUpdatedCode('');
    setIsAnalyzing(true);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      await streamPost(
        '/workspace/analyze',
        {
          files,
          activeFileName: activeFile.name,
          action,
          prompt: aiPrompt,
          model: selectedModel,
          responseLanguage,
        },
        {
          signal: controller.signal,
          onToken: (token) => {
            setAiResponse((prev) => prev + token);
          },
          onDone: (data) => {
            if (data?.response) setAiResponse(data.response);
            if (data?.updatedCode) {
              setUpdatedCode(data.updatedCode);
            }
            setIsAnalyzing(false);
          },
          onError: (err) => {
            setError(err.message);
            setIsAnalyzing(false);
          },
        }
      );
    } catch (err) {
      if (err.name !== 'AbortError') {
        setError(err.message || 'Workspace analysis failed.');
      }
    } finally {
      setIsAnalyzing(false);
    }
  };

  const handleApplyUpdatedCode = () => {
    if (!updatedCode) return;
    updateActiveFile({ content: updatedCode });
    setViewMode('editor');
    setStatusMsg(`Applied AI changes to ${activeFile.name}.`);
  };

  return (
    <div className="workspace-page">
      <div className="workspace-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={ACCEPTED_FILE_EXTENSIONS}
            onChange={handleUploadFiles}
            style={{ display: 'none' }}
          />
          <button
            type="button"
            className="btn-secondary"
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={14} />
            <span>Upload Files</span>
          </button>

          <button type="button" className="btn-secondary" onClick={handleSaveProject}>
            <Save size={14} />
            <span>Save Project</span>
          </button>

          <button
            type="button"
            className={`btn-secondary ${viewMode === 'editor' ? 'active' : ''}`}
            onClick={() => setViewMode('editor')}
            style={
              viewMode === 'editor'
                ? { borderColor: 'var(--accent-primary)', background: 'var(--accent-muted)' }
                : undefined
            }
          >
            <Code2 size={14} />
            <span>Editor</span>
          </button>

          <button
            type="button"
            className="btn-secondary"
            disabled={!updatedCode}
            onClick={() => setViewMode('diff')}
            style={
              viewMode === 'diff'
                ? { borderColor: 'var(--accent-primary)', background: 'var(--accent-muted)' }
                : undefined
            }
            title={
              updatedCode
                ? 'Compare original vs AI updated code'
                : 'Run AI analysis/modification first to view diff'
            }
          >
            <GitCompare size={14} />
            <span>Before / After Diff</span>
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {viewMode === 'diff' && updatedCode && (
            <button type="button" className="btn-primary" onClick={handleApplyUpdatedCode}>
              <Check size={14} />
              <span>Apply to {activeFile.name}</span>
            </button>
          )}

          <button type="button" className="btn-secondary" onClick={handleCopyCode}>
            {copied ? <Check size={14} color="#22C55E" /> : <Copy size={14} />}
            <span>{copied ? 'Copied' : 'Copy Code'}</span>
          </button>

          <button type="button" className="btn-secondary" onClick={handleDownloadActive}>
            <Download size={14} />
            <span>Download</span>
          </button>

          <button
            type="button"
            className="btn-ghost btn-danger-ghost"
            onClick={handleResetWorkspace}
            title="Reset workspace"
          >
            <RotateCcw size={14} />
            <span>Reset</span>
          </button>
        </div>
      </div>

      {(error || statusMsg) && (
        <div style={{ padding: '8px 14px', background: 'var(--bg-root)' }}>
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
        </div>
      )}

      <div className="workspace-mobile-tabs" role="tablist" aria-label="Workspace panels">
        {[
          { id: 'files', label: `Files (${files.length})` },
          { id: 'editor', label: 'Editor' },
          { id: 'ai', label: 'AI Assistant' },
        ].map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={mobilePane === tab.id}
            className={`workspace-mobile-tab ${mobilePane === tab.id ? 'active' : ''}`}
            onClick={() => setMobilePane(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className="workspace-grid">
        {/* Left: File Explorer */}
        <div className={`file-explorer ${mobilePane === 'files' ? 'mobile-active' : ''}`}>
          <div className="panel-header">
            <span>Files ({files.length})</span>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setShowNewFileInput((v) => !v)}
              title="New file"
              style={{ padding: 3 }}
            >
              <FilePlus size={14} />
            </button>
          </div>

          {showNewFileInput && (
            <form
              onSubmit={handleCreateNewFile}
              style={{ padding: '8px 10px', borderBottom: '1px solid var(--border-subtle)' }}
            >
              <input
                type="text"
                className="form-input"
                placeholder="e.g. style.css"
                value={newFileName}
                onChange={(e) => setNewFileName(e.target.value)}
                style={{ width: '100%', fontSize: 12, padding: '5px 8px' }}
                autoFocus
              />
            </form>
          )}

          <div style={{ flex: 1, overflowY: 'auto', padding: 8, display: 'flex', flexDirection: 'column', gap: 2 }}>
            {files.map((file) => (
              <div
                key={file.id}
                className={`conversation-item ${file.id === activeFile.id ? 'active' : ''}`}
              >
                <button
                  type="button"
                  className="conversation-title"
                  onClick={() => {
                    setActiveFileId(file.id);
                    setUpdatedCode('');
                    setViewMode('editor');
                  }}
                >
                  {file.name}
                </button>
                <button
                  type="button"
                  className="conversation-delete"
                  title="Remove or clear file"
                  onClick={() => handleDeleteFile(file.id)}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))}
          </div>
        </div>

        {/* Center: Monaco Editor / Diff Viewer */}
        <div className={`editor-pane ${mobilePane === 'editor' ? 'mobile-active' : ''}`}>
          <div className="editor-tabs">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12.5, fontWeight: 500 }}>
                {activeFile.name}
              </span>
              {viewMode === 'diff' && (
                <span
                  style={{
                    fontSize: 11,
                    padding: '2px 7px',
                    borderRadius: 4,
                    background: 'var(--accent-muted)',
                    color: 'var(--accent-primary)',
                  }}
                >
                  Before vs After
                </span>
              )}
            </div>

            <select
              className="select-compact"
              value={activeFile.language}
              onChange={(e) => updateActiveFile({ language: e.target.value })}
              aria-label="Code language"
            >
              {SUPPORTED_LANGUAGES.map((lang) => (
                <option key={lang.id} value={lang.id}>
                  {lang.label}
                </option>
              ))}
            </select>
          </div>

          <div style={{ flex: 1, minHeight: 0 }}>
            {viewMode === 'diff' && updatedCode ? (
              <DiffEditor
                height="100%"
                theme="vs-dark"
                language={activeFile.language}
                original={activeFile.content}
                modified={updatedCode}
                options={{
                  readOnly: true,
                  renderSideBySide: true,
                  minimap: { enabled: false },
                  fontSize: 13,
                  fontFamily: "'JetBrains Mono', monospace",
                  scrollBeyondLastLine: false,
                }}
              />
            ) : (
              <Editor
                height="100%"
                theme="vs-dark"
                language={activeFile.language}
                value={activeFile.content}
                onChange={(val) => updateActiveFile({ content: val ?? '' })}
                options={{
                  minimap: { enabled: false },
                  fontSize: 13,
                  fontFamily: "'JetBrains Mono', monospace",
                  wordWrap: 'on',
                  automaticLayout: true,
                  scrollBeyondLastLine: false,
                  tabSize: 2,
                }}
              />
            )}
          </div>
        </div>

        {/* Right: AI Assistant Panel */}
        <div className={`ai-panel ${mobilePane === 'ai' ? 'mobile-active' : ''}`}>
          <div className="panel-header">
            <span>AI Code Assistant</span>
            <Sparkles size={14} color="var(--accent-primary)" />
          </div>

          <div
            style={{
              padding: '10px 12px',
              borderBottom: '1px solid var(--border-subtle)',
              display: 'flex',
              flexWrap: 'wrap',
              gap: 6,
            }}
          >
            {[
              { id: 'analyze', label: 'Analyze', icon: Sparkles },
              { id: 'debug', label: 'Debug', icon: Bug },
              { id: 'modify', label: 'Modify', icon: Wand2 },
              { id: 'explain', label: 'Explain', icon: Code2 },
              { id: 'refactor', label: 'Refactor', icon: Play },
            ].map((act) => {
              const Icon = act.icon;
              return (
                <button
                  key={act.id}
                  type="button"
                  className="btn-secondary"
                  disabled={isAnalyzing}
                  onClick={() => handleRunAnalysis(act.id)}
                  style={{
                    padding: '5px 9px',
                    fontSize: 12,
                    borderColor:
                      selectedAction === act.id ? 'var(--accent-primary)' : undefined,
                  }}
                >
                  <Icon size={12} />
                  <span>{act.label}</span>
                </button>
              );
            })}
          </div>

          <div className="ai-panel-body">
            {!aiResponse && !isAnalyzing ? (
              <div style={{ color: 'var(--text-secondary)', fontSize: 12.5, lineHeight: 1.6 }}>
                Select an action above or describe your change below in English, Tamil, or
                Tanglish. Gnanesh AI will inspect all open workspace files and preserve
                relationships between them.
              </div>
            ) : (
              <>
                {isAnalyzing && !aiResponse && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <Loader2 size={15} className="spin" />
                    <span>Analyzing workspace...</span>
                  </div>
                )}
                {aiResponse && <MarkdownRenderer content={aiResponse} />}
              </>
            )}
          </div>

          <div className="ai-panel-footer">
            <textarea
              className="form-input"
              rows={3}
              placeholder="Instruction (e.g., 'Indha code-la header mattum responsive pannu')"
              value={aiPrompt}
              onChange={(e) => setAiPrompt(e.target.value)}
              style={{ resize: 'none', fontSize: 12.5 }}
            />
            <button
              type="button"
              className="btn-primary"
              disabled={isAnalyzing}
              onClick={() => handleRunAnalysis(selectedAction)}
              style={{ width: '100%' }}
            >
              {isAnalyzing ? (
                <>
                  <Loader2 size={14} className="spin" />
                  <span>Running AI...</span>
                </>
              ) : (
                <>
                  <Sparkles size={14} />
                  <span>Run on Workspace</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
