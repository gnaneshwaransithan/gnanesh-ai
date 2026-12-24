import React, { useMemo, useRef, useState } from 'react';
import Editor, { DiffEditor } from '@monaco-editor/react';
import {
  AlertCircle,
  BookOpen,
  Bug,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  FileCode2,
  FilePlus,
  FlaskConical,
  Folder,
  GitCompare,
  Loader2,
  Play,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
  X,
  Zap,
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

function formatBytes(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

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
  const [editorTheme, setEditorTheme] = useState('vs-dark'); // 'vs-dark' | 'light'
  const [showLineNumbers, setShowLineNumbers] = useState(true);
  const [folderOpen, setFolderOpen] = useState(true);
  const [fileSearch, setFileSearch] = useState('');

  const [terminalTab, setTerminalTab] = useState('terminal'); // 'terminal' | 'console' | 'problems'
  const [terminalOpen, setTerminalOpen] = useState(true);
  const [terminalLogs, setTerminalLogs] = useState([
    '$ Ready. Click "Run Code" to execute JavaScript in the local sandbox.',
  ]);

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

  const totalBytes = useMemo(
    () => files.reduce((sum, f) => sum + String(f?.content || '').length, 0),
    [files]
  );

  const visibleFiles = useMemo(() => {
    const q = fileSearch.trim().toLowerCase();
    if (!q) return files;
    return files.filter((f) => String(f.name || '').toLowerCase().includes(q));
  }, [files, fileSearch]);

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

  const handleRunCode = () => {
    setTerminalOpen(true);
    setTerminalTab('terminal');
    const lang = String(activeFile.language || '').toLowerCase();
    const t0 = performance.now();
    if (lang !== 'javascript' && lang !== 'typescript') {
      setTerminalLogs([
        `$ run src/${activeFile.name}`,
        `> Static check complete for ${activeFile.name} (${lang}).`,
        `> Direct in-browser execution is supported for JavaScript files.`,
      ]);
      return;
    }

    // Execute untrusted JS inside an isolated sandboxed iframe (allow-scripts ONLY, no allow-same-origin)
    // so it has zero access to app DOM, cookies, localStorage, CSRF token, or authenticated APIs.
    const runId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const runnerHtml = `<!doctype html><html><body><script>
      (function () {
        var logs = [];
        var fmt = function (v) {
          if (typeof v === 'object' && v !== null) {
            try { return JSON.stringify(v); } catch (_) { return String(v); }
          }
          return String(v);
        };
        var safeConsole = {
          log: function () { logs.push('> ' + Array.prototype.map.call(arguments, fmt).join(' ')); },
          warn: function () { logs.push('> [warn] ' + Array.prototype.map.call(arguments, fmt).join(' ')); },
          error: function () { logs.push('> [error] ' + Array.prototype.map.call(arguments, fmt).join(' ')); },
        };
        try {
          var fn = new Function('console', ${JSON.stringify(activeFile.content)});
          var ret = fn(safeConsole);
          if (ret !== undefined) logs.push('> Return: ' + fmt(ret));
          parent.postMessage({ type: 'gnanesh-ws-run', runId: ${JSON.stringify(runId)}, ok: true, logs: logs }, '*');
        } catch (err) {
          parent.postMessage({ type: 'gnanesh-ws-run', runId: ${JSON.stringify(runId)}, ok: false, error: err && err.message ? err.message : String(err), logs: logs }, '*');
        }
      })();
    <\/script></body></html>`;

    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.style.display = 'none';

    let settled = false;
    const cleanup = () => {
      window.removeEventListener('message', onMsg);
      clearTimeout(timer);
      if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
    };

    const onMsg = (ev) => {
      if (ev.source !== iframe.contentWindow) return;
      if (!ev.data || ev.data.type !== 'gnanesh-ws-run' || ev.data.runId !== runId) return;
      if (settled) return;
      settled = true;
      cleanup();
      const elapsed = Math.max(1, Math.round(performance.now() - t0));
      const out = Array.isArray(ev.data.logs) ? ev.data.logs : [];
      if (ev.data.ok) {
        if (out.length === 0) out.push('> (no console output)');
        out.push('');
        out.push(`> Process finished with exit code 0 (${elapsed}ms)`);
        setTerminalLogs([`$ node src/${activeFile.name}`, ...out]);
      } else {
        setTerminalLogs([
          `$ node src/${activeFile.name}`,
          ...out,
          `> Error: ${ev.data.error}`,
          `> Process exited with code 1 (${elapsed}ms)`,
        ]);
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      setTerminalLogs([
        `$ node src/${activeFile.name}`,
        '> Error: Execution timed out (3000ms limit).',
        '> Process exited with code 1',
      ]);
    }, 3000);

    window.addEventListener('message', onMsg);
    iframe.srcdoc = runnerHtml;
    document.body.appendChild(iframe);
  };

  const handleRunAnalysis = async (actionOverride, promptOverride) => {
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
          prompt: promptOverride !== undefined ? promptOverride : aiPrompt,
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
    <div className="ws-shell">
      {/* Page Title */}
      <div className="ws-page-head">
        <h1 className="ws-page-title">Coding Workspace</h1>
      </div>

      {/* Top Workspace Action Bar */}
      <div className="ws-top-card">
        <div className="ws-top-meta">
          <div className="ws-top-title-row">
            <Folder size={16} color="var(--text-secondary)" />
            <strong>{activeFile.name.replace(/\.[^.]+$/, '') || 'My'} Workspace</strong>
            <span className="ws-sqlite-pill">Local SQLite Workspace</span>
          </div>
          <div className="ws-top-right-meta">
            <span>{files.length} Files</span>
            <span>&bull;</span>
            <span>Language: {activeFile.language}</span>
          </div>
        </div>

        <div className="ws-top-actions">
          <div className="ws-btn-group">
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
              className="btn-secondary ws-btn"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={14} />
              <span>Upload Files</span>
            </button>

            <button type="button" className="btn-secondary ws-btn" onClick={handleSaveProject}>
              <Save size={14} />
              <span>Save Project</span>
            </button>

            <button
              type="button"
              className="btn-secondary ws-btn"
              onClick={handleResetWorkspace}
              title="Revert / Reset workspace"
            >
              <RotateCcw size={14} />
              <span>Revert Changes</span>
            </button>

            <button type="button" className="btn-secondary ws-btn" onClick={handleRunCode}>
              <Play size={14} />
              <span>Run Code</span>
            </button>

            {viewMode === 'diff' && updatedCode && (
              <button type="button" className="btn-primary ws-btn" onClick={handleApplyUpdatedCode}>
                <Check size={14} />
                <span>Apply to {activeFile.name}</span>
              </button>
            )}
          </div>

          <div className="ws-btn-group">
            <button type="button" className="btn-secondary ws-btn" onClick={handleCopyCode}>
              {copied ? <Check size={14} color="#16A34A" /> : <Copy size={14} />}
              <span>{copied ? 'Copied' : 'Copy Code'}</span>
            </button>

            <button type="button" className="btn-secondary ws-btn" onClick={handleDownloadActive}>
              <Download size={14} />
              <span>Download Project</span>
            </button>
          </div>
        </div>
      </div>

      {(error || statusMsg) && (
        <div className="ws-alerts">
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

      {/* Mobile Tabs */}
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

      {/* Main 3-Column IDE Frame */}
      <div className="workspace-grid ws-main-card">
        {/* LEFT: PROJECT FILES */}
        <aside className={`file-explorer ${mobilePane === 'files' ? 'mobile-active' : ''}`}>
          <div className="panel-header">
            <span>PROJECT FILES</span>
            <div className="ws-files-head-actions">
              <button
                type="button"
                className="ws-mini-link"
                onClick={() => setShowNewFileInput((v) => !v)}
              >
                <FilePlus size={12} />
                <span>+ New File</span>
              </button>
            </div>
          </div>

          <div className="ws-file-search-wrap">
            <Search size={13} color="var(--text-muted)" />
            <input
              type="text"
              className="ws-file-search-input"
              placeholder="Search files..."
              value={fileSearch}
              onChange={(e) => setFileSearch(e.target.value)}
            />
          </div>

          {showNewFileInput && (
            <form
              onSubmit={handleCreateNewFile}
              style={{ padding: '6px 10px', borderBottom: '1px solid var(--border-subtle)' }}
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

          <div className="ws-file-tree">
            <button
              type="button"
              className="ws-folder-row"
              onClick={() => setFolderOpen((v) => !v)}
            >
              {folderOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <Folder size={13} color="#64748B" />
              <span>src/</span>
            </button>

            {folderOpen &&
              visibleFiles.map((file) => {
                const isActive = file.id === activeFile.id;
                return (
                  <div
                    key={file.id}
                    className={`ws-file-row ${isActive ? 'active' : ''}`}
                  >
                    <button
                      type="button"
                      className="ws-file-btn"
                      onClick={() => {
                        setActiveFileId(file.id);
                        setUpdatedCode('');
                        setViewMode('editor');
                      }}
                    >
                      <FileCode2 size={13} color={isActive ? '#F59E0B' : '#64748B'} />
                      <span>{file.name}</span>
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
                );
              })}
          </div>

          <div className="ws-explorer-footer">
            Local SQLite Workspace &bull; {formatBytes(totalBytes)}
          </div>
        </aside>

        {/* CENTER: FILE TABS + MONACO EDITOR + TERMINAL */}
        <section className={`editor-pane ${mobilePane === 'editor' ? 'mobile-active' : ''}`}>
          {/* Open File Tabs */}
          <div className="ws-open-tabs">
            {files.map((file) => {
              const isActive = file.id === activeFile.id;
              return (
                <div key={file.id} className={`ws-tab ${isActive ? 'active' : ''}`}>
                  <button
                    type="button"
                    className="ws-tab-label"
                    onClick={() => {
                      setActiveFileId(file.id);
                      setUpdatedCode('');
                      setViewMode('editor');
                    }}
                  >
                    <FileCode2 size={12} color={isActive ? '#F59E0B' : 'var(--text-muted)'} />
                    <span>{file.name}</span>
                  </button>
                  {files.length > 1 && (
                    <button
                      type="button"
                      className="ws-tab-close"
                      onClick={() => handleDeleteFile(file.id)}
                      aria-label={`Close ${file.name}`}
                    >
                      <X size={11} />
                    </button>
                  )}
                </div>
              );
            })}
            <button
              type="button"
              className="ws-tab-add"
              onClick={() => setShowNewFileInput(true)}
              title="New file"
            >
              +
            </button>
          </div>

          {/* Language & Theme Bar */}
          <div className="editor-tabs">
            <div className="ws-editor-meta-left">
              <label className="ws-inline-select">
                <span>Language:</span>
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
              </label>

              <label className="ws-inline-select">
                <span>Theme:</span>
                <select
                  className="select-compact"
                  value={editorTheme}
                  onChange={(e) => setEditorTheme(e.target.value)}
                  aria-label="Editor theme"
                >
                  <option value="vs-dark">Dark (Slate)</option>
                  <option value="light">Light</option>
                </select>
              </label>
            </div>

            <div className="ws-editor-meta-right">
              <button
                type="button"
                className={`ws-sub-toggle ${showLineNumbers ? 'active' : ''}`}
                onClick={() => setShowLineNumbers((v) => !v)}
              >
                Lines
              </button>
              <button
                type="button"
                className={`ws-sub-toggle ${viewMode === 'diff' ? 'active' : ''}`}
                disabled={!updatedCode}
                onClick={() => setViewMode((v) => (v === 'diff' ? 'editor' : 'diff'))}
                title={updatedCode ? 'Compare before/after diff' : 'Run AI refactor to view diff'}
              >
                <GitCompare size={12} />
                <span>Diff</span>
              </button>
            </div>
          </div>

          {/* Monaco Editor */}
          <div style={{ flex: 1, minHeight: 0 }}>
            {viewMode === 'diff' && updatedCode ? (
              <DiffEditor
                height="100%"
                theme={editorTheme}
                language={activeFile.language}
                original={activeFile.content}
                modified={updatedCode}
                options={{
                  readOnly: true,
                  renderSideBySide: true,
                  minimap: { enabled: true },
                  lineNumbers: showLineNumbers ? 'on' : 'off',
                  fontSize: 13,
                  fontFamily: "'JetBrains Mono', monospace",
                  scrollBeyondLastLine: false,
                }}
              />
            ) : (
              <Editor
                height="100%"
                theme={editorTheme}
                language={activeFile.language}
                value={activeFile.content}
                onChange={(val) => updateActiveFile({ content: val ?? '' })}
                options={{
                  minimap: { enabled: true },
                  lineNumbers: showLineNumbers ? 'on' : 'off',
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

          {/* Bottom Terminal / Console Drawer */}
          <div className={`ws-terminal ${terminalOpen ? 'open' : 'collapsed'}`}>
            <div className="ws-terminal-bar">
              <div className="ws-terminal-tabs">
                <button
                  type="button"
                  className={terminalTab === 'terminal' ? 'active' : ''}
                  onClick={() => {
                    setTerminalTab('terminal');
                    setTerminalOpen(true);
                  }}
                >
                  <Terminal size={12} />
                  <span>Terminal</span>
                </button>
                <button
                  type="button"
                  className={terminalTab === 'console' ? 'active' : ''}
                  onClick={() => {
                    setTerminalTab('console');
                    setTerminalOpen(true);
                  }}
                >
                  <span>Console Output</span>
                </button>
                <button
                  type="button"
                  className={terminalTab === 'problems' ? 'active' : ''}
                  onClick={() => {
                    setTerminalTab('problems');
                    setTerminalOpen(true);
                  }}
                >
                  <span>Problems ({error ? 1 : 0})</span>
                </button>
              </div>
              <button
                type="button"
                className="ws-terminal-collapse"
                onClick={() => setTerminalOpen((v) => !v)}
                aria-label="Toggle terminal"
              >
                <ChevronDown
                  size={14}
                  style={{
                    transform: terminalOpen ? 'rotate(0deg)' : 'rotate(180deg)',
                    transition: 'transform 0.15s ease',
                  }}
                />
              </button>
            </div>

            {terminalOpen && (
              <div className="ws-terminal-body">
                {terminalTab === 'problems' ? (
                  error ? (
                    <div style={{ color: '#F87171' }}>{error}</div>
                  ) : (
                    <div style={{ color: '#94A3B8' }}>No problems detected in {activeFile.name}.</div>
                  )
                ) : (
                  terminalLogs.map((line, i) => (
                    <div
                      key={i}
                      style={{
                        color: line.startsWith('> Error') ? '#F87171' : line.startsWith('$') ? '#E2E8F0' : '#94A3B8',
                      }}
                    >
                      {line}
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </section>

        {/* RIGHT: AI CODE ASSISTANT */}
        <aside className={`ai-panel ${mobilePane === 'ai' ? 'mobile-active' : ''}`}>
          <div className="panel-header">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Sparkles size={14} color="var(--accent-primary)" />
              <span>AI CODE ASSISTANT</span>
            </span>
            <span className="ws-model-pill">
              {selectedModel?.startsWith('gemini') ? 'Gnanesh AI' : selectedModel || 'Local'}
            </span>
          </div>

          <div className="ws-ai-actions-grid">
            {[
              { id: 'explain', label: 'Explain Code', icon: Search },
              { id: 'debug', label: 'Debug Errors', icon: Bug },
              { id: 'refactor', label: 'Refactor & Optimize', icon: Zap },
              {
                id: 'tests',
                action: 'modify',
                prompt: 'Generate concise unit tests for this code.',
                label: 'Generate Unit Tests',
                icon: FlaskConical,
              },
              {
                id: 'jsdoc',
                action: 'modify',
                prompt: 'Add clear JSDoc / inline documentation comments to this code.',
                label: 'Add JSDoc Docs',
                icon: BookOpen,
              },
            ].map((act) => {
              const Icon = act.icon;
              const isAct = selectedAction === (act.action || act.id);
              return (
                <button
                  key={act.id}
                  type="button"
                  className={`btn-secondary ws-ai-action-btn ${isAct ? 'active' : ''}`}
                  disabled={isAnalyzing}
                  onClick={() => handleRunAnalysis(act.action || act.id, act.prompt)}
                >
                  <Icon size={13} />
                  <span>{act.label}</span>
                </button>
              );
            })}
          </div>

          <div className="ai-panel-body">
            {!aiResponse && !isAnalyzing ? (
              <div className="ws-ai-placeholder-card">
                <div className="ws-ai-card-head">
                  <Sparkles size={14} color="#6366F1" />
                  <strong>AI Suggestions for {activeFile.name}:</strong>
                </div>
                <p>
                  Click an action above or enter an instruction below. Gnanesh AI will analyze all{' '}
                  {files.length} workspace file(s) and suggest clean improvements or refactors.
                </p>
              </div>
            ) : (
              <div className="ws-ai-response-card">
                <div className="ws-ai-card-head">
                  <Sparkles size={14} color="#6366F1" />
                  <strong>AI Suggestions for {activeFile.name}:</strong>
                </div>
                {isAnalyzing && !aiResponse && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--text-secondary)' }}>
                    <Loader2 size={15} className="spin" />
                    <span>Analyzing workspace...</span>
                  </div>
                )}
                {aiResponse && <MarkdownRenderer content={aiResponse} />}
                {updatedCode && (
                  <div className="ws-ai-card-actions">
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => setViewMode('diff')}
                    >
                      View Diff
                    </button>
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={handleApplyUpdatedCode}
                    >
                      Apply Refactor
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="ai-panel-footer">
            <label className="ws-instruct-label" htmlFor="ws-ai-prompt">
              Instruct Gnanesh AI
            </label>
            <textarea
              id="ws-ai-prompt"
              className="form-input"
              rows={3}
              placeholder="Optimize this function using array.reduce and add edge case validations..."
              value={aiPrompt}
              onChange={(e) => setAiPrompt(e.target.value)}
              style={{ resize: 'none', fontSize: 12.5 }}
            />
            <button
              type="button"
              className="btn-primary ws-run-ai-btn"
              disabled={isAnalyzing}
              onClick={() => handleRunAnalysis(selectedAction)}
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
        </aside>
      </div>
    </div>
  );
}
