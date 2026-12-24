import React, { useState } from 'react';
import {
  AlertCircle,
  Archive,
  CheckCircle2,
  Download,
  FileDiff,
  FileText,
  Loader2,
} from 'lucide-react';
import { api } from '../services/api.js';

function formatBytes(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function downloadBase64File(base64, filename, mimeType = 'application/octet-stream') {
  try {
    const byteChars = atob(base64);
    const byteNums = new Array(byteChars.length);
    for (let i = 0; i < byteChars.length; i += 1) {
      byteNums[i] = byteChars.charCodeAt(i);
    }
    const blob = new Blob([new Uint8Array(byteNums)], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch {
    // ignore invalid base64 payload
  }
}

function DiffLinesView({ hunks = [] }) {
  if (!hunks.length) {
    return <p style={{ fontSize: 12.5, color: 'var(--text-muted)', margin: 0 }}>No content lines found.</p>;
  }
  return (
    <div
      style={{
        maxHeight: 360,
        overflow: 'auto',
        border: '1px solid var(--border-subtle)',
        borderRadius: 'var(--radius-sm)',
        background: 'var(--bg-root)',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 12,
      }}
    >
      {hunks.map((h, idx) => {
        const bg =
          h.type === 'added'
            ? 'rgba(34, 197, 94, 0.14)'
            : h.type === 'removed'
              ? 'rgba(239, 68, 68, 0.14)'
              : 'transparent';
        const prefix = h.type === 'added' ? '+' : h.type === 'removed' ? '-' : ' ';
        return (
          <div
            key={idx}
            style={{
              display: 'flex',
              gap: 8,
              padding: '2px 8px',
              background: bg,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            <span style={{ width: 32, flexShrink: 0, color: 'var(--text-muted)' }}>{h.lineA || ''}</span>
            <span style={{ width: 32, flexShrink: 0, color: 'var(--text-muted)' }}>{h.lineB || ''}</span>
            <span style={{ width: 12, flexShrink: 0, fontWeight: 700 }}>{prefix}</span>
            <span style={{ flex: 1 }}>{h.text}</span>
          </div>
        );
      })}
    </div>
  );
}

const TOOL_GROUPS = [
  {
    group: 'Document Conversion',
    items: [
      { id: 'pdf-to-docx', label: 'PDF → DOCX', accept: '.pdf,application/pdf', multi: false },
      { id: 'docx-to-pdf', label: 'DOCX → PDF', accept: '.docx', multi: false },
      { id: 'pdf-to-zip', label: 'PDF → ZIP', accept: '.pdf,application/pdf', multi: false },
      { id: 'docx-to-zip', label: 'DOCX → ZIP', accept: '.docx', multi: false },
      { id: 'create-zip', label: 'Multiple Documents → ZIP', accept: '.pdf,.docx,.txt,.md,.csv,.xlsx', multi: true },
    ],
  },
  {
    group: 'PDF Tools',
    items: [
      { id: 'merge-pdfs', label: 'Merge PDFs', accept: '.pdf,application/pdf', multi: true },
      { id: 'split-pdf', label: 'Split PDF', accept: '.pdf,application/pdf', multi: false },
      { id: 'compress-pdf', label: 'Compress PDF', accept: '.pdf,application/pdf', multi: false },
      { id: 'compare-pdfs', label: 'PDF Comparison', accept: '.pdf,application/pdf', multi: true, isCompare: true },
    ],
  },
  {
    group: 'Document & ZIP Tools',
    items: [
      { id: 'compare-docs', label: 'Document Comparison (TXT/DOCX/PDF)', accept: '.txt,.md,.csv,.docx,.pdf', multi: true, isCompare: true },
      { id: 'create-zip', label: 'Create ZIP Archive', accept: '*', multi: true },
      { id: 'extract-zip', label: 'Extract ZIP Safely', accept: '.zip,application/zip', multi: false },
    ],
  },
];

export default function DocumentToolsPanel() {
  const [selectedTool, setSelectedTool] = useState(TOOL_GROUPS[0].items[0]);
  const [files, setFiles] = useState([]);
  const [pageRange, setPageRange] = useState('1-2');
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [output, setOutput] = useState(null);
  const [zipEntries, setZipEntries] = useState([]);
  const [compareResult, setCompareResult] = useState(null);

  const selectTool = (item) => {
    setSelectedTool(item);
    setFiles([]);
    setError('');
    setOutput(null);
    setZipEntries([]);
    setCompareResult(null);
  };

  const handleRun = async (e) => {
    e.preventDefault();
    if (!files.length || busy) return;
    setBusy(true);
    setError('');
    setOutput(null);
    setZipEntries([]);
    setCompareResult(null);

    try {
      if (selectedTool.id === 'compare-pdfs' || selectedTool.id === 'compare-docs') {
        if (files.length !== 2) {
          throw new Error('Please select exactly 2 files to compare.');
        }
        const fd = new FormData();
        fd.append('files', files[0]);
        fd.append('files', files[1]);
        const res =
          selectedTool.id === 'compare-pdfs'
            ? await api.tools.comparePdfs(fd)
            : await api.tools.compareDocuments(fd);
        setCompareResult(res.comparison);
      } else {
        const fd = new FormData();
        fd.append('action', selectedTool.id);
        if (selectedTool.id === 'split-pdf') fd.append('pageRange', pageRange);
        for (const f of files) fd.append('files', f);
        const res = await api.tools.convertFiles(fd);
        if (selectedTool.id === 'extract-zip') {
          setZipEntries(res.entries || []);
        } else {
          setOutput(res);
        }
      }
    } catch (err) {
      setError(err.message || 'Operation failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: 'grid', gap: 14 }}>
      {/* Categorized Tool Buttons */}
      <div className="card" style={{ display: 'grid', gap: 12 }}>
        {TOOL_GROUPS.map((grp) => (
          <div key={grp.group} style={{ display: 'grid', gap: 6 }}>
            <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
              {grp.group}
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {grp.items.map((item) => (
                <button
                  key={`${grp.group}-${item.label}`}
                  type="button"
                  className={selectedTool.label === item.label ? 'btn-primary' : 'btn-secondary'}
                  style={{ padding: '6px 10px', fontSize: 12 }}
                  onClick={() => selectTool(item)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>

      {/* Upload & Run Form */}
      <form
        className="card"
        onSubmit={handleRun}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          const dropped = Array.from(e.dataTransfer.files || []);
          if (dropped.length) setFiles(selectedTool.multi ? dropped : [dropped[0]]);
        }}
        style={{
          display: 'grid',
          gap: 12,
          borderStyle: dragOver ? 'dashed' : 'solid',
          borderColor: dragOver ? 'var(--accent-primary)' : undefined,
        }}
      >
        <div style={{ fontWeight: 700, fontSize: 14 }}>{selectedTool.label}</div>

        {selectedTool.id === 'split-pdf' && (
          <div className="form-field">
            <label className="form-label">Page Range (e.g., 1-3, 5)</label>
            <input
              type="text"
              className="form-input"
              value={pageRange}
              onChange={(e) => setPageRange(e.target.value)}
              required
            />
          </div>
        )}

        <div className="form-field">
          <label className="form-label">
            Drag &amp; drop or select {selectedTool.isCompare ? '2 files' : selectedTool.multi ? 'file(s)' : '1 file'} (max 10 MB each)
          </label>
          <input
            type="file"
            accept={selectedTool.accept}
            multiple={selectedTool.multi}
            className="form-input"
            onChange={(e) => setFiles(Array.from(e.target.files || []))}
          />
        </div>

        {files.length > 0 && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', fontSize: 12 }}>
            {files.map((f, idx) => (
              <span key={idx} className="feature-pill">
                <FileText size={12} style={{ marginRight: 4 }} />
                {f.name} ({formatBytes(f.size)})
              </span>
            ))}
          </div>
        )}

        <div>
          <button type="submit" className="btn-primary" disabled={!files.length || busy}>
            {busy ? (
              <Loader2 size={14} className="spin" />
            ) : selectedTool.isCompare ? (
              <FileDiff size={14} />
            ) : (
              <Archive size={14} />
            )}
            <span>{busy ? 'Processing...' : `Run ${selectedTool.label}`}</span>
          </button>
        </div>

        {error && (
          <div className="alert alert-error">
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        )}

        {output && (
          <div
            style={{
              padding: 12,
              borderRadius: 'var(--radius-sm)',
              border: '1px solid var(--success)',
              background: 'var(--bg-root)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
              <CheckCircle2 size={16} color="var(--success)" />
              <div>
                <strong>{output.filename}</strong> ({formatBytes(output.sizeBytes)})
                {output.meta?.originalBytes && (
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    Original: {formatBytes(output.meta.originalBytes)} → Compressed:{' '}
                    {formatBytes(output.meta.compressedBytes)}
                  </div>
                )}
              </div>
            </div>
            <button
              type="button"
              className="btn-primary"
              onClick={() => downloadBase64File(output.base64, output.filename, output.mimeType)}
            >
              <Download size={14} />
              <span>Download</span>
            </button>
          </div>
        )}

        {zipEntries.length > 0 && (
          <div style={{ display: 'grid', gap: 6 }}>
            <div style={{ fontSize: 13, fontWeight: 700 }}>Extracted Files ({zipEntries.length})</div>
            {zipEntries.map((entry) => (
              <div
                key={entry.path}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 10px',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 'var(--radius-sm)',
                  fontSize: 12.5,
                }}
              >
                <span>
                  <strong>{entry.path}</strong> ({formatBytes(entry.sizeBytes)})
                </span>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '4px 10px', fontSize: 12 }}
                  onClick={() => downloadBase64File(entry.base64, entry.name)}
                >
                  <Download size={12} />
                  <span>Download</span>
                </button>
              </div>
            ))}
          </div>
        )}

        {compareResult && (
          <div style={{ display: 'grid', gap: 10 }}>
            {compareResult.scannedWarning && (
              <div className="alert alert-error">
                <AlertCircle size={15} />
                <span>{compareResult.scannedWarning}</span>
              </div>
            )}
            {compareResult.diff ? (
              <>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  Added: <strong>+{compareResult.diff.addedCount}</strong> • Removed:{' '}
                  <strong>-{compareResult.diff.removedCount}</strong> • Unchanged:{' '}
                  <strong>{compareResult.diff.unchangedCount}</strong>
                </div>
                <DiffLinesView hunks={compareResult.diff.hunks} />
              </>
            ) : (
              <>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  {compareResult.fileA.name} ({compareResult.fileA.pages} pages) vs{' '}
                  {compareResult.fileB.name} ({compareResult.fileB.pages} pages)
                </div>
                {compareResult.pageDiffs.map((pd) => (
                  <div key={pd.page} style={{ display: 'grid', gap: 6 }}>
                    <div style={{ fontSize: 12.5, fontWeight: 700 }}>
                      Page {pd.page} (+{pd.addedCount} / -{pd.removedCount})
                    </div>
                    <DiffLinesView hunks={pd.hunks} />
                  </div>
                ))}
              </>
            )}
          </div>
        )}
      </form>
    </div>
  );
}
