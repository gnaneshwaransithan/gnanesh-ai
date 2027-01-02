import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckSquare,
  Download,
  FileCode2,
  Globe,
  HelpCircle,
  LayoutGrid,
  Loader2,
  Monitor,
  Palette,
  RefreshCw,
  Search,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Square,
  Tablet,
  X,
} from 'lucide-react';
import { api } from '../services/api.js';
import {
  INSPECTOR_VIEWPORTS,
  buildDesignReportJson,
  buildDesignReportMarkdown,
  buildDesignSystemCss,
  buildIsolatedFixPreviewHtml,
  filterDesignIssues,
} from '../utils/designInspectorUtils.js';

const SEV_META = {
  critical: { label: 'Critical', color: '#DC2626', bg: 'rgba(220, 38, 38, 0.12)' },
  high: { label: 'High', color: '#EA580C', bg: 'rgba(234, 88, 12, 0.12)' },
  medium: { label: 'Medium', color: '#D97706', bg: 'rgba(217, 119, 6, 0.12)' },
  low: { label: 'Low', color: '#2563EB', bg: 'rgba(37, 99, 235, 0.12)' },
};

function scoreColor(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) return '#64748B';
  if (score >= 85) return '#16A34A';
  if (score >= 65) return '#D97706';
  return '#DC2626';
}

export default function DesignInspectorPage({ user }) {
  const isViewer = user?.role === 'viewer';
  const [urlInput, setUrlInput] = useState('');
  const [maxPages, setMaxPages] = useState(10);

  const [discovering, setDiscovering] = useState(false);
  const [discovery, setDiscovery] = useState(null);
  const [selectedUrls, setSelectedUrls] = useState(() => new Set());

  const [auditing, setAuditing] = useState(false);
  const [activeJobId, setActiveJobId] = useState(null);
  const [progressMsg, setProgressMsg] = useState('');
  const [report, setReport] = useState(null);
  const [error, setError] = useState('');

  // Report filters & inspection state
  const [categoryTab, setCategoryTab] = useState('all'); // 'all' | 'responsive' | 'consistency' | 'functionality'
  const [designAspectFilter, setDesignAspectFilter] = useState('all');
  const [severityFilter, setSeverityFilter] = useState('all');
  const [verificationFilter, setVerificationFilter] = useState('all');
  const [viewportFilter, setViewportFilter] = useState('all');
  const [pageFilter, setPageFilter] = useState('all');
  const [selectedIssue, setSelectedIssue] = useState(null);
  const [showOccurrences, setShowOccurrences] = useState(false);
  const [previewViewport, setPreviewViewport] = useState('desktop');
  const [previewPageUrl, setPreviewPageUrl] = useState('');
  const [pdfBusy, setPdfBusy] = useState(false);
  const [selectedPageUrl, setSelectedPageUrl] = useState('');
  const [fixDecisions, setFixDecisions] = useState({}); // { [issueId]: 'approved' | 'rejected' }
  const [dsCopied, setDsCopied] = useState(false);

  // AI fix state keyed by issue id
  const [aiFixes, setAiFixes] = useState({});
  const [aiFixLoadingId, setAiFixLoadingId] = useState('');

  const mountedRef = useRef(true);
  const runTokenRef = useRef(0);
  const discoverAbortRef = useRef(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runTokenRef.current += 1;
      discoverAbortRef.current?.abort();
    };
  }, []);

  const handleDiscover = async (e) => {
    e?.preventDefault?.();
    if (isViewer || discovering || auditing) return;
    const trimmed = urlInput.trim();
    if (!trimmed) {
      setError('Please enter a public website URL (e.g. https://example.com).');
      return;
    }

    discoverAbortRef.current?.abort();
    const ac = new AbortController();
    discoverAbortRef.current = ac;

    setDiscovering(true);
    setError('');
    setDiscovery(null);
    setReport(null);
    setSelectedIssue(null);

    try {
      const res = await api.designInspector.discover({ url: trimmed, maxPages }, ac.signal);
      if (!mountedRef.current || ac.signal.aborted) return;
      const d = res?.discovery;
      setDiscovery(d || null);
      const initialSelected = new Set(
        (d?.pages || []).filter((p) => p.selectedByDefault).map((p) => p.url)
      );
      if (initialSelected.size === 0 && d?.pages?.[0]?.url) {
        initialSelected.add(d.pages[0].url);
      }
      setSelectedUrls(initialSelected);
    } catch (err) {
      if (!mountedRef.current || err?.name === 'AbortError') return;
      setError(err?.message || 'Unable to discover public pages.');
    } finally {
      if (discoverAbortRef.current === ac) discoverAbortRef.current = null;
      if (mountedRef.current) setDiscovering(false);
    }
  };

  const handleCancelAudit = async () => {
    runTokenRef.current += 1;
    const jid = activeJobId;
    setAuditing(false);
    setActiveJobId(null);
    setProgressMsg('Design inspection cancelled.');
    if (jid) {
      await api.designInspector.cancelJob(jid).catch(() => {});
    }
  };

  const handleStartAudit = async () => {
    if (isViewer || auditing) return;
    const trimmed = (discovery?.startUrl || urlInput).trim();
    if (!trimmed) {
      setError('Enter a website URL first.');
      return;
    }

    const token = ++runTokenRef.current;
    setAuditing(true);
    setError('');
    setReport(null);
    setSelectedIssue(null);
    setAiFixes({});
    setProgressMsg('Starting multi-viewport design inspection…');

    try {
      const urlsToInspect = selectedUrls.size > 0 ? [...selectedUrls] : [trimmed];
      const startRes = await api.designInspector.startJob({
        url: trimmed,
        selectedUrls: urlsToInspect,
        discoveredUrls: (discovery?.pages || []).map((p) => p.url),
      });
      if (!mountedRef.current || runTokenRef.current !== token) return;
      const jobId = startRes?.jobId;
      setActiveJobId(jobId);
      if (startRes?.progress?.message) setProgressMsg(startRes.progress.message);

      const startedAt = Date.now();
      const MAX_POLL_MS = 3 * 60 * 1000;
      while (mountedRef.current && runTokenRef.current === token) {
        if (Date.now() - startedAt > MAX_POLL_MS) {
          throw new Error('Design inspection timed out after 3 minutes.');
        }
        await new Promise((r) => setTimeout(r, 1400));
        if (!mountedRef.current || runTokenRef.current !== token) return;
        const st = await api.designInspector.getJobStatus(jobId);
        if (!mountedRef.current || runTokenRef.current !== token) return;
        if (st?.progress?.message) setProgressMsg(st.progress.message);

        if (st?.status === 'completed' && st?.result) {
          setReport(st.result);
          setCategoryTab('all');
          setSeverityFilter('all');
          setVerificationFilter('all');
          setViewportFilter('all');
          setPageFilter('all');
          setShowOccurrences(false);
          setSelectedIssue(st.result.issues?.[0] || null);
          setPreviewPageUrl(st.result.pages?.[0]?.url || '');
          setPreviewViewport('desktop');
          break;
        }
        if (st?.status === 'failed' || st?.status === 'cancelled') {
          throw new Error(st.error || 'Design inspection stopped before completion.');
        }
      }
    } catch (err) {
      if (mountedRef.current && runTokenRef.current === token) {
        setError(err?.message || 'Design inspection failed.');
      }
    } finally {
      if (mountedRef.current && runTokenRef.current === token) {
        setAuditing(false);
        setActiveJobId(null);
      }
    }
  };

  const handleGetAiFix = async (issue) => {
    if (!issue || isViewer || aiFixLoadingId) return;
    setAiFixLoadingId(issue.id);
    try {
      const res = await api.designInspector.getAiFix(issue);
      if (mountedRef.current && res?.fix) {
        setAiFixes((prev) => ({ ...prev, [issue.id]: res.fix }));
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err?.message || 'Unable to generate AI fix suggestion.');
      }
    } finally {
      if (mountedRef.current) setAiFixLoadingId('');
    }
  };

  const handleDownloadPdf = async () => {
    if (!report || pdfBusy) return;
    setPdfBusy(true);
    setError('');
    try {
      const { blob, filename } = await api.designInspector.downloadReportPdf(report, aiFixes);
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    } catch (err) {
      if (mountedRef.current) {
        setError(err?.message || 'Unable to generate PDF report.');
      }
    } finally {
      if (mountedRef.current) setPdfBusy(false);
    }
  };

  const handleExport = (format) => {
    if (!report) return;
    const isJson = format === 'json';
    const content = isJson ? buildDesignReportJson(report) : buildDesignReportMarkdown(report);
    const blob = new Blob([content], {
      type: isJson ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `design-inspector-${Date.now()}.${isJson ? 'json' : 'md'}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const filteredIssues = useMemo(
    () =>
      filterDesignIssues(report?.issues || [], {
        category: categoryTab,
        designAspect: designAspectFilter,
        severity: severityFilter,
        verificationStatus: verificationFilter,
        viewport: viewportFilter,
        pageUrl: pageFilter,
      }),
    [report, categoryTab, designAspectFilter, severityFilter, verificationFilter, viewportFilter, pageFilter]
  );

  const activeScreenshot = useMemo(() => {
    const shots = report?.screenshots || [];
    return (
      shots.find(
        (s) =>
          s.viewportId === previewViewport &&
          (!previewPageUrl || s.pageUrl === previewPageUrl)
      ) ||
      shots.find((s) => s.viewportId === previewViewport) ||
      shots[0] ||
      null
    );
  }, [report, previewViewport, previewPageUrl]);

  // =========================================================================
  // REPORT VIEW
  // =========================================================================
  if (report) {
    const s = report.scores || {};
    const c = report.counts || {};
    const activeFix = selectedIssue ? aiFixes[selectedIssue.id] : null;

    return (
      <div className="page-scroll">
        <div className="audit-shell">
          <header className="audit-report-topbar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-secondary"
                style={{ padding: '6px 12px', fontSize: 12.5 }}
                onClick={() => setReport(null)}
              >
                <ArrowLeft size={14} />
                <span>Back to Inspector</span>
              </button>
              <div>
                <h2 style={{ fontSize: 18, fontWeight: 700, margin: 0 }}>
                  Website Design Inspector: {report.origin}
                </h2>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 3 }}>
                  {report.pages?.length || 0} page(s) inspected • Mode:{' '}
                  <strong>
                    {report.inspectionMode === 'browser_simulated_viewports'
                      ? 'Simulated Browser Viewports'
                      : 'Static HTML Fallback (Browser Unavailable)'}
                  </strong>
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-primary"
                disabled={!report || pdfBusy}
                onClick={handleDownloadPdf}
              >
                {pdfBusy ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
                <span>{pdfBusy ? 'Building PDF…' : 'Download PDF'}</span>
              </button>
              <button type="button" className="btn-secondary" onClick={() => handleExport('md')}>
                <Download size={14} />
                <span>Export Markdown</span>
              </button>
              <button type="button" className="btn-secondary" onClick={() => handleExport('json')}>
                <FileCode2 size={14} />
                <span>Export JSON</span>
              </button>
            </div>
          </header>

          {/* Simulation / Availability Notice */}
          <div className="card" style={{ padding: '10px 14px', fontSize: 12.5, color: 'var(--text-secondary)', display: 'grid', gap: 4 }}>
            <div><strong>Inspection Scope:</strong> {report.simulatedNote}</div>
            <div>
              <strong>Summary:</strong> {c.uniqueIssues ?? c.total ?? 0} unique grouped issue(s) across{' '}
              {c.totalOccurrences ?? c.total ?? 0} total occurrence(s) • Confirmed: <strong>{c.confirmed ?? 0}</strong> • Likely: <strong>{c.likely ?? 0}</strong> • Unverified: <strong>{c.unverified ?? 0}</strong>
            </div>
            {s.methodology?.formula && (
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                <strong>Scoring Formula:</strong> {s.methodology.formula}
              </div>
            )}
          </div>

          {report.failedPages?.length > 0 && (
            <div className="alert alert-error">
              <AlertCircle size={15} />
              <span>
                Partial result: {report.failedPages.length} page(s) failed to inspect (
                {report.failedPages.map((f) => `${f.url}: ${f.reason}`).join('; ')}).
              </span>
            </div>
          )}

          {/* Separated Non-Overlapping Score Cards */}
          <div className="audit-score-grid">
            {[
              { title: 'Overall Score', value: s.overall, desc: `${s.grade || 'N/A'} • ${c.confirmed ?? 0} confirmed`, icon: LayoutGrid },
              { title: 'Design Quality', value: s.summary?.designQuality ?? s.consistency, desc: `${c.consistency || 0} design issue(s)`, icon: Palette },
              { title: 'Accessibility', value: s.summary?.accessibility ?? s.categories?.accessibility?.score, desc: `${s.categories?.accessibility?.issueCount || 0} a11y issue(s)`, icon: ShieldCheck },
              { title: 'Responsive Quality', value: s.summary?.responsiveQuality ?? s.responsive, desc: `${c.responsive || 0} responsive issue(s)`, icon: Smartphone },
              { title: 'Cross-Page Consistency', value: s.summary?.crossPageConsistency ?? report.crossPageComparison?.crossPageScore, desc: `vs Home reference`, icon: Globe },
              { title: 'Technical Health', value: s.summary?.technicalHealth ?? s.technicalHealth ?? s.functionality, desc: `${c.technical ?? c.functionality ?? 0} technical issue(s)`, icon: AlertCircle },
            ].map((card) => {
              const Icon = card.icon;
              return (
                <div key={card.title} className="card audit-metric-card">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5, fontWeight: 600 }}>
                    <Icon size={14} color={scoreColor(card.value)} />
                    <span>{card.title}</span>
                  </div>
                  <div style={{ fontSize: 26, fontWeight: 700, marginTop: 6 }}>
                    <span style={{ color: scoreColor(card.value) }}>
                      {typeof card.value === 'number' ? card.value : 'Unavailable'}
                    </span>
                    {typeof card.value === 'number' && (
                      <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>/100</span>
                    )}
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                    {card.desc}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Coverage Summary & 8-Category Breakdown */}
          {report.coverage && (
            <div
              className="card"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 10,
                padding: '10px 14px',
                fontSize: 12.5,
              }}
            >
              <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                <span><strong>Discovered:</strong> {report.coverage.totalDiscovered}</span>
                <span><strong>Analysed:</strong> {report.coverage.analysedCount}</span>
                <span><strong>Failed:</strong> {report.coverage.failedCount}</span>
                <span><strong>Not Yet Analysed:</strong> {report.coverage.notYetAnalysedCount}</span>
                <span><strong>Grade:</strong> <strong style={{ color: scoreColor(s.overall) }}>{s.grade || 'N/A'}</strong></span>
              </div>
              {!report.coverage.completeCoverage && (
                <span style={{ fontSize: 11.5, color: '#D97706', fontWeight: 600 }}>
                  Partial Coverage — only {report.coverage.analysedCount} of {report.coverage.totalDiscovered} discovered pages inspected
                </span>
              )}
            </div>
          )}

          {s.categories && Object.keys(s.categories).length > 0 && (
            <section className="card" style={{ display: 'grid', gap: 10 }}>
              <strong style={{ fontSize: 14 }}>8-Category Design Quality Score Breakdown (100-Point Scale)</strong>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))',
                  gap: 8,
                }}
              >
                {Object.values(s.categories).map((cat) => (
                  <div
                    key={cat.key}
                    style={{
                      border: '1px solid var(--border-color)',
                      borderRadius: 8,
                      padding: '8px 10px',
                      background: 'var(--bg-secondary)',
                    }}
                  >
                    <div style={{ fontSize: 11.5, fontWeight: 600 }}>{cat.label}</div>
                    <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginTop: 4 }}>
                      <span style={{ fontSize: 18, fontWeight: 700, color: scoreColor(cat.score) }}>
                        {typeof cat.score === 'number' ? `${cat.score}/100` : 'Unavailable'}
                      </span>
                      <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                        Weight {cat.weight}%
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Page-Wise Score Dashboard */}
          {Array.isArray(report.pageScores) && report.pageScores.length > 0 && (
            <section className="card" style={{ display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <strong style={{ fontSize: 14 }}>
                  Page-Wise Score Dashboard ({report.pageScores.length} Analysed Page{report.pageScores.length > 1 ? 's' : ''})
                </strong>
                {report.crossPageComparison?.crossPageScore !== null && report.crossPageComparison?.crossPageScore !== undefined && (
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    Cross-Page Consistency vs Home:{' '}
                    <strong style={{ color: scoreColor(report.crossPageComparison.crossPageScore) }}>
                      {report.crossPageComparison.crossPageScore}/100
                    </strong>
                  </span>
                )}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 8 }}>
                {report.pageScores.map((ps) => {
                  const active = (selectedPageUrl || report.pageScores[0]?.url) === ps.url;
                  return (
                    <button
                      key={ps.url}
                      type="button"
                      onClick={() => {
                        setSelectedPageUrl(ps.url);
                        setPreviewPageUrl(ps.url);
                      }}
                      style={{
                        textAlign: 'left',
                        padding: '10px 12px',
                        borderRadius: 8,
                        border: active ? '1.5px solid var(--accent-primary)' : '1px solid var(--border-color)',
                        background: active ? 'rgba(99, 102, 241, 0.08)' : 'var(--bg-secondary)',
                        cursor: 'pointer',
                        display: 'grid',
                        gap: 4,
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontWeight: 600, fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {ps.pageName}
                        </span>
                        <span style={{ fontWeight: 700, fontSize: 13.5, color: scoreColor(ps.score) }}>
                          {ps.score}/100
                        </span>
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                        {ps.grade} • {ps.issueCount} issue(s) • {ps.sectionsCount} section(s)
                        {ps.isHomeReference ? ' • Primary Ref' : ''}
                      </div>
                    </button>
                  );
                })}
              </div>

              {(() => {
                const activeUrl = selectedPageUrl || report.pageScores[0]?.url;
                const activeProfile = (report.pageProfiles || []).find((p) => p.url === activeUrl);
                const activeComp = (report.crossPageComparison?.comparisons || []).find((cm) => cm.url === activeUrl);
                if (!activeProfile) return null;
                return (
                  <div
                    style={{
                      borderTop: '1px solid var(--border-color)',
                      paddingTop: 10,
                      display: 'grid',
                      gap: 8,
                      fontSize: 12,
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                      <strong>Page Design Details: {activeProfile.pageName}</strong>
                      <a href={activeProfile.url} target="_blank" rel="noopener noreferrer" style={{ fontSize: 11.5, color: 'var(--accent-primary)' }}>
                        Open Page ↗
                      </a>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8 }}>
                      <div>
                        <strong>Typography:</strong> H1 {activeProfile.typography.h1FontSize || 'N/A'}, H2 {activeProfile.typography.h2FontSize || 'N/A'}, Body {activeProfile.typography.bodyFontSize || 'N/A'}, Nav {activeProfile.typography.navFontSize || 'N/A'}
                      </div>
                      <div>
                        <strong>Header/Footer:</strong> Header {activeProfile.headerFooter.headerHeight ?? 'N/A'}px ({activeProfile.headerFooter.headerNavLinks} links) • Footer {activeProfile.headerFooter.footerHeight ?? 'N/A'}px ({activeProfile.headerFooter.footerColumns} cols)
                      </div>
                      <div>
                        <strong>Brand HEX Palette:</strong>{' '}
                        {[...(activeProfile.palette.foregroundHexes || []), ...(activeProfile.palette.backgroundHexes || [])]
                          .slice(0, 6)
                          .join(', ') || 'N/A'}
                      </div>
                    </div>
                    {activeComp && !activeComp.isHomeReference && activeComp.differences?.length > 0 && (
                      <div style={{ color: '#D97706' }}>
                        <strong>Cross-Page Differences vs Home:</strong> {activeComp.differences.join(' • ')}
                      </div>
                    )}
                    {activeProfile.layout?.sections?.length > 0 && (
                      <div>
                        <strong>Section-by-Section Review ({activeProfile.layout.sections.length}):</strong>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                          {activeProfile.layout.sections.slice(0, 8).map((sec, idx) => (
                            <span
                              key={idx}
                              style={{
                                fontSize: 11,
                                padding: '3px 8px',
                                borderRadius: 6,
                                border: '1px solid var(--border-color)',
                                background: 'var(--bg-primary)',
                              }}
                            >
                              {sec.heading || sec.selector} ({sec.height}px, pad {sec.paddingTop}/{sec.paddingBottom})
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}
            </section>
          )}

          {/* Unified Design System Generator */}
          {report.designSystem?.colors && (
            <section className="card" style={{ display: 'grid', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <strong style={{ fontSize: 14 }}>Unified Website Design System (Generated)</strong>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '4px 10px', fontSize: 12 }}
                  onClick={() => {
                    navigator.clipboard?.writeText(buildDesignSystemCss(report.designSystem));
                    setDsCopied(true);
                    setTimeout(() => setDsCopied(false), 2000);
                  }}
                >
                  {dsCopied ? 'Copied CSS Tokens!' : 'Copy CSS Tokens'}
                </button>
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{report.designSystem.sourceNote}</div>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', fontSize: 12 }}>
                {Object.entries(report.designSystem.colors).map(([k, hex]) => (
                  <span key={k} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <span style={{ width: 12, height: 12, borderRadius: 3, background: hex, border: '1px solid var(--border-color)' }} />
                    <span><strong>{k}:</strong> {hex}</span>
                  </span>
                ))}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                <strong>Scale:</strong> H1 {report.designSystem.typography?.h1} • H2 {report.designSystem.typography?.h2} • H3 {report.designSystem.typography?.h3} • Body {report.designSystem.typography?.body} • Container {report.designSystem.layout?.containerMaxWidth} • Btn Radius {report.designSystem.components?.buttonBorderRadius}
              </div>
            </section>
          )}

          {/* Screenshot Preview + Inferred Baseline */}
          <div className="audit-report-grid">
            <section className="card" style={{ display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <strong style={{ fontSize: 14 }}>Simulated Viewport Preview</strong>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {[
                    { id: 'desktop', label: 'Desktop', icon: Monitor },
                    { id: 'tablet', label: 'Tablet', icon: Tablet },
                    { id: 'mobile', label: 'Mobile', icon: Smartphone },
                  ].map((vp) => {
                    const Icon = vp.icon;
                    return (
                      <button
                        key={vp.id}
                        type="button"
                        className={`img-studio-preset-pill ${previewViewport === vp.id ? 'active' : ''}`}
                        onClick={() => setPreviewViewport(vp.id)}
                      >
                        <Icon size={12} />
                        <span>{vp.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {activeScreenshot?.dataUrl ? (
                <div style={{ display: 'grid', gap: 6 }}>
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    {activeScreenshot.viewportLabel} • {activeScreenshot.pageUrl} (Simulated viewport)
                  </div>
                  <img
                    src={activeScreenshot.dataUrl}
                    alt={`${activeScreenshot.viewportLabel} screenshot`}
                    style={{
                      width: '100%',
                      maxHeight: 360,
                      objectFit: 'contain',
                      borderRadius: 8,
                      border: '1px solid var(--border-color)',
                      background: '#0F172A',
                    }}
                  />
                </div>
              ) : (
                <div style={{ padding: 24, textAlign: 'center', fontSize: 12.5, color: 'var(--text-muted)' }}>
                  No viewport screenshots available ({report.unavailableChecks?.[0] || 'static mode'}).
                </div>
              )}
            </section>

            <section className="card" style={{ display: 'grid', gap: 8, alignContent: 'start' }}>
              <strong style={{ fontSize: 14 }}>Detected Design Baseline (Inferred)</strong>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                {report.inferredBaseline?.note}
              </div>
              <div style={{ fontSize: 12.5 }}>
                <strong>Primary Fonts:</strong>{' '}
                {report.inferredBaseline?.primaryFonts?.length
                  ? report.inferredBaseline.primaryFonts.join(', ')
                  : 'Unavailable'}
              </div>
              <div style={{ fontSize: 12.5 }}>
                <strong>H1 Sizes:</strong>{' '}
                {report.inferredBaseline?.h1Sizes?.length
                  ? report.inferredBaseline.h1Sizes.join(', ')
                  : 'Unavailable'}
              </div>
              <div style={{ fontSize: 12.5 }}>
                <strong>Body Sizes:</strong>{' '}
                {report.inferredBaseline?.bodySizes?.length
                  ? report.inferredBaseline.bodySizes.join(', ')
                  : 'Unavailable'}
              </div>
              <div style={{ fontSize: 12.5 }}>
                <strong>Button Radii:</strong>{' '}
                {report.inferredBaseline?.buttonRadii?.length
                  ? report.inferredBaseline.buttonRadii.join(', ')
                  : 'Unavailable'}
              </div>
            </section>
          </div>

          {/* Issues & Detailed Inspector */}
          <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
            <nav className="doc-studio-tabs">
              {[
                { id: 'all', label: `All Issues (${c.total || 0})` },
                { id: 'responsive', label: `Responsive Issues (${c.responsive || 0})` },
                { id: 'consistency', label: `Design Consistency Issues (${c.consistency || 0})` },
                { id: 'functionality', label: `Functionality Issues (${c.functionality || 0})` },
              ].map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className={`doc-studio-tab ${categoryTab === t.id ? 'active' : ''}`}
                  onClick={() => setCategoryTab(t.id)}
                >
                  {t.label}
                </button>
              ))}
            </nav>

            <div style={{ padding: 14, display: 'flex', gap: 10, flexWrap: 'wrap', borderBottom: '1px solid var(--border-color)' }}>
              <select
                aria-label="Filter by design aspect"
                className="select-compact"
                value={designAspectFilter}
                onChange={(e) => setDesignAspectFilter(e.target.value)}
              >
                <option value="all">All Design Aspects</option>
                <option value="visualDesign">Visual Design</option>
                <option value="colorConsistency">Colour Consistency</option>
                <option value="typographyConsistency">Typography</option>
                <option value="layoutSpacing">Layout &amp; Spacing</option>
                <option value="crossPageConsistency">Cross-Page</option>
                <option value="responsiveDesign">Responsive</option>
                <option value="accessibility">Accessibility</option>
                <option value="headerFooterConsistency">Header &amp; Footer</option>
              </select>
              <select
                aria-label="Filter by severity"
                className="select-compact"
                value={severityFilter}
                onChange={(e) => setSeverityFilter(e.target.value)}
              >
                <option value="all">All Severities</option>
                <option value="critical">Critical</option>
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
              </select>
              <select
                aria-label="Filter by verification status"
                className="select-compact"
                value={verificationFilter}
                onChange={(e) => setVerificationFilter(e.target.value)}
              >
                <option value="all">All Statuses</option>
                <option value="verified">Confirmed</option>
                <option value="likely">Likely Issue</option>
                <option value="unverified">Unverified</option>
              </select>
              <select
                aria-label="Filter by viewport"
                className="select-compact"
                value={viewportFilter}
                onChange={(e) => setViewportFilter(e.target.value)}
              >
                <option value="all">All Viewports</option>
                {INSPECTOR_VIEWPORTS.map((vp) => (
                  <option key={vp.id} value={vp.id}>
                    {vp.label}
                  </option>
                ))}
              </select>
              <select
                aria-label="Filter by page"
                className="select-compact"
                value={pageFilter}
                onChange={(e) => setPageFilter(e.target.value)}
              >
                <option value="all">All Pages</option>
                {(report.pages || []).map((p) => (
                  <option key={p.url} value={p.url}>
                    {p.url}
                  </option>
                ))}
              </select>
            </div>

            <div className="audit-report-grid" style={{ padding: 14 }}>
              {/* Issue list */}
              <div style={{ display: 'grid', gap: 8, alignContent: 'start', maxHeight: 520, overflowY: 'auto' }}>
                {filteredIssues.length === 0 ? (
                  <div style={{ padding: 24, textAlign: 'center', fontSize: 13, color: 'var(--text-muted)' }}>
                    No issues match the selected filters.
                  </div>
                ) : (
                  filteredIssues.map((issue) => {
                    const sev = SEV_META[issue.severity] || SEV_META.medium;
                    const isSelected = selectedIssue?.id === issue.id;
                    return (
                      <button
                        key={issue.id}
                        type="button"
                        onClick={() => setSelectedIssue(issue)}
                        style={{
                          textAlign: 'left',
                          padding: '10px 12px',
                          borderRadius: 10,
                          border: `1px solid ${isSelected ? 'var(--accent-primary)' : 'var(--border-color)'}`,
                          background: isSelected ? 'var(--bg-secondary)' : 'transparent',
                          cursor: 'pointer',
                          display: 'grid',
                          gap: 4,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                          <span
                            className="audit-level-pill"
                            style={{ color: sev.color, background: sev.bg, fontSize: 11 }}
                          >
                            {sev.label} • {issue.category}
                          </span>
                          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                            {issue.viewport}
                          </span>
                        </div>
                        <strong style={{ fontSize: 13 }}>{issue.title}</strong>
                        <span style={{ fontSize: 11.5, color: 'var(--text-secondary)', overflowWrap: 'anywhere' }}>
                          {(issue.affectedUrls?.length || 1) > 1
                            ? `${issue.affectedUrls.length} pages • ${(issue.affectedViewports || [issue.viewport]).length} viewport(s) • ${issue.occurrenceCount || 1} occurrences`
                            : `${issue.pageUrl} (${issue.occurrenceCount || 1}x)`}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>

              {/* Selected Issue Detail + AI Fix */}
              <div className="card" style={{ display: 'grid', gap: 10, alignContent: 'start' }}>
                {!selectedIssue ? (
                  <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
                    Select an issue on the left to inspect style details and get an AI fix suggestion.
                  </div>
                ) : (
                  <>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: 14.5 }}>{selectedIssue.title}</strong>
                      {!isViewer && (
                        <button
                          type="button"
                          className="btn-primary"
                          style={{ padding: '5px 12px', fontSize: 12 }}
                          disabled={aiFixLoadingId === selectedIssue.id}
                          onClick={() => handleGetAiFix(selectedIssue)}
                        >
                          {aiFixLoadingId === selectedIssue.id ? (
                            <Loader2 size={13} className="spin" />
                          ) : (
                            <Sparkles size={13} />
                          )}
                          <span>Get AI Fix</span>
                        </button>
                      )}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'grid', gap: 4 }}>
                      <div>
                        <strong>Domain:</strong> {String(selectedIssue.issueDomain || 'design').toUpperCase()} •{' '}
                        <strong>Priority:</strong> {String(selectedIssue.severity || 'medium').toUpperCase()} •{' '}
                        <strong>Status:</strong> {String(selectedIssue.verificationStatus || 'verified').toUpperCase()} •{' '}
                        <strong>Occurrences:</strong> {selectedIssue.occurrenceCount || 1}
                      </div>
                      <div>
                        <strong>Affected Page(s) ({selectedIssue.affectedUrls?.length || 1}):</strong>{' '}
                        {(selectedIssue.affectedUrls || [selectedIssue.pageUrl]).join(', ')}
                      </div>
                      {selectedIssue.sectionName && (
                        <div>
                          <strong>Affected Section:</strong> {selectedIssue.sectionName}
                        </div>
                      )}
                      <div>
                        <strong>Affected Viewports:</strong>{' '}
                        {(selectedIssue.affectedViewports || [selectedIssue.viewport]).join(', ')}
                      </div>
                      {(selectedIssue.affectedSelectors?.length || selectedIssue.selector) && (
                        <div>
                          <strong>Selectors:</strong>{' '}
                          <code>{(selectedIssue.affectedSelectors || [selectedIssue.selector]).join(', ')}</code>
                        </div>
                      )}
                      {selectedIssue.expectedBehavior && (
                        <div><strong>Expected:</strong> {selectedIssue.expectedBehavior}</div>
                      )}
                      <div><strong>Observed:</strong> {selectedIssue.observedBehavior}</div>
                      {selectedIssue.currentStyle && (
                        <div><strong>Current Style:</strong> <code>{selectedIssue.currentStyle}</code></div>
                      )}
                      {selectedIssue.recommendedStyle && (
                        <div><strong>Recommended Style:</strong> <code>{selectedIssue.recommendedStyle}</code></div>
                      )}
                      <div><strong>Why it is a problem:</strong> {selectedIssue.whyProblem || selectedIssue.explanation}</div>
                      <div><strong>Recommended improvement:</strong> {selectedIssue.recommendation}</div>
                      {selectedIssue.expectedScoreImpact && (
                        <div><strong>Expected score impact:</strong> <span style={{ color: '#16A34A', fontWeight: 600 }}>{selectedIssue.expectedScoreImpact}</span></div>
                      )}
                      {selectedIssue.suggestedHexValues?.length > 0 && (
                        <div><strong>Suggested HEX:</strong> {selectedIssue.suggestedHexValues.join(', ')}</div>
                      )}
                      {selectedIssue.suggestedFontSizes?.length > 0 && (
                        <div><strong>Suggested Font Sizes:</strong> {selectedIssue.suggestedFontSizes.join(', ')}</div>
                      )}
                    </div>

                    {/* Safe Design Fix Workflow Actions */}
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', borderTop: '1px solid var(--border-color)', paddingTop: 8 }}>
                      {selectedIssue.pageUrl && selectedIssue.pageUrl !== 'Site-wide' && (
                        <a
                          href={selectedIssue.pageUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn-secondary"
                          style={{ padding: '4px 10px', fontSize: 11.5, textDecoration: 'none' }}
                        >
                          View Affected Page ↗
                        </a>
                      )}
                      <button
                        type="button"
                        className="btn-secondary"
                        style={{ padding: '4px 10px', fontSize: 11.5, color: '#16A34A' }}
                        onClick={() => setFixDecisions((prev) => ({ ...prev, [selectedIssue.id]: 'approved' }))}
                      >
                        <Check size={12} />
                        <span>{fixDecisions[selectedIssue.id] === 'approved' ? 'Fix Approved (Ready to Copy)' : 'Apply Fix (Approve)'}</span>
                      </button>
                      <button
                        type="button"
                        className="btn-secondary"
                        style={{ padding: '4px 10px', fontSize: 11.5, color: '#DC2626' }}
                        onClick={() => setFixDecisions((prev) => ({ ...prev, [selectedIssue.id]: 'rejected' }))}
                      >
                        <X size={12} />
                        <span>{fixDecisions[selectedIssue.id] === 'rejected' ? 'Rejected' : 'Reject Recommendation'}</span>
                      </button>
                    </div>
                    {fixDecisions[selectedIssue.id] === 'approved' && (
                      <div style={{ fontSize: 11.5, padding: 8, borderRadius: 6, background: 'rgba(22, 163, 74, 0.1)', border: '1px solid rgba(22, 163, 74, 0.35)' }}>
                        <strong>Approved for manual application:</strong> External websites are never modified automatically. Copy the verified CSS/HTML snippet below into your codebase.
                      </div>
                    )}

                    {(selectedIssue.occurrences?.length || 0) > 1 && (
                      <div>
                        <button
                          type="button"
                          className="btn-ghost"
                          style={{ fontSize: 12, padding: '2px 0', color: 'var(--accent-primary)' }}
                          onClick={() => setShowOccurrences((v) => !v)}
                        >
                          {showOccurrences ? 'Hide individual occurrences' : `Expand ${selectedIssue.occurrences.length} grouped occurrences`}
                        </button>
                        {showOccurrences && (
                          <ul style={{ margin: '6px 0 0', paddingLeft: 16, fontSize: 11.5, color: 'var(--text-secondary)', display: 'grid', gap: 3 }}>
                            {selectedIssue.occurrences.map((occ, idx) => (
                              <li key={idx}>
                                <strong>{occ.viewport}</strong> — {occ.pageUrl} ({occ.selector || 'element'}): {occ.observedBehavior}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}

                    {(selectedIssue.category === 'responsive' || selectedIssue.category === 'consistency') && (
                      <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: 8 }}>
                        <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                          Conceptual Before / After Fix Preview (Simulated — Not a Live Screenshot)
                        </div>
                        <iframe
                          title="Isolated Fix Preview"
                          sandbox="allow-scripts"
                          srcDoc={buildIsolatedFixPreviewHtml(selectedIssue, activeFix)}
                          style={{ width: '100%', height: 175, border: '1px solid var(--border-color)', borderRadius: 8 }}
                        />
                      </div>
                    )}

                    {activeFix && (
                      <div
                        style={{
                          borderTop: '1px solid var(--border-color)',
                          paddingTop: 10,
                          display: 'grid',
                          gap: 6,
                          fontSize: 12,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                          <strong>AI Fix Assistant ({activeFix.provider})</strong>
                          <span className="img-studio-fast-badge">
                            {activeFix.safety === 'safe' ? 'Safe CSS/Markup Fix' : 'Needs Manual Review'}
                          </span>
                        </div>
                        <div><strong>Simple Explanation:</strong> {activeFix.explanation}</div>
                        {activeFix.rootCause && <div><strong>Root Cause:</strong> {activeFix.rootCause}</div>}
                        {activeFix.breakpoint && <div><strong>Breakpoint:</strong> {activeFix.breakpoint}</div>}
                        {(activeFix.currentCode || activeFix.beforeCode) && (
                          <div>
                            <strong>Current Code:</strong>
                            <pre style={{ margin: '4px 0 0', padding: 8, borderRadius: 6, background: 'var(--bg-secondary)', overflowX: 'auto' }}>
                              {activeFix.currentCode || activeFix.beforeCode}
                            </pre>
                          </div>
                        )}
                        {(activeFix.recommendedCode || activeFix.afterCode) && (
                          <div>
                            <strong>Recommended Code {activeFix.isExampleCode ? '(Suggested Example)' : ''}:</strong>
                            <pre style={{ margin: '4px 0 0', padding: 8, borderRadius: 6, background: 'var(--bg-secondary)', overflowX: 'auto' }}>
                              {activeFix.recommendedCode || activeFix.afterCode}
                            </pre>
                          </div>
                        )}
                        {(activeFix.whyItWorks || activeFix.why) && (
                          <div style={{ color: 'var(--text-secondary)' }}>
                            <strong>Why this fixes it:</strong> {activeFix.whyItWorks || activeFix.why}
                          </div>
                        )}
                        {activeFix.expectedResult && (
                          <div style={{ color: 'var(--text-secondary)' }}>
                            <strong>Expected Result:</strong> {activeFix.expectedResult}
                          </div>
                        )}
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          {activeFix.safetyReason}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Unverified & Unavailable Checks */}
          {(report.unavailableChecks?.length > 0 || report.unverifiedChecks?.length > 0) && (
            <section className="card" style={{ display: 'grid', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 13.5 }}>
                <HelpCircle size={14} color="var(--text-muted)" />
                <span>Unavailable &amp; Manual Verification Checks</span>
              </div>
              <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: 'var(--text-secondary)', display: 'grid', gap: 4 }}>
                {(report.unavailableChecks || []).map((u, i) => (
                  <li key={`ua-${i}`}><strong>Unavailable:</strong> {u}</li>
                ))}
                {(report.unverifiedChecks || []).map((u, i) => (
                  <li key={`uv-${i}`}>{u}</li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>
    );
  }

  // =========================================================================
  // DISCOVERY & LAUNCH VIEW
  // =========================================================================
  return (
    <div className="page-scroll">
      <div className="audit-shell">
        <header style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div
            className="feature-icon-badge"
            style={{ background: 'linear-gradient(135deg, #0EA5E9, #6366F1)' }}
          >
            <LayoutGrid size={20} color="#FFFFFF" />
          </div>
          <div>
            <h1 className="card-title" style={{ fontSize: 19, marginBottom: 2 }}>
              Website Design Inspector
            </h1>
            <p style={{ color: 'var(--text-secondary)', fontSize: 13, margin: 0 }}>
              Discover public same-origin pages and inspect responsive layout (5 viewports), typography, color contrast, visual consistency, and non-destructive UI functionality.
            </p>
          </div>
        </header>

        <form className="card audit-start-card" onSubmit={handleDiscover}>
          <div className="form-field">
            <label className="form-label" htmlFor="design-inspector-url">
              Public Website URL
            </label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                id="design-inspector-url"
                type="url"
                className="form-input"
                style={{ flex: 1, minWidth: 220 }}
                placeholder="https://example.com"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                disabled={discovering || auditing || isViewer}
                required
              />
              <select
                aria-label="Discovery page limit"
                className="select-compact"
                value={maxPages}
                onChange={(e) => setMaxPages(Number(e.target.value))}
                disabled={discovering || auditing}
              >
                <option value={5}>Discover up to 5 pages</option>
                <option value={10}>Discover up to 10 pages</option>
                <option value={20}>Discover up to 20 pages</option>
              </select>
              <button
                type="submit"
                className="btn-primary"
                disabled={discovering || auditing || isViewer || !urlInput.trim()}
              >
                {discovering ? <Loader2 size={15} className="spin" /> : <Search size={15} />}
                <span>{discovering ? 'Discovering…' : 'Discover Pages'}</span>
              </button>
            </div>
          </div>

          {error && (
            <div className="alert alert-error">
              <AlertCircle size={15} />
              <span style={{ overflowWrap: 'anywhere' }}>{error}</span>
            </div>
          )}

          {auditing && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '8px 12px', borderRadius: 8, background: 'var(--bg-secondary)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                <Loader2 size={15} className="spin" />
                <span>{progressMsg || 'Running design audit…'}</span>
              </div>
              <button type="button" className="btn-secondary" onClick={handleCancelAudit}>
                <X size={14} />
                <span>Cancel</span>
              </button>
            </div>
          )}
        </form>

        {discovery && (
          <section className="card" style={{ display: 'grid', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
              <div>
                <strong style={{ fontSize: 15 }}>
                  Discovered Public Pages ({discovery.pages?.length || 0})
                </strong>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  Origin: {discovery.origin} • robots.txt: {discovery.robotsStatus} • sitemap.xml:{' '}
                  {discovery.sitemapStatus} • Excluded private/restricted: {discovery.excludedCount || 0}
                </div>
              </div>
              <button
                type="button"
                className="btn-primary"
                disabled={auditing || isViewer || selectedUrls.size === 0}
                onClick={handleStartAudit}
              >
                <RefreshCw size={14} />
                <span>Run Design Audit ({selectedUrls.size} selected)</span>
              </button>
            </div>

            <div style={{ display: 'grid', gap: 6 }}>
              {(discovery.pages || []).map((p) => {
                const checked = selectedUrls.has(p.url);
                return (
                  <label
                    key={p.url}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      padding: '8px 10px',
                      borderRadius: 8,
                      border: '1px solid var(--border-color)',
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => {
                        setSelectedUrls((prev) => {
                          const next = new Set(prev);
                          if (next.has(p.url)) next.delete(p.url);
                          else next.add(p.url);
                          return next;
                        });
                      }}
                    />
                    {checked ? <CheckSquare size={14} color="var(--accent-primary)" /> : <Square size={14} />}
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: 13, fontWeight: 600, overflowWrap: 'anywhere' }}>{p.url}</div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        {p.title || 'Untitled page'} • Source: {p.source} • Depth: {p.depth}
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
