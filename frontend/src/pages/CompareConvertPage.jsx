import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Archive,
  CheckCircle2,
  Download,
  FileDiff,
  FileText,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { api } from '../services/api.js';

function formatBytes(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function downloadBase64File(base64, filename, mimeType = 'application/octet-stream') {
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
}

function DiffLinesView({ hunks = [] }) {
  if (!hunks.length) {
    return <p style={{ fontSize: 12.5, color: 'var(--text-muted)', margin: 0 }}>No content lines found.</p>;
  }
  return (
    <div
      style={{
        maxHeight: 380,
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
            <span style={{ width: 32, flexShrink: 0, color: 'var(--text-muted)', userSelect: 'none' }}>
              {h.lineA || ''}
            </span>
            <span style={{ width: 32, flexShrink: 0, color: 'var(--text-muted)', userSelect: 'none' }}>
              {h.lineB || ''}
            </span>
            <span style={{ width: 12, flexShrink: 0, fontWeight: 700 }}>{prefix}</span>
            <span style={{ flex: 1 }}>{h.text}</span>
          </div>
        );
      })}
    </div>
  );
}

const CONVERSION_ACTIONS = [
  { id: 'pdf-to-docx', label: 'PDF → DOCX', accept: '.pdf,application/pdf', multi: false },
  { id: 'docx-to-pdf', label: 'DOCX → PDF', accept: '.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document', multi: false },
  { id: 'images-to-pdf', label: 'Images → PDF (Single or Multiple)', accept: 'image/png,image/jpeg,.png,.jpg,.jpeg', multi: true },
  { id: 'merge-pdfs', label: 'Merge Multiple PDFs', accept: '.pdf,application/pdf', multi: true },
  { id: 'split-pdf', label: 'Split PDF by Page Range', accept: '.pdf,application/pdf', multi: false },
  { id: 'compress-pdf', label: 'Compress PDF', accept: '.pdf,application/pdf', multi: false },
  { id: 'create-zip', label: 'Create ZIP Archive', accept: '*', multi: true },
  { id: 'extract-zip', label: 'Extract ZIP Safely', accept: '.zip,application/zip', multi: false },
];

export default function CompareConvertPage() {
  const [tab, setTab] = useState('images'); // images | pdf | docs | convert

  // Image comparison (local browser only)
  const [imgA, setImgA] = useState(null);
  const [imgB, setImgB] = useState(null);
  const [imgMode, setImgMode] = useState('side-by-side'); // side-by-side | overlay | diff
  const [overlayOpacity, setOverlayOpacity] = useState(50);
  const [zoom, setZoom] = useState(100);
  const [diffStats, setDiffStats] = useState(null);
  const diffCanvasRef = useRef(null);

  // PDF & Document comparison
  const [compareFiles, setCompareFiles] = useState([null, null]);
  const [compareLoading, setCompareLoading] = useState(false);
  const [compareError, setCompareError] = useState('');
  const [compareResult, setCompareResult] = useState(null);

  // Conversion
  const [convAction, setConvAction] = useState('pdf-to-docx');
  const [convFiles, setConvFiles] = useState([]);
  const [pageRange, setPageRange] = useState('1-2');
  const [convLoading, setConvLoading] = useState(false);
  const [convError, setConvError] = useState('');
  const [convOutput, setConvOutput] = useState(null);
  const [zipEntries, setZipEntries] = useState([]);

  const loadLocalImage = (file, setter) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      setter({ file, url, width: img.naturalWidth, height: img.naturalHeight });
    };
    img.src = url;
  };

  useEffect(() => {
    if (imgMode !== 'diff' || !imgA || !imgB || !diffCanvasRef.current) return;
    const c = diffCanvasRef.current;
    const w = Math.max(imgA.width, imgB.width);
    const h = Math.max(imgA.height, imgB.height);
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');

    const offA = document.createElement('canvas');
    offA.width = w;
    offA.height = h;
    const ctxA = offA.getContext('2d');
    const elA = new Image();
    const elB = new Image();

    let loaded = 0;
    const runDiff = () => {
      loaded += 1;
      if (loaded < 2) return;
      ctxA.drawImage(elA, 0, 0);
      const offB = document.createElement('canvas');
      offB.width = w;
      offB.height = h;
      const ctxB = offB.getContext('2d');
      ctxB.drawImage(elB, 0, 0);

      const dA = ctxA.getImageData(0, 0, w, h).data;
      const dB = ctxB.getImageData(0, 0, w, h).data;
      const out = ctx.createImageData(w, h);
      let diffPixels = 0;

      for (let i = 0; i < dA.length; i += 4) {
        const dr = Math.abs(dA[i] - dB[i]);
        const dg = Math.abs(dA[i + 1] - dB[i + 1]);
        const db = Math.abs(dA[i + 2] - dB[i + 2]);
        const delta = (dr + dg + db) / 3;
        if (delta > 15) {
          diffPixels += 1;
          out.data[i] = 239;
          out.data[i + 1] = 68;
          out.data[i + 2] = 68;
          out.data[i + 3] = 220;
        } else {
          out.data[i] = dA[i];
          out.data[i + 1] = dA[i + 1];
          out.data[i + 2] = dA[i + 2];
          out.data[i + 3] = 90;
        }
      }
      ctx.putImageData(out, 0, 0);
      setDiffStats({
        totalPixels: w * h,
        diffPixels,
        percentDiff: ((diffPixels / (w * h)) * 100).toFixed(2),
      });
    };
    elA.onload = runDiff;
    elB.onload = runDiff;
    elA.src = imgA.url;
    elB.src = imgB.url;
  }, [imgMode, imgA, imgB]);

  const handleRunCompare = async (kind) => {
    if (!compareFiles[0] || !compareFiles[1] || compareLoading) return;
    setCompareLoading(true);
    setCompareError('');
    setCompareResult(null);
    try {
      const fd = new FormData();
      fd.append('files', compareFiles[0]);
      fd.append('files', compareFiles[1]);
      const data =
        kind === 'pdf' ? await api.tools.comparePdfs(fd) : await api.tools.compareDocuments(fd);
      setCompareResult(data.comparison);
    } catch (err) {
      setCompareError(err.message || 'Comparison failed.');
    } finally {
      setCompareLoading(false);
    }
  };

  const handleConvert = async (e) => {
    e.preventDefault();
    if (!convFiles.length || convLoading) return;
    setConvLoading(true);
    setConvError('');
    setConvOutput(null);
    setZipEntries([]);
    try {
      const fd = new FormData();
      fd.append('action', convAction);
      if (convAction === 'split-pdf') fd.append('pageRange', pageRange);
      for (const f of convFiles) fd.append('files', f);

      const res = await api.tools.convertFiles(fd);
      if (convAction === 'extract-zip') {
        setZipEntries(res.entries || []);
      } else {
        setConvOutput(res);
      }
    } catch (err) {
      setConvError(err.message || 'Conversion failed.');
    } finally {
      setConvLoading(false);
    }
  };

  const activeConvSpec = CONVERSION_ACTIONS.find((a) => a.id === convAction) || CONVERSION_ACTIONS[0];

  return (
    <div className="page-scroll">
      <div className="page-container" style={{ maxWidth: 1020 }}>
        <div>
          <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>
            Compare &amp; Convert Studio
          </h2>
          <p style={{ color: 'var(--text-secondary)', fontSize: 13.5 }}>
            Compare images locally in-browser, diff PDFs &amp; documents, and run real file conversions.
          </p>
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {[
            { id: 'images', label: 'Image Comparison', icon: ImageIcon },
            { id: 'pdf', label: 'PDF Comparison', icon: FileDiff },
            { id: 'docs', label: 'Document Comparison', icon: FileText },
            { id: 'convert', label: 'File Conversion & ZIP', icon: Archive },
          ].map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                className={tab === t.id ? 'btn-primary' : 'btn-secondary'}
                onClick={() => {
                  setTab(t.id);
                  setCompareError('');
                  setCompareResult(null);
                }}
              >
                <Icon size={14} />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>

        {/* 1. IMAGE COMPARISON */}
        {tab === 'images' && (
          <div className="card" style={{ display: 'grid', gap: 14 }}>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Images are processed 100% locally in your browser and are never uploaded externally.
            </div>
            <div className="responsive-two-col">
              <div className="form-field">
                <label className="form-label">Image A</label>
                <input
                  type="file"
                  accept="image/*"
                  className="form-input"
                  onChange={(e) => loadLocalImage(e.target.files?.[0], setImgA)}
                />
                {imgA && (
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    {imgA.width} × {imgA.height} px • {formatBytes(imgA.file.size)}
                  </div>
                )}
              </div>
              <div className="form-field">
                <label className="form-label">Image B</label>
                <input
                  type="file"
                  accept="image/*"
                  className="form-input"
                  onChange={(e) => loadLocalImage(e.target.files?.[0], setImgB)}
                />
                {imgB && (
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    {imgB.width} × {imgB.height} px • {formatBytes(imgB.file.size)}
                  </div>
                )}
              </div>
            </div>

            {(imgA || imgB) && (
              <>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  {['side-by-side', 'overlay', 'diff'].map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={imgMode === m ? 'btn-primary' : 'btn-secondary'}
                      style={{ padding: '5px 10px', fontSize: 12 }}
                      onClick={() => setImgMode(m)}
                    >
                      {m === 'side-by-side' ? 'Side by Side' : m === 'overlay' ? 'Overlay Slider' : 'Pixel Difference'}
                    </button>
                  ))}
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ padding: '5px 8px', fontSize: 12 }}
                    onClick={() => setZoom((z) => Math.max(25, z - 25))}
                  >
                    <ZoomOut size={13} />
                  </button>
                  <span style={{ fontSize: 12 }}>{zoom}%</span>
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ padding: '5px 8px', fontSize: 12 }}
                    onClick={() => setZoom((z) => Math.min(200, z + 25))}
                  >
                    <ZoomIn size={13} />
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ padding: '5px 8px', fontSize: 12 }}
                    onClick={() => setZoom(100)}
                  >
                    <RefreshCw size={12} />
                    <span>Fit</span>
                  </button>
                </div>

                {imgMode === 'side-by-side' && (
                  <div className="responsive-two-col">
                    <div style={{ overflow: 'auto', border: '1px solid var(--border-subtle)', borderRadius: 8, padding: 8 }}>
                      {imgA ? (
                        <img src={imgA.url} alt="A" style={{ width: `${zoom}%`, maxWidth: 'none', display: 'block' }} />
                      ) : (
                        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Upload Image A</span>
                      )}
                    </div>
                    <div style={{ overflow: 'auto', border: '1px solid var(--border-subtle)', borderRadius: 8, padding: 8 }}>
                      {imgB ? (
                        <img src={imgB.url} alt="B" style={{ width: `${zoom}%`, maxWidth: 'none', display: 'block' }} />
                      ) : (
                        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Upload Image B</span>
                      )}
                    </div>
                  </div>
                )}

                {imgMode === 'overlay' && imgA && imgB && (
                  <div style={{ display: 'grid', gap: 8 }}>
                    <label style={{ fontSize: 12 }}>
                      Overlay Opacity (Image B): {overlayOpacity}%
                      <input
                        type="range"
                        min={0}
                        max={100}
                        value={overlayOpacity}
                        onChange={(e) => setOverlayOpacity(Number(e.target.value))}
                        style={{ width: '100%' }}
                      />
                    </label>
                    <div style={{ position: 'relative', overflow: 'auto', border: '1px solid var(--border-subtle)', borderRadius: 8 }}>
                      <img src={imgA.url} alt="A" style={{ width: `${zoom}%`, display: 'block' }} />
                      <img
                        src={imgB.url}
                        alt="B"
                        style={{
                          width: `${zoom}%`,
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          opacity: overlayOpacity / 100,
                        }}
                      />
                    </div>
                  </div>
                )}

                {imgMode === 'diff' && imgA && imgB && (
                  <div style={{ display: 'grid', gap: 8 }}>
                    {diffStats && (
                      <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                        Changed pixels: <strong>{diffStats.diffPixels.toLocaleString()}</strong> /{' '}
                        {diffStats.totalPixels.toLocaleString()} (<strong>{diffStats.percentDiff}%</strong> difference highlighted in red)
                      </div>
                    )}
                    <div style={{ overflow: 'auto', border: '1px solid var(--border-subtle)', borderRadius: 8, padding: 8 }}>
                      <canvas ref={diffCanvasRef} style={{ width: `${zoom}%`, height: 'auto', display: 'block' }} />
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* 2 & 3. PDF / DOCUMENT COMPARISON */}
        {(tab === 'pdf' || tab === 'docs') && (
          <div className="card" style={{ display: 'grid', gap: 12 }}>
            <div className="responsive-two-col">
              <div className="form-field">
                <label className="form-label">Original File (A)</label>
                <input
                  type="file"
                  accept={tab === 'pdf' ? '.pdf,application/pdf' : '.txt,.md,.csv,.docx,.pdf'}
                  className="form-input"
                  onChange={(e) => setCompareFiles((prev) => [e.target.files?.[0] || null, prev[1]])}
                />
              </div>
              <div className="form-field">
                <label className="form-label">Modified File (B)</label>
                <input
                  type="file"
                  accept={tab === 'pdf' ? '.pdf,application/pdf' : '.txt,.md,.csv,.docx,.pdf'}
                  className="form-input"
                  onChange={(e) => setCompareFiles((prev) => [prev[0], e.target.files?.[0] || null])}
                />
              </div>
            </div>
            <div>
              <button
                type="button"
                className="btn-primary"
                disabled={!compareFiles[0] || !compareFiles[1] || compareLoading}
                onClick={() => handleRunCompare(tab)}
              >
                {compareLoading ? <Loader2 size={14} className="spin" /> : <FileDiff size={14} />}
                <span>{compareLoading ? 'Comparing...' : `Compare ${tab === 'pdf' ? 'PDFs' : 'Documents'}`}</span>
              </button>
            </div>

            {compareError && (
              <div className="alert alert-error">
                <AlertCircle size={15} />
                <span>{compareError}</span>
              </div>
            )}

            {compareResult && (
              <div style={{ display: 'grid', gap: 12 }}>
                {compareResult.scannedWarning && (
                  <div className="alert alert-error">
                    <AlertCircle size={15} />
                    <span>{compareResult.scannedWarning}</span>
                  </div>
                )}

                {compareResult.diff ? (
                  <>
                    <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      Added lines: <strong>+{compareResult.diff.addedCount}</strong> • Removed:{' '}
                      <strong>-{compareResult.diff.removedCount}</strong> • Unchanged:{' '}
                      <strong>{compareResult.diff.unchangedCount}</strong>
                    </div>
                    <DiffLinesView hunks={compareResult.diff.hunks} />
                  </>
                ) : (
                  <>
                    <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      {compareResult.fileA.name} ({compareResult.fileA.pages} pages) vs{' '}
                      {compareResult.fileB.name} ({compareResult.fileB.pages} pages) — Total{' '}
                      <strong>+{compareResult.summary.addedCount}</strong> /{' '}
                      <strong>-{compareResult.summary.removedCount}</strong>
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
          </div>
        )}

        {/* 4. FILE CONVERSION & ZIP */}
        {tab === 'convert' && (
          <form className="card" onSubmit={handleConvert} style={{ display: 'grid', gap: 12 }}>
            <div className="form-field">
              <label className="form-label">Conversion / Archive Tool</label>
              <select
                className="form-input"
                value={convAction}
                onChange={(e) => {
                  setConvAction(e.target.value);
                  setConvFiles([]);
                  setConvOutput(null);
                  setZipEntries([]);
                  setConvError('');
                }}
              >
                {CONVERSION_ACTIONS.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </select>
            </div>

            {convAction === 'split-pdf' && (
              <div className="form-field">
                <label className="form-label">Page Range (e.g., 1-3, 5)</label>
                <input
                  type="text"
                  className="form-input"
                  value={pageRange}
                  onChange={(e) => setPageRange(e.target.value)}
                  placeholder="1-3, 5"
                  required
                />
              </div>
            )}

            <div className="form-field">
              <label className="form-label">
                Upload File{activeConvSpec.multi ? 's' : ''} (max 10 MB each)
              </label>
              <input
                type="file"
                accept={activeConvSpec.accept}
                multiple={activeConvSpec.multi}
                className="form-input"
                onChange={(e) => setConvFiles(Array.from(e.target.files || []))}
              />
            </div>

            <div>
              <button
                type="submit"
                className="btn-primary"
                disabled={!convFiles.length || convLoading}
              >
                {convLoading ? <Loader2 size={14} className="spin" /> : <Archive size={14} />}
                <span>{convLoading ? 'Processing...' : activeConvSpec.label}</span>
              </button>
            </div>

            {convError && (
              <div className="alert alert-error">
                <AlertCircle size={15} />
                <span>{convError}</span>
              </div>
            )}

            {convOutput && (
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
                    <strong>{convOutput.filename}</strong> ({formatBytes(convOutput.sizeBytes)})
                    {convOutput.meta?.originalBytes && (
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        Original: {formatBytes(convOutput.meta.originalBytes)} → Compressed:{' '}
                        {formatBytes(convOutput.meta.compressedBytes)}
                      </div>
                    )}
                    {convOutput.meta?.extractedPages && (
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        Extracted {convOutput.meta.extractedPages} of {convOutput.meta.totalPages} pages
                      </div>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() =>
                    downloadBase64File(convOutput.base64, convOutput.filename, convOutput.mimeType)
                  }
                >
                  <Download size={14} />
                  <span>Download</span>
                </button>
              </div>
            )}

            {zipEntries.length > 0 && (
              <div style={{ display: 'grid', gap: 6 }}>
                <div style={{ fontSize: 13, fontWeight: 700 }}>
                  Extracted Files ({zipEntries.length})
                </div>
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
          </form>
        )}
      </div>
    </div>
  );
}
