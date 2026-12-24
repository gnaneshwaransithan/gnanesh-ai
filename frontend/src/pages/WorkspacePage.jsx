import React, { useEffect, useMemo, useRef, useState } from 'react';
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
  ExternalLink,
  Eye,
  FileCode2,
  FilePlus,
  FlaskConical,
  Folder,
  GitCompare,
  Globe,
  Loader2,
  Maximize2,
  Minimize2,
  Monitor,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Smartphone,
  Sparkles,
  Tablet,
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
import {
  PREVIEW_VIEWPORTS,
  buildIsolatedTabHtml,
  buildPreviewDocument,
  mergeGeneratedFiles,
  sanitizePreviewFileName,
} from '../utils/workspacePreview.js';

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
  health,
}) {
  const workspaceDbLabel =
    health?.database === 'postgresql'
      ? health?.dbTarget === 'local'
        ? 'Local PostgreSQL Workspace'
        : 'PostgreSQL Workspace'
      : health?.database === 'sqlite'
        ? 'Local SQLite Workspace'
        : 'Workspace';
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
  const [generatedFiles, setGeneratedFiles] = useState([]);
  const [diffTargetFile, setDiffTargetFile] = useState(null);
  const [aiResponse, setAiResponse] = useState('');
  const [responseMeta, setResponseMeta] = useState(null);
  const [aiPrompt, setAiPrompt] = useState('');
  const [selectedAction, setSelectedAction] = useState('analyze');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [newFileName, setNewFileName] = useState('');
  const [showNewFileInput, setShowNewFileInput] = useState(false);

  // Live Preview state
  const [previewViewport, setPreviewViewport] = useState('desktop');
  const [previewEntry, setPreviewEntry] = useState('');
  const [previewRefreshKey, setPreviewRefreshKey] = useState(0);
  const [previewFullscreen, setPreviewFullscreen] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [previewFiles, setPreviewFiles] = useState(files);

  const fileInputRef = useRef(null);
  const abortRef = useRef(null);
  const previewIframeRef = useRef(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const activeFile = files.find((f) => f.id === activeFileId) || files[0] || DEFAULT_STARTER_FILE;

  // Debounced sync of workspace files to Live Preview so edits refresh automatically without thrashing.
  useEffect(() => {
    const timer = setTimeout(() => {
      setPreviewFiles(files);
      setPreviewError('');
    }, 300);
    return () => clearTimeout(timer);
  }, [files]);

  const previewDoc = useMemo(
    () => buildPreviewDocument(previewFiles, previewEntry),
    [previewFiles, previewEntry]
  );

  useEffect(() => {
    const onPreviewMsg = (e) => {
      if (!previewIframeRef.current?.contentWindow || e.source !== previewIframeRef.current.contentWindow) {
        return;
      }
      const msg = e.data;
      if (!msg || typeof msg !== 'object' || msg.source !== 'gnanesh-preview') return;
      if (msg.type === 'error') {
        const safeMsg = String(msg.message || 'Runtime error in preview').slice(0, 500);
        const safeLine = Number.isInteger(Number(msg.line)) && Number(msg.line) > 0 ? Number(msg.line) : null;
        const lineSuffix = safeLine ? ` (line ${safeLine})` : '';
        setPreviewError(`${safeMsg}${lineSuffix}`);
      } else if (msg.type === 'navigate' && typeof msg.target === 'string') {
        const cleanTarget = msg.target.trim().replace(/^(\.\/|\/|src\/)+/i, '').toLowerCase();
        const allowed = (previewDoc.htmlFiles || []).find(
          (name) => String(name || '').trim().replace(/^(\.\/|\/|src\/)+/i, '').toLowerCase() === cleanTarget
        );
        if (allowed) {
          setPreviewEntry(allowed);
          setPreviewError('');
        }
      }
    };
    window.addEventListener('message', onPreviewMsg);
    return () => window.removeEventListener('message', onPreviewMsg);
  }, [previewDoc.htmlFiles]);

  useEffect(() => {
    if (!previewFullscreen) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') setPreviewFullscreen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [previewFullscreen]);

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
      if (!mountedRef.current) return;
      const safeUploaded = [];
      const rejectedNames = [];
      for (const uploaded of data.files || []) {
        const safeName = sanitizePreviewFileName(uploaded?.name);
        if (!safeName) {
          rejectedNames.push(String(uploaded?.name || 'unnamed'));
          continue;
        }
        safeUploaded.push({ ...uploaded, name: safeName });
      }
      if (safeUploaded.length) {
        setFiles((prev) => {
          const existingNames = new Set(prev.map((f) => f.name));
          const merged = [...prev];
          for (const uploaded of safeUploaded) {
            if (!existingNames.has(uploaded.name)) {
              merged.push(uploaded);
            } else {
              const idx = merged.findIndex((f) => f.name === uploaded.name);
              merged[idx] = uploaded;
            }
          }
          return merged;
        });
        setActiveFileId(safeUploaded[0].id);
        setUpdatedCode('');
        setViewMode('editor');
        setStatusMsg(`Loaded ${safeUploaded.length} file(s) safely.`);
      }
      const errMsgs = (data.rejected || []).map((r) => r.error);
      if (rejectedNames.length) {
        errMsgs.push(`Skipped unsafe filename(s): ${rejectedNames.join(', ')}`);
      }
      if (errMsgs.length) {
        setError(errMsgs.join(' '));
      }
    } catch (err) {
      if (mountedRef.current) setError(err.message);
    } finally {
      e.target.value = '';
    }
  };

  const handleCreateNewFile = (e) => {
    e.preventDefault();
    const raw = newFileName.trim();
    if (!raw) return;
    const clean = sanitizePreviewFileName(raw);
    if (!clean) {
      setError('Invalid filename. Use letters, numbers, dots, hyphens, underscores, or relative folders only.');
      return;
    }
    setError('');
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
      const out = Array.isArray(ev.data.logs)
        ? ev.data.logs.slice(0, 200).map((line) => String(line ?? '').slice(0, 1000))
        : [];
      if (ev.data.ok) {
        if (out.length === 0) out.push('> (no console output)');
        out.push('');
        out.push(`> Process finished with exit code 0 (${elapsed}ms)`);
        setTerminalLogs([`$ node src/${activeFile.name}`, ...out]);
      } else {
        setTerminalLogs([
          `$ node src/${activeFile.name}`,
          ...out,
          `> Error: ${String(ev.data.error ?? 'Unknown error').slice(0, 1000)}`,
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

  const handleRunAnalysis = async (actionOverride, promptOverride, extraOpts = {}) => {
    const action = actionOverride || selectedAction;
    if (isAnalyzing) return;
    setSelectedAction(action);
    setError('');
    setStatusMsg('');
    setAiResponse('');
    setResponseMeta(null);
    setUpdatedCode('');
    setGeneratedFiles([]);
    setDiffTargetFile(null);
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
          previewError: extraOpts.previewError ? String(extraOpts.previewError).slice(0, 500) : '',
          model: selectedModel,
          responseLanguage,
        },
        {
          signal: controller.signal,
          onMeta: (meta) => {
            if (!mountedRef.current) return;
            if (meta?.model || meta?.provider) {
              setResponseMeta({
                provider: meta.provider || null,
                model: meta.model || null,
                fallbackUsed: Boolean(meta.fallbackUsed),
                fallbackReason: meta.fallbackReason || null,
              });
            }
          },
          onToken: (token) => {
            if (!mountedRef.current) return;
            setAiResponse((prev) => prev + token);
          },
          onDone: (data) => {
            if (!mountedRef.current) return;
            if (data?.response) setAiResponse(data.response);
            if (data?.model || data?.provider) {
              setResponseMeta({
                provider: data.provider || null,
                model: data.model || null,
                fallbackUsed: Boolean(data.fallbackUsed),
                fallbackReason: data.fallbackReason || null,
              });
            }
            const nextGenerated = Array.isArray(data?.generatedFiles) ? data.generatedFiles : [];
            if (nextGenerated.length > 0) {
              setGeneratedFiles(nextGenerated);
            }
            if (data?.updatedCode) {
              setUpdatedCode(data.updatedCode);
            }
            setIsAnalyzing(false);
          },
          onError: (err) => {
            if (!mountedRef.current) return;
            setError(err.message);
            setIsAnalyzing(false);
          },
        }
      );
    } catch (err) {
      if (mountedRef.current && err.name !== 'AbortError') {
        setError(err.message || 'Workspace analysis failed.');
      }
    } finally {
      if (mountedRef.current) setIsAnalyzing(false);
    }
  };

  const handleApplyUpdatedCode = () => {
    if (!updatedCode) return;
    updateActiveFile({ content: updatedCode });
    setViewMode('editor');
    setStatusMsg(`Applied AI changes to ${activeFile.name}.`);
  };

  const handleApplyAllGeneratedFiles = () => {
    if (generatedFiles.length === 0) return;
    const { files: nextFiles, created, updated } = mergeGeneratedFiles(files, generatedFiles);
    setFiles(nextFiles);
    setPreviewFiles(nextFiles);
    const htmlCandidate = generatedFiles.find((f) => /\.html?$/i.test(f.name));
    if (htmlCandidate) {
      const target = nextFiles.find((f) => f.name.toLowerCase() === htmlCandidate.name.toLowerCase());
      if (target) setActiveFileId(target.id);
      setPreviewEntry(htmlCandidate.name);
      setViewMode('preview');
      setPreviewRefreshKey((k) => k + 1);
    } else {
      setViewMode('editor');
    }
    setPreviewError('');
    setGeneratedFiles([]);
    setDiffTargetFile(null);
    const parts = [];
    if (created.length) parts.push(`Created: ${created.join(', ')}`);
    if (updated.length) parts.push(`Updated: ${updated.join(', ')}`);
    setStatusMsg(parts.join(' • ') || 'Applied generated files.');
  };

  const handleRefreshPreview = () => {
    setPreviewFiles(files);
    setPreviewError('');
    setPreviewRefreshKey((k) => k + 1);
  };

  const handleOpenPreviewInTab = () => {
    if (!previewDoc.ok) return;
    const safeEntry = sanitizePreviewFileName(previewDoc.entryName) || 'index.html';
    const wrapperHtml = buildIsolatedTabHtml(previewDoc.srcDoc, `${safeEntry} — Preview`);
    const blob = new Blob([wrapperHtml], { type: 'text/html;charset=utf-8' });
    const blobUrl = URL.createObjectURL(blob);
    window.open(blobUrl, '_blank', 'noopener,noreferrer');
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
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
            <span className="ws-sqlite-pill">{workspaceDbLabel}</span>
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
          { id: 'preview', label: 'Preview' },
          { id: 'ai', label: 'AI Assistant' },
        ].map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={mobilePane === tab.id}
            className={`workspace-mobile-tab ${mobilePane === tab.id ? 'active' : ''}`}
            onClick={() => {
              setMobilePane(tab.id);
              if (tab.id === 'preview') setViewMode('preview');
            }}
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
            {workspaceDbLabel} &bull; {formatBytes(totalBytes)}
          </div>
        </aside>

        {/* CENTER: FILE TABS + MONACO EDITOR + TERMINAL */}
        <section className={`editor-pane ${mobilePane === 'editor' || mobilePane === 'preview' ? 'mobile-active' : ''}`}>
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
                disabled={!updatedCode && !diffTargetFile}
                onClick={() => setViewMode((v) => (v === 'diff' ? 'editor' : 'diff'))}
                title={updatedCode || diffTargetFile ? 'Compare before/after diff' : 'Run AI refactor to view diff'}
              >
                <GitCompare size={12} />
                <span>Diff</span>
              </button>
              <button
                type="button"
                className={`ws-sub-toggle ${viewMode === 'preview' ? 'active' : ''}`}
                onClick={() => {
                  setPreviewFiles(files);
                  setViewMode((v) => (v === 'preview' ? 'editor' : 'preview'));
                }}
                title="Live sandboxed website preview"
              >
                <Eye size={12} />
                <span>Preview</span>
              </button>
            </div>
          </div>

          {/* Monaco Editor / Diff / Live Sandboxed Website Preview */}
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            {viewMode === 'preview' ? (
              <div className={previewFullscreen ? 'ws-preview-fullscreen' : 'ws-preview-pane'}>
                <div className="ws-preview-toolbar">
                  <div className="ws-preview-devices">
                    {PREVIEW_VIEWPORTS.map((vp) => {
                      const Icon =
                        vp.id === 'desktop' ? Monitor : vp.id === 'tablet' ? Tablet : Smartphone;
                      return (
                        <button
                          key={vp.id}
                          type="button"
                          className={`ws-sub-toggle ${previewViewport === vp.id ? 'active' : ''}`}
                          onClick={() => setPreviewViewport(vp.id)}
                          title={`${vp.label} (${vp.width})`}
                        >
                          <Icon size={12} />
                          <span>{vp.label}</span>
                        </button>
                      );
                    })}
                    {previewDoc.htmlFiles.length > 1 && (
                      <select
                        className="select-compact"
                        value={previewDoc.entryName || ''}
                        onChange={(e) => {
                          setPreviewEntry(e.target.value);
                          setPreviewError('');
                        }}
                        aria-label="Preview HTML page"
                      >
                        {previewDoc.htmlFiles.map((name) => (
                          <option key={name} value={name}>
                            {name}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  <div className="ws-preview-actions">
                    <button
                      type="button"
                      className="ws-sub-toggle"
                      onClick={handleRefreshPreview}
                      title="Refresh live preview"
                    >
                      <RefreshCw size={12} />
                      <span>Refresh</span>
                    </button>
                    <button
                      type="button"
                      className="ws-sub-toggle"
                      disabled={!previewDoc.ok}
                      onClick={handleOpenPreviewInTab}
                      title="Open isolated preview in a separate tab"
                    >
                      <ExternalLink size={12} />
                      <span>New Tab</span>
                    </button>
                    <button
                      type="button"
                      className="ws-sub-toggle"
                      onClick={() => setPreviewFullscreen((v) => !v)}
                      title={previewFullscreen ? 'Exit fullscreen (Esc)' : 'Fullscreen preview'}
                    >
                      {previewFullscreen ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
                      <span>{previewFullscreen ? 'Exit' : 'Fullscreen'}</span>
                    </button>
                  </div>
                </div>

                {previewError && (
                  <div className="ws-preview-error-bar">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <AlertCircle size={13} />
                      <span>{previewError}</span>
                    </span>
                    <button
                      type="button"
                      className="ws-sub-toggle"
                      disabled={isAnalyzing}
                      onClick={() =>
                        handleRunAnalysis(
                          'debug',
                          `Fix the current live preview runtime error: ${previewError}`,
                          { previewError }
                        )
                      }
                    >
                      <Bug size={12} />
                      <span>Fix with AI</span>
                    </button>
                  </div>
                )}

                <div className="ws-preview-stage">
                  {!previewDoc.ok ? (
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 10,
                        padding: 24,
                        textAlign: 'center',
                        color: 'var(--text-secondary)',
                        fontSize: 13,
                        width: '100%',
                      }}
                    >
                      <Globe size={28} color="var(--text-muted)" />
                      <div>{previewDoc.error}</div>
                    </div>
                  ) : (
                    <div
                      className="ws-preview-frame-wrap"
                      style={{
                        width:
                          PREVIEW_VIEWPORTS.find((v) => v.id === previewViewport)?.width || '100%',
                      }}
                    >
                      <iframe
                        ref={previewIframeRef}
                        key={`${previewDoc.entryName}-${previewRefreshKey}`}
                        title="Isolated Live Website Preview"
                        className="ws-preview-iframe"
                        sandbox="allow-scripts"
                        referrerPolicy="no-referrer"
                        srcDoc={previewDoc.srcDoc}
                      />
                    </div>
                  )}
                </div>
              </div>
            ) : viewMode === 'diff' && (diffTargetFile || updatedCode) ? (
              <DiffEditor
                height="100%"
                theme={editorTheme}
                language={diffTargetFile ? diffTargetFile.language : activeFile.language}
                original={
                  diffTargetFile
                    ? files.find((f) => f.name.toLowerCase() === diffTargetFile.name.toLowerCase())
                        ?.content || ''
                    : activeFile.content
                }
                modified={diffTargetFile ? diffTargetFile.content : updatedCode}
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
            <span
              className="ws-model-pill"
              title={
                responseMeta?.fallbackUsed
                  ? `Fallback active: ${responseMeta.fallbackReason || 'Gemini quota reached'}`
                  : responseMeta?.provider
                    ? `Generated by ${responseMeta.provider} (${responseMeta.model})`
                    : 'Primary provider is used first with automatic Qwen fallback on quota limits.'
              }
            >
              {responseMeta?.model
                ? `${responseMeta.model}${responseMeta.fallbackUsed ? ' (fallback)' : ''}`
                : 'Auto (Gemini → Qwen)'}
            </span>
          </div>

          <div className="ws-ai-actions-grid">
            {[
              { id: 'build_website', label: 'Build Website', icon: Globe },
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
                {responseMeta?.model && (
                  <div
                    style={{
                      fontSize: 11.5,
                      color: responseMeta.fallbackUsed ? '#B45309' : 'var(--text-muted)',
                      background: responseMeta.fallbackUsed
                        ? 'rgba(245, 158, 11, 0.12)'
                        : 'transparent',
                      padding: responseMeta.fallbackUsed ? '5px 8px' : 0,
                      borderRadius: 6,
                      marginBottom: 8,
                    }}
                  >
                    {responseMeta.fallbackUsed ? (
                      <>
                        Generated by <strong>{responseMeta.model}</strong> ({responseMeta.provider})
                        — Gemini quota fallback used.
                      </>
                    ) : (
                      <>
                        Generated by <strong>{responseMeta.model}</strong> ({responseMeta.provider})
                      </>
                    )}
                  </div>
                )}
                {isAnalyzing && !aiResponse && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--text-secondary)' }}>
                    <Loader2 size={15} className="spin" />
                    <span>Analyzing workspace...</span>
                  </div>
                )}
                {aiResponse && <MarkdownRenderer content={aiResponse} />}
                {generatedFiles.length > 0 && (
                  <div className="ws-gen-files-box">
                    <div style={{ fontSize: 12, fontWeight: 600 }}>
                      Generated Files ({generatedFiles.length})
                    </div>
                    {generatedFiles.map((gf) => {
                      const exists = files.some(
                        (f) => f.name.toLowerCase() === gf.name.toLowerCase()
                      );
                      return (
                        <div key={gf.name} className="ws-gen-file-row">
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            <strong>{gf.name}</strong>{' '}
                            <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>
                              ({exists ? 'update' : 'new'})
                            </span>
                          </span>
                          <button
                            type="button"
                            className="ws-sub-toggle"
                            onClick={() => {
                              setDiffTargetFile(gf);
                              setViewMode('diff');
                            }}
                          >
                            <GitCompare size={11} />
                            <span>Diff</span>
                          </button>
                        </div>
                      );
                    })}
                    <button
                      type="button"
                      className="btn-primary"
                      style={{ justifyContent: 'center', fontSize: 12, padding: '6px 10px' }}
                      onClick={handleApplyAllGeneratedFiles}
                    >
                      <Check size={13} />
                      <span>Apply All Files ({generatedFiles.length})</span>
                    </button>
                  </div>
                )}
                {updatedCode && generatedFiles.length === 0 && (
                  <div className="ws-ai-card-actions">
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => {
                        setDiffTargetFile(null);
                        setViewMode('diff');
                      }}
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
