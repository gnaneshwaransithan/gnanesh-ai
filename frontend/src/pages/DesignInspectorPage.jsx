import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckSquare,
  Clock,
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
  SlidersVertical,
  Smartphone,
  Sparkles,
  Square,
  Tablet,
  X,
} from 'lucide-react';
import { api } from '../services/api.js';
import {
  INSPECTOR_VIEWPORTS,
  PERF_STATUS_META,
  PERF_THRESHOLDS,
  buildDesignReportJson,
  buildDesignReportMarkdown,
  buildDesignSystemCss,
  buildIsolatedFixPreviewHtml,
  buildPageCssBundle,
  buildScreenshotMap,
  comparePerformanceReportsClient,
  evaluatePerfMetricStatus,
  filterDesignIssues,
  formatPerfMs,
  isValidCssSnippet,
  normalizeInspectorPageUrl,
  resolvePageScreenshot,
  selectQuickMainPages,
} from '../utils/designInspectorUtils.js';

const SEV_META = {
  critical: { label: 'Critical', color: '#DC2626', bg: 'rgba(220, 38, 38, 0.12)' },
  high: { label: 'High', color: '#EA580C', bg: 'rgba(234, 88, 12, 0.12)' },
  medium: { label: 'Medium', color: '#D97706', bg: 'rgba(217, 119, 6, 0.12)' },
  low: { label: 'Low', color: '#2563EB', bg: 'rgba(37, 99, 235, 0.12)' },
};

function scoreColor(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) return '#64748B';
  if (score >= 85) return '#10B981';
  if (score >= 65) return '#F59E0B';
  return '#EF4444';
}

function ScoreRing({ value, size = 44 }) {
  const num = typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
  const stroke = 4.5;
  const r = (size - stroke) / 2;
  const circ = 2 * Math.PI * r;
  const offset = typeof value === 'number' ? circ - (num / 100) * circ : circ;
  const color = scoreColor(value);
  return (
    <svg width={size} height={size} style={{ flexShrink: 0, transform: 'rotate(-90deg)' }} aria-hidden="true">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--border-color)" strokeWidth={stroke} />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={color}
        strokeWidth={stroke}
        strokeDasharray={circ}
        strokeDashoffset={offset}
        strokeLinecap="round"
      />
    </svg>
  );
}

export default function DesignInspectorPage({ user }) {
  const isViewer = user?.role === 'viewer';
  const [viewMode, setViewMode] = useState('inspector'); // 'inspector' | 'history'
  const [urlInput, setUrlInput] = useState('');
  const [auditMode, setAuditMode] = useState('full'); // 'full' | 'single' | 'custom' | 'quick'
  const [maxPages, setMaxPages] = useState(500);
  const [quickCount, setQuickCount] = useState(5);
  const [showPerfSettings, setShowPerfSettings] = useState(false);
  const [perfSettings, setPerfSettings] = useState({
    device: 'both',
    loadType: 'cold',
    testRuns: 1,
    networkProfile: 'normal',
  });
  const [selectedPerfPageUrl, setSelectedPerfPageUrl] = useState('');

  const [discovering, setDiscovering] = useState(false);
  const [discovery, setDiscovery] = useState(null);
  const [selectedUrls, setSelectedUrls] = useState(() => new Set());

  const [auditing, setAuditing] = useState(false);
  const [activeJobId, setActiveJobId] = useState(null);
  const [progressMsg, setProgressMsg] = useState('');
  const [batchProgress, setBatchProgress] = useState(null);
  const [report, setReport] = useState(null);
  const [activeAuditId, setActiveAuditId] = useState(null);
  const [error, setError] = useState('');

  // Persistent Audit History state
  const [historyItems, setHistoryItems] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historySearch, setHistorySearch] = useState('');

  // Report filters & inspection state
  const [categoryTab, setCategoryTab] = useState('all'); // 'all' | 'responsive' | 'consistency' | 'functionality'
  const [reportSectionTab, setReportSectionTab] = useState('overview'); // 'overview' | 'pages' | 'issues' | 'designSystem' | 'screenshots'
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
  const [capturedScreenshots, setCapturedScreenshots] = useState([]);
  const [screenshotLoadingUrl, setScreenshotLoadingUrl] = useState('');
  const [screenshotErrors, setScreenshotErrors] = useState({});
  const [fixDecisions, setFixDecisions] = useState({}); // { [issueId]: 'approved' | 'rejected' }
  const [dsCopied, setDsCopied] = useState(false);
  const [copiedCssId, setCopiedCssId] = useState('');
  const [pageGuideSearch, setPageGuideSearch] = useState('');
  const [pageGuideSort, setPageGuideSort] = useState('score_asc');
  const [actionableOnly, setActionableOnly] = useState(false);
  const [actionPlanPriorityFilter, setActionPlanPriorityFilter] = useState('all'); // 'all' | 'critical' | 'high' | 'medium' | 'low'
  const [compareBaselineId, setCompareBaselineId] = useState('');
  const [compareBaselineAudit, setCompareBaselineAudit] = useState(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [issueSearch, setIssueSearch] = useState('');
  const [showFullGuide, setShowFullGuide] = useState(false);

  // AI fix state keyed by issue id
  const [aiFixes, setAiFixes] = useState({});
  const [aiFixLoadingId, setAiFixLoadingId] = useState('');

  const mountedRef = useRef(true);
  const runTokenRef = useRef(0);
  const discoverAbortRef = useRef(null);
  const screenshotAbortRef = useRef(null);
  const discoveryCacheRef = useRef(new Map());

  const loadHistory = async (searchVal = historySearch) => {
    setHistoryLoading(true);
    try {
      const res = await api.designInspector.listHistory({ search: searchVal, limit: 50 });
      if (mountedRef.current) setHistoryItems(res?.audits || []);
    } catch (err) {
      if (mountedRef.current) setError(err?.message || 'Unable to load audit history.');
    } finally {
      if (mountedRef.current) setHistoryLoading(false);
    }
  };

  const handleSelectCompareBaseline = async (auditId) => {
    setCompareBaselineId(auditId);
    if (!auditId) {
      setCompareBaselineAudit(null);
      return;
    }
    setCompareLoading(true);
    try {
      const res = await api.designInspector.getHistoryItem(auditId);
      if (mountedRef.current) setCompareBaselineAudit(res?.audit || null);
    } catch (err) {
      if (mountedRef.current) setError(err?.message || 'Unable to load baseline audit for comparison.');
    } finally {
      if (mountedRef.current) setCompareLoading(false);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    loadHistory('');
    return () => {
      mountedRef.current = false;
      runTokenRef.current += 1;
      discoverAbortRef.current?.abort();
      screenshotAbortRef.current?.abort();
    };
  }, []);

  const handleDiscover = async (e, opts = {}) => {
    e?.preventDefault?.();
    if (isViewer || discovering || auditing) return null;
    const trimmed = urlInput.trim();
    if (!trimmed) {
      setError('Please enter a public website URL (e.g. https://example.com).');
      return null;
    }

    const limit = Number(opts.maxPagesOverride) || (auditMode === 'quick' ? 35 : maxPages);
    const depth = opts.maxDepthOverride ?? (auditMode === 'quick' ? 1 : 4);
    const cacheKey = `${normalizeInspectorPageUrl(trimmed)}::${limit}::${depth}`;
    const cached = discoveryCacheRef.current.get(cacheKey);
    if (cached && !opts.forceRefresh) {
      setError('');
      setDiscovery(cached);
      const initialSelected = new Set((cached.pages || []).filter((p) => p.selectedByDefault).map((p) => p.url));
      if (initialSelected.size === 0 && cached.pages?.[0]?.url) initialSelected.add(cached.pages[0].url);
      setSelectedUrls(initialSelected);
      return cached;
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
      const res = await api.designInspector.discover({ url: trimmed, maxPages: limit, maxDepth: depth }, ac.signal);
      if (!mountedRef.current || ac.signal.aborted) return null;
      const d = res?.discovery
        ? { ...res.discovery, requestedInputUrl: normalizeInspectorPageUrl(trimmed) }
        : null;
      if (d) {
        if (discoveryCacheRef.current.size > 20) discoveryCacheRef.current.clear();
        discoveryCacheRef.current.set(cacheKey, d);
      }
      setDiscovery(d);
      const initialSelected = new Set(
        (d?.pages || []).filter((p) => p.selectedByDefault).map((p) => p.url)
      );
      if (initialSelected.size === 0 && d?.pages?.[0]?.url) {
        initialSelected.add(d.pages[0].url);
      }
      setSelectedUrls(initialSelected);
      return d;
    } catch (err) {
      if (!mountedRef.current || err?.name === 'AbortError') return null;
      setError(err?.message || 'Unable to discover public pages.');
      return null;
    } finally {
      if (discoverAbortRef.current === ac) discoverAbortRef.current = null;
      if (mountedRef.current) setDiscovering(false);
    }
  };

  const discoveryMatchesInput = (d, raw) => {
    if (!d || !raw) return false;
    const normInput = normalizeInspectorPageUrl(raw);
    return (
      d.requestedInputUrl === normInput ||
      normalizeInspectorPageUrl(d.startUrl) === normInput
    );
  };

  const quickSelectedUrls = useMemo(() => {
    const trimmed = urlInput.trim();
    if (auditMode !== 'quick' || !trimmed) return [];
    if (quickCount === 1) return [trimmed];
    if (discoveryMatchesInput(discovery, trimmed)) {
      return selectQuickMainPages(discovery.pages || [], discovery.startUrl || trimmed, quickCount);
    }
    return [];
  }, [auditMode, urlInput, quickCount, discovery]);

  const handleModePrimarySubmit = async (e) => {
    e?.preventDefault?.();
    if (isViewer || discovering || auditing) return;
    const trimmed = urlInput.trim();
    if (!trimmed) {
      setError('Please enter a public website URL (e.g. https://example.com).');
      return;
    }

    if (auditMode === 'single') {
      await handleStartAudit(trimmed, [trimmed], [trimmed], { auditMode: 'single', selectedPageLimit: 1 });
      return;
    }

    if (auditMode === 'custom') {
      await handleDiscover(null, { maxPagesOverride: 500, maxDepthOverride: 4 });
      return;
    }

    if (auditMode === 'quick') {
      if (quickCount === 1) {
        await handleStartAudit(trimmed, [trimmed], [trimmed], { auditMode: 'quick', selectedPageLimit: 1 });
        return;
      }
      const d = discoveryMatchesInput(discovery, trimmed)
        ? discovery
        : await handleDiscover(null, { maxPagesOverride: 35, maxDepthOverride: 1 });
      if (!d) return;
      const chosen = selectQuickMainPages(d.pages || [], d.startUrl || trimmed, quickCount);
      if (chosen.length > 0) {
        await handleStartAudit(trimmed, chosen, chosen, { auditMode: 'quick', selectedPageLimit: quickCount });
      }
      return;
    }

    // Mode 1: Full Website Audit
    const d = await handleDiscover(null, { maxPagesOverride: maxPages, maxDepthOverride: 4 });
    if (!d) return;
    const urls = (d.pages || []).map((p) => p.url).filter(Boolean);
    await handleStartAudit(trimmed, urls.length > 0 ? urls : [trimmed], urls, { auditMode: 'full', selectedPageLimit: maxPages });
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

  const pollAuditJob = async (jobId, token) => {
    setActiveJobId(jobId);
    setActiveAuditId(jobId);
    const startedAt = Date.now();
    const MAX_POLL_MS = 35 * 60 * 1000;
    while (mountedRef.current && runTokenRef.current === token) {
      if (Date.now() - startedAt > MAX_POLL_MS) {
        throw new Error('Design inspection timed out after 35 minutes.');
      }
      await new Promise((r) => setTimeout(r, 1200));
      if (!mountedRef.current || runTokenRef.current !== token) return;
      const st = await api.designInspector.getJobStatus(jobId);
      if (!mountedRef.current || runTokenRef.current !== token) return;
      if (st?.progress) setBatchProgress(st.progress);
      if (st?.progress?.message) setProgressMsg(st.progress.message);

      if ((st?.status === 'completed' || st?.status === 'partial') && st?.result) {
        screenshotAbortRef.current?.abort();
        setCapturedScreenshots([]);
        setScreenshotErrors({});
        setScreenshotLoadingUrl('');
        setReport(st.result);
        setViewMode('inspector');
        setCategoryTab('all');
        setDesignAspectFilter('all');
        setSeverityFilter('all');
        setVerificationFilter('all');
        setViewportFilter('all');
        setPageFilter('all');
        setShowOccurrences(false);
        setSelectedIssue(st.result.issues?.[0] || null);
        const firstUrl = st.result.pageScores?.[0]?.url || st.result.pages?.[0]?.url || st.result.targetUrl || '';
        setSelectedPageUrl(firstUrl);
        setPreviewPageUrl(firstUrl);
        setPreviewViewport('desktop');
        loadHistory();
        break;
      }
      if (st?.status === 'failed' || st?.status === 'cancelled') {
        loadHistory();
        throw new Error(st.error || 'Design inspection stopped before completion.');
      }
    }
  };

  const collectReportAuditUrls = (rep) => {
    if (!rep) return [];
    const seen = new Set();
    const out = [];
    const pushUrl = (u) => {
      const s = String(u || '').trim();
      if (!s || seen.has(s)) return;
      seen.add(s);
      out.push(s);
    };
    (rep.selectedUrls || []).forEach(pushUrl);
    (rep.pages || []).forEach((p) => pushUrl(p?.url || p));
    (rep.pageScores || []).forEach((p) => pushUrl(p?.url));
    (rep.failedPages || []).forEach((p) => pushUrl(p?.url));
    if (out.length === 0) {
      pushUrl(rep.targetUrl || rep.origin);
    }
    return out;
  };

  const handleStartAudit = async (overrideUrl = null, overrideSelected = null, overrideDiscovered = null, extraPayload = {}) => {
    if (isViewer || auditing) return;
    const trimmed = String(overrideUrl || discovery?.startUrl || urlInput).trim();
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
    setBatchProgress(null);
    setProgressMsg('Starting batch website design audit…');

    try {
      const explicitSelected = Array.isArray(overrideSelected) && overrideSelected.length > 0 ? overrideSelected : null;
      const urlsToInspect = explicitSelected || (selectedUrls.size > 0 ? [...selectedUrls] : [trimmed]);
      const discoveredList = Array.isArray(overrideDiscovered) && overrideDiscovered.length > 0
        ? overrideDiscovered
        : (discovery?.pages || []).map((p) => p.url);
      const startRes = await api.designInspector.startJob({
        url: trimmed,
        selectedUrls: urlsToInspect,
        discoveredUrls: discoveredList.length > 0 ? discoveredList : urlsToInspect,
        excludedCount: discovery?.excludedCount || 0,
        performanceSettings: perfSettings,
        ...extraPayload,
      });
      if (!mountedRef.current || runTokenRef.current !== token) return;
      if (startRes?.progress) setBatchProgress(startRes.progress);
      if (startRes?.progress?.message) setProgressMsg(startRes.progress.message);
      await pollAuditJob(startRes?.jobId, token);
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

  const handleRerunAudit = (rep = report) => {
    if (!rep || isViewer || auditing) return;
    const target = rep.targetUrl || rep.origin || '';
    const urls = collectReportAuditUrls(rep);
    const disc = Array.isArray(rep.discoveredUrls) && rep.discoveredUrls.length > 0 ? rep.discoveredUrls : urls;
    setUrlInput(target || urls[0] || '');
    setViewMode('inspector');
    handleStartAudit(target || urls[0], urls, disc);
  };

  const handleChoosePagesFromReport = (rep = report) => {
    if (!rep) return;
    const target = rep.targetUrl || rep.origin || '';
    const auditedUrls = collectReportAuditUrls(rep);
    const seen = new Set();
    const allPages = [];
    const addPage = (u) => {
      const s = String(u || '').trim();
      if (!s || seen.has(s)) return;
      seen.add(s);
      let path = '/';
      try { path = new URL(s).pathname || '/'; } catch { /* ignore */ }
      allPages.push({ url: s, path, source: 'previous_audit', selectedByDefault: true });
    };
    (rep.discoveredUrls || []).forEach(addPage);
    auditedUrls.forEach(addPage);

    setUrlInput(target);
    setDiscovery({
      startUrl: target,
      origin: rep.origin || target,
      pages: allPages,
      excludedCount: rep.excludedCount || 0,
      sourceSummary: { previousAudit: allPages.length },
    });
    setSelectedUrls(new Set(auditedUrls));
    setAuditMode('custom');
    setReport(null);
    setViewMode('inspector');
  };

  const handleRerunHistoryItem = async (item) => {
    if (!item || isViewer || auditing) return;
    setError('');
    setViewMode('inspector');
    try {
      const res = await api.designInspector.getHistoryItem(item.id);
      const audit = res?.audit;
      if (audit) {
        handleRerunAudit({
          ...(audit.report || {}),
          targetUrl: audit.targetUrl || item.targetUrl,
          origin: audit.origin || item.origin,
          selectedUrls: audit.selectedUrls,
          discoveredUrls: audit.discoveredUrls,
        });
        return;
      }
    } catch {
      // fall through to targetUrl
    }
    setUrlInput(item.targetUrl);
    handleStartAudit(item.targetUrl, [item.targetUrl]);
  };

  const handleOpenHistoryReport = async (id) => {
    setError('');
    try {
      const res = await api.designInspector.getHistoryItem(id);
      const audit = res?.audit;
      if (!mountedRef.current || !audit?.report) {
        setError('Saved audit report is incomplete or unavailable.');
        return;
      }
      screenshotAbortRef.current?.abort();
      setCapturedScreenshots([]);
      setScreenshotErrors({});
      setScreenshotLoadingUrl('');
      setActiveAuditId(audit.id);
      setReport({
        ...audit.report,
        fromHistory: true,
        selectedUrls: audit.selectedUrls,
        discoveredUrls: audit.discoveredUrls,
        excludedCount: audit.excludedCount,
      });
      setViewMode('inspector');
      setCategoryTab('all');
      setDesignAspectFilter('all');
      setSeverityFilter('all');
      setVerificationFilter('all');
      setViewportFilter('all');
      setPageFilter('all');
      setSelectedIssue(audit.report.issues?.[0] || null);
      const firstUrl = audit.report.pageScores?.[0]?.url || audit.report.pages?.[0]?.url || audit.report.targetUrl || '';
      setSelectedPageUrl(firstUrl);
      setPreviewPageUrl(firstUrl);
      setPreviewViewport('desktop');
    } catch (err) {
      if (mountedRef.current) setError(err?.message || 'Unable to load saved audit.');
    }
  };

  const handleResumeOrRetry = async (id, mode = 'resume') => {
    if (isViewer || auditing) return;
    const token = ++runTokenRef.current;
    setAuditing(true);
    setError('');
    setViewMode('inspector');
    setProgressMsg(mode === 'retry' ? 'Retrying failed pages…' : 'Resuming interrupted audit…');
    try {
      const startRes = mode === 'retry'
        ? await api.designInspector.retryFailed(id)
        : await api.designInspector.resumeJob(id);
      if (!mountedRef.current || runTokenRef.current !== token) return;
      if (startRes?.progress) setBatchProgress(startRes.progress);
      await pollAuditJob(startRes?.jobId, token);
    } catch (err) {
      if (mountedRef.current && runTokenRef.current === token) {
        setError(err?.message || 'Unable to resume audit.');
      }
    } finally {
      if (mountedRef.current && runTokenRef.current === token) {
        setAuditing(false);
        setActiveJobId(null);
      }
    }
  };

  const handleDeleteHistory = async (id) => {
    if (isViewer) return;
    if (!window.confirm('Delete this website design audit from history?')) return;
    try {
      await api.designInspector.deleteHistoryItem(id);
      if (mountedRef.current) {
        setHistoryItems((prev) => prev.filter((item) => item.id !== id));
      }
    } catch (err) {
      if (mountedRef.current) setError(err?.message || 'Unable to delete audit history item.');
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

  const filteredIssues = useMemo(() => {
    const base = filterDesignIssues(report?.issues || [], {
      category: categoryTab,
      designAspect: designAspectFilter,
      severity: severityFilter,
      verificationStatus: verificationFilter,
      viewport: viewportFilter,
      pageUrl: pageFilter,
      actionableOnly,
    });
    const q = issueSearch.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (i) =>
        String(i.title || '').toLowerCase().includes(q) ||
        String(i.selector || '').toLowerCase().includes(q) ||
        String(i.pageUrl || '').toLowerCase().includes(q)
    );
  }, [report, categoryTab, designAspectFilter, severityFilter, verificationFilter, viewportFilter, pageFilter, actionableOnly, issueSearch]);

  const screenshotMap = useMemo(
    () => buildScreenshotMap([...(report?.screenshots || []), ...capturedScreenshots]),
    [report, capturedScreenshots]
  );

  const activePageUrl = selectedPageUrl || previewPageUrl || report?.pageScores?.[0]?.url || report?.targetUrl || '';
  const activePageNormUrl = normalizeInspectorPageUrl(activePageUrl);
  const activeScreenshot = useMemo(
    () => resolvePageScreenshot(screenshotMap, activePageUrl, previewViewport),
    [screenshotMap, activePageUrl, previewViewport]
  );

  const fetchPageScreenshots = async (targetPageUrl) => {
    if (!targetPageUrl || isViewer) return;
    const normUrl = normalizeInspectorPageUrl(targetPageUrl);
    screenshotAbortRef.current?.abort();
    const ac = new AbortController();
    screenshotAbortRef.current = ac;
    setScreenshotLoadingUrl(normUrl);
    setScreenshotErrors((prev) => {
      if (!prev[normUrl]) return prev;
      const next = { ...prev };
      delete next[normUrl];
      return next;
    });

    try {
      const res = await api.designInspector.captureScreenshot({ url: targetPageUrl }, ac.signal);
      if (!mountedRef.current || ac.signal.aborted) return;
      const shots = Array.isArray(res?.screenshots) ? res.screenshots.filter((s) => s?.dataUrl) : [];
      if (shots.length > 0) {
        const tagged = shots.map((s) => ({
          ...s,
          requestedUrl: targetPageUrl,
          requestedNormalizedUrl: normUrl,
        }));
        setCapturedScreenshots((prev) => [...prev, ...tagged]);
      } else {
        setScreenshotErrors((prev) => ({
          ...prev,
          [normUrl]: res?.reason || 'Browser rendering is unavailable or could not capture this page.',
        }));
      }
    } catch (err) {
      if (!mountedRef.current || err?.name === 'AbortError') return;
      setScreenshotErrors((prev) => ({
        ...prev,
        [normUrl]: err?.message || 'Failed to capture page screenshot.',
      }));
    } finally {
      if (screenshotAbortRef.current === ac) screenshotAbortRef.current = null;
      if (mountedRef.current) {
        setScreenshotLoadingUrl((cur) => (cur === normUrl ? '' : cur));
      }
    }
  };

  const handleSelectAuditPage = (pageUrl) => {
    if (!pageUrl) return;
    setSelectedPageUrl(pageUrl);
    setPreviewPageUrl(pageUrl);
    const normUrl = normalizeInspectorPageUrl(pageUrl);
    const existingForPage = screenshotMap[normUrl];
    const hasAnyRealShot = existingForPage && Object.values(existingForPage).some((s) => Boolean(s?.dataUrl));
    const isHistoryOmitted = Boolean(report?.fromHistory || (report?.screenshots || []).some((s) => s?.omittedFromHistory));
    const isStaticMode = report?.inspectionMode === 'static_fallback';
    if (!hasAnyRealShot && !isHistoryOmitted && !isStaticMode && !screenshotErrors[normUrl] && !isViewer) {
      fetchPageScreenshots(pageUrl);
    }
  };

  // =========================================================================
  // REPORT VIEW
  // =========================================================================
  if (report) {
    const s = report.scores || {};
    const c = report.counts || {};
    const activeFix = selectedIssue ? aiFixes[selectedIssue.id] : null;
    const isHistoryReport = Boolean(report.fromHistory || (report.screenshots || []).some((sh) => sh?.omittedFromHistory));
    const isStaticMode = report.inspectionMode === 'static_fallback';
    const isCapturingSelected = Boolean(activePageNormUrl && screenshotLoadingUrl === activePageNormUrl);
    const selectedShotError = activePageNormUrl ? screenshotErrors[activePageNormUrl] : '';

    const pageWiseDashboardCard = Array.isArray(report.pageScores) && report.pageScores.length > 0 && (
      <section className="card" style={{ display: 'grid', gap: 10, padding: 14, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <strong style={{ fontSize: 14 }}>
            Page-Wise Audit Dashboard ({report.pageScores.length} page{report.pageScores.length === 1 ? '' : 's'})
          </strong>
          <button
            type="button"
            className="btn-ghost"
            style={{ fontSize: 11.5, color: 'var(--accent-primary)', padding: '2px 6px' }}
            onClick={() => {
              setShowFullGuide(true);
              setReportSectionTab('issues');
            }}
          >
            Open Improvement Guide
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 460, overflowY: 'auto' }}>
          {report.pageScores.map((ps) => {
            const active = normalizeInspectorPageUrl(activePageUrl) === normalizeInspectorPageUrl(ps.url);
            let shortPath = '/';
            try { shortPath = new URL(ps.url).pathname || '/'; } catch { /* ignore */ }
            return (
              <div
                key={ps.url}
                onClick={() => handleSelectAuditPage(ps.url)}
                style={{
                  padding: '10px 14px',
                  borderRadius: 8,
                  border: active ? '1.5px solid var(--accent-primary)' : '1px solid var(--border-color)',
                  background: active ? 'rgba(99, 102, 241, 0.08)' : 'var(--bg-secondary)',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  flexWrap: 'wrap',
                  minWidth: 0,
                }}
              >
                <div style={{ minWidth: 0, flex: '1 1 200px', display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <div style={{ fontWeight: 600, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {ps.pageName}
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {shortPath}
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12, flexShrink: 0 }}>
                  {ps.performance?.measured && typeof ps.performance.loadTimeMs === 'number' && (
                    <span
                      title="Measured Page Load Time (Lab)"
                      style={{
                        padding: '2px 7px',
                        borderRadius: 5,
                        fontSize: 11,
                        fontWeight: 600,
                        color: PERF_STATUS_META[evaluatePerfMetricStatus('loadTimeMs', ps.performance.loadTimeMs)].color,
                        background: PERF_STATUS_META[evaluatePerfMetricStatus('loadTimeMs', ps.performance.loadTimeMs)].bg,
                      }}
                    >
                      {formatPerfMs(ps.performance.loadTimeMs)}
                    </span>
                  )}
                  <span
                    style={{
                      padding: '3px 8px',
                      borderRadius: 5,
                      fontWeight: 700,
                      color: scoreColor(ps.score),
                      background: 'rgba(148, 163, 184, 0.12)',
                      minWidth: 58,
                      textAlign: 'center',
                    }}
                  >
                    {ps.score}/100
                  </span>
                  <span style={{ color: 'var(--text-muted)', minWidth: 62, textAlign: 'right' }}>
                    {ps.issueCount} {ps.issueCount === 1 ? 'issue' : 'issues'}
                  </span>
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ padding: '4px 8px', fontSize: 12, color: 'var(--accent-primary)', fontWeight: 600 }}
                    onClick={(e) => {
                      e.stopPropagation();
                      setPageFilter(ps.url);
                      setSelectedPageUrl(ps.url);
                      setPreviewPageUrl(ps.url);
                      setReportSectionTab('issues');
                    }}
                  >
                    Inspect ↗
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    );

    const viewportPreviewCard = (
      <section className="card" style={{ display: 'grid', gap: 10, padding: 14, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <strong style={{ fontSize: 14 }}>Simulated Viewport Preview &amp; Live Inspector</strong>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {[
              { id: 'desktop', label: 'Desktop 1440px', icon: Monitor },
              { id: 'tablet', label: 'Tablet', icon: Tablet },
              { id: 'mobile', label: 'Mobile', icon: Smartphone },
            ].map((vp) => {
              const Icon = vp.icon;
              return (
                <button
                  key={vp.id}
                  type="button"
                  className={`img-studio-preset-pill ${previewViewport === vp.id ? 'active' : ''}`}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                  onClick={() => setPreviewViewport(vp.id)}
                >
                  <Icon size={12} />
                  <span>{vp.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Browser Window Frame */}
        <div style={{ border: '1px solid var(--border-color)', borderRadius: 10, overflow: 'hidden', background: '#0F172A' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 10px', background: 'var(--bg-secondary)', borderBottom: '1px solid var(--border-color)', fontSize: 11, color: 'var(--text-muted)' }}>
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#EF4444' }} />
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#F59E0B' }} />
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#10B981' }} />
            <span style={{ marginLeft: 6, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
              {activePageUrl}
            </span>
            {activeScreenshot?.dataUrl && (
              <span style={{ fontSize: 10.5, color: '#10B981', fontWeight: 600, flexShrink: 0 }}>
                Actual Capture
              </span>
            )}
          </div>
          {isCapturingSelected ? (
            <div style={{ padding: 36, textAlign: 'center', fontSize: 12.5, color: '#CBD5E1', display: 'grid', gap: 8, justifyItems: 'center' }}>
              <Loader2 size={20} className="spin" />
              <span>Capturing Desktop, Tablet &amp; Mobile screenshots for {activePageUrl}…</span>
            </div>
          ) : activeScreenshot?.dataUrl ? (
            <img
              key={`${activePageNormUrl}-${previewViewport}`}
              src={activeScreenshot.dataUrl}
              alt={`${activeScreenshot.viewportLabel || previewViewport} screenshot of ${activePageUrl}`}
              style={{ width: '100%', maxHeight: 320, objectFit: 'contain', display: 'block', background: '#0F172A' }}
            />
          ) : (
            <div style={{ padding: 28, textAlign: 'center', fontSize: 12, color: '#94A3B8', display: 'grid', gap: 10, justifyItems: 'center' }}>
              <div>
                {selectedShotError
                  ? `Screenshot capture failed: ${selectedShotError}`
                  : isHistoryReport
                    ? 'Historical screenshots are omitted from saved Audit History to save storage.'
                    : isStaticMode
                      ? `Preview requires headless browser rendering (${report.unavailableChecks?.[0] || 'currently unavailable'}).`
                      : `No ${previewViewport} screenshot captured yet for ${activePageUrl}.`}
              </div>
              {!isViewer && activePageUrl && (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ fontSize: 11.5, padding: '5px 10px' }}
                    onClick={() => fetchPageScreenshots(activePageUrl)}
                  >
                    <RefreshCw size={12} />
                    <span>{selectedShotError ? 'Retry Screenshot' : 'Capture Page Screenshots'}</span>
                  </button>
                  {isHistoryReport && (
                    <button
                      type="button"
                      className="btn-primary"
                      style={{ fontSize: 11.5, padding: '5px 10px' }}
                      onClick={() => handleRerunAudit(report)}
                    >
                      <RefreshCw size={12} />
                      <span>Rerun Audit</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
        <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: 10, display: 'grid', gap: 6 }}>
          <strong style={{ fontSize: 12.5 }}>Detected Design Baseline</strong>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 8, fontSize: 11.5 }}>
            <div>
              <div style={{ color: 'var(--text-muted)' }}>Primary Fonts</div>
              <strong>{report.inferredBaseline?.primaryFonts?.slice(0, 2).join(', ') || 'Unavailable'}</strong>
            </div>
            <div>
              <div style={{ color: 'var(--text-muted)' }}>Heading Sizes</div>
              <strong>{report.inferredBaseline?.h1Sizes?.slice(0, 2).join(', ') || 'Unavailable'}</strong>
            </div>
            <div>
              <div style={{ color: 'var(--text-muted)' }}>Body Sizes</div>
              <strong>{report.inferredBaseline?.bodySizes?.slice(0, 2).join(', ') || 'Unavailable'}</strong>
            </div>
            <div>
              <div style={{ color: 'var(--text-muted)' }}>Button Radii</div>
              <strong>{report.inferredBaseline?.buttonRadii?.slice(0, 2).join(', ') || 'Unavailable'}</strong>
            </div>
          </div>
        </div>
      </section>
    );

    return (
      <div className="page-scroll">
        <div className="audit-shell">
          <header className="audit-report-topbar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-secondary"
                style={{ padding: '6px 12px', fontSize: 12.5 }}
                onClick={() => {
                  if (!discovery || discovery.startUrl !== (report.targetUrl || report.origin)) {
                    handleChoosePagesFromReport(report);
                  } else {
                    setReport(null);
                  }
                }}
              >
                <ArrowLeft size={14} />
                <span>Back to Inspector</span>
              </button>
              <div>
                <h2 style={{ fontSize: 18, fontWeight: 700, margin: 0 }}>
                  Website Design Auditor: {report.origin}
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
              {report.failedPages?.length > 0 && activeAuditId && !isViewer && (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={auditing}
                  onClick={() => handleResumeOrRetry(activeAuditId, 'retry')}
                >
                  <RefreshCw size={14} />
                  <span>Retry Failed ({report.failedPages.length})</span>
                </button>
              )}
              {!isViewer && (
                <>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={auditing}
                    onClick={() => handleChoosePagesFromReport(report)}
                  >
                    <CheckSquare size={14} />
                    <span>Choose Pages</span>
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={auditing}
                    onClick={() => handleRerunAudit(report)}
                  >
                    <RefreshCw size={14} />
                    <span>Rerun Audit</span>
                  </button>
                </>
              )}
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

          {report.failedPages?.length > 0 && (
            <div className="alert alert-error">
              <AlertCircle size={15} />
              <span>
                Partial result: {report.failedPages.length} page(s) failed to inspect (
                {report.failedPages.map((f) => `${f.url}: ${f.reason}`).join('; ')}).
              </span>
            </div>
          )}

          {/* Clean Report Sub-Tab Navigation */}
          <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
            <nav className="doc-studio-tabs" aria-label="Design audit report sections">
              {[
                { id: 'overview', label: 'Overview & Scores' },
                { id: 'issues', label: `Issues & Exact Fixes (${c.total || 0})` },
                { id: 'designSystem', label: 'Design System & CSS' },
                { id: 'performance', label: 'Performance & Speed' },
              ].map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  className={`doc-studio-tab ${reportSectionTab === tab.id ? 'active' : ''}`}
                  onClick={() => setReportSectionTab(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </nav>
          </div>

          {reportSectionTab === 'overview' && (
          <>
          {/* Separated Non-Overlapping Score Cards (3x2 balanced grid) */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 12 }}>
            {[
              { title: 'Overall Score', value: s.overall, desc: `${s.grade || 'N/A'} • ${c.confirmed ?? 0} confirmed`, icon: LayoutGrid },
              { title: 'Design Quality', value: s.summary?.designQuality ?? s.consistency, desc: `${c.consistency || 0} design issue(s)`, icon: Palette },
              { title: 'Accessibility', value: s.summary?.accessibility ?? s.categories?.accessibility?.score, desc: `${s.categories?.accessibility?.issueCount || 0} a11y issue(s)`, icon: ShieldCheck },
              { title: 'Responsive Quality', value: s.summary?.responsiveQuality ?? s.responsive, desc: `${c.responsive || 0} responsive issue(s)`, icon: Smartphone },
              { title: 'Cross-Page Consistency', value: s.summary?.crossPageConsistency ?? report.crossPageComparison?.crossPageScore, desc: 'vs Home reference', icon: Globe },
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

          {/* Coverage Summary */}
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
                <span><strong>Selected:</strong> {report.coverage.totalSelected ?? report.reconciliation?.acceptedSelectedCount ?? report.coverage.analysedCount}</span>
                <span><strong>Analysed:</strong> {report.coverage.analysedCount}</span>
                <span><strong>Failed:</strong> {report.coverage.failedCount}</span>
                <span><strong>Pending:</strong> {report.coverage.pendingSelectedCount ?? report.coverage.notYetAnalysedCount ?? 0}</span>
                <span><strong>Excluded:</strong> {report.coverage.excludedCount ?? 0}</span>
                <span><strong>Grade:</strong> <strong style={{ color: scoreColor(s.overall) }}>{s.grade || 'N/A'}</strong></span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {!report.coverage.completeCoverage && (
                  <span style={{ fontSize: 11.5, color: '#D97706', fontWeight: 600 }}>
                    Partial Coverage — {report.coverage.analysedCount} of {report.coverage.totalSelected ?? report.coverage.totalDiscovered} selected pages analysed
                  </span>
                )}
                {(report.coverage.pendingSelectedCount > 0 || report.coverage.notYetAnalysedCount > 0) && activeAuditId && !isViewer && (
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ padding: '3px 9px', fontSize: 11.5 }}
                    disabled={auditing}
                    onClick={() => handleResumeOrRetry(activeAuditId, 'resume')}
                  >
                    <RefreshCw size={11} />
                    <span>Resume Remaining</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {/* 8-Category Breakdown */}
          {s.categories && Object.keys(s.categories).length > 0 && (
            <section className="card" style={{ display: 'grid', gap: 10 }}>
              <strong style={{ fontSize: 14 }}>8-Category Design Quality Score Breakdown (100-Point Scale)</strong>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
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

          {/* Page-Wise Audit Dashboard (Left) + Live Page Preview (Right) */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: 14, alignItems: 'start', minWidth: 0 }}>
            {pageWiseDashboardCard}
            {viewportPreviewCard}
          </div>

          {/* Overview Performance & Speed Summary Strip */}
          <section className="card" style={{ display: 'grid', gap: 10, padding: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                <Clock size={15} color="var(--accent-primary)" />
                <strong style={{ fontSize: 14 }}>Performance &amp; Speed Summary (Lab Simulated)</strong>
              </div>
              <button
                type="button"
                className="btn-ghost"
                style={{ fontSize: 12, color: 'var(--accent-primary)', fontWeight: 600 }}
                onClick={() => setReportSectionTab('performance')}
              >
                Open Performance &amp; Speed &rarr;
              </button>
            </div>
            {!report.performance ? (
              <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                Not Available — Performance data was not collected for this historical audit.
              </div>
            ) : !report.performance.available ? (
              <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                Not Measured — Headless browser performance metrics were unavailable for this run.
              </div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 10, fontSize: 12 }}>
                {[
                  { label: 'Avg Page Load', val: formatPerfMs(report.performance.summary?.avgLoadTimeMs), status: report.performance.summary?.statuses?.loadTime },
                  { label: 'Avg LCP', val: formatPerfMs(report.performance.summary?.avgLcpMs), status: report.performance.summary?.statuses?.lcp },
                  { label: 'Avg FCP', val: formatPerfMs(report.performance.summary?.avgFcpMs), status: report.performance.summary?.statuses?.fcp },
                  { label: 'Avg TTFB', val: formatPerfMs(report.performance.summary?.avgTtfbMs), status: report.performance.summary?.statuses?.ttfb },
                  { label: 'Avg CLS', val: typeof report.performance.summary?.avgCls === 'number' ? String(report.performance.summary.avgCls) : 'Not Measured', status: report.performance.summary?.statuses?.cls },
                ].map((m) => {
                  const meta = PERF_STATUS_META[m.status || 'not_measured'];
                  return (
                    <div key={m.label} style={{ padding: '8px 10px', borderRadius: 8, border: '1px solid var(--border-color)', background: 'var(--bg-secondary)' }}>
                      <div style={{ color: 'var(--text-muted)', fontSize: 11 }}>{m.label}</div>
                      <div style={{ fontSize: 16, fontWeight: 700, color: meta.color, marginTop: 2 }}>{m.val}</div>
                      <div style={{ fontSize: 10.5, color: meta.color, fontWeight: 600 }}>{meta.label}</div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
          </>
          )}

          {reportSectionTab === 'performance' && (() => {
            const perf = report.performance;
            if (!perf) {
              return (
                <section className="card" style={{ display: 'grid', gap: 10, padding: 18 }}>
                  <strong style={{ fontSize: 15 }}>Performance &amp; Speed — Not Available</strong>
                  <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>
                    Performance data was not collected for this historical audit. Run a fresh audit to collect page loading metrics, Core Web Vitals, Desktop vs Mobile comparison, and resource bottlenecks.
                  </p>
                  {!isViewer && (
                    <div>
                      <button type="button" className="btn-primary" disabled={auditing} onClick={() => handleRerunAudit(report)}>
                        <RefreshCw size={14} />
                        <span>Rerun Audit</span>
                      </button>
                    </div>
                  )}
                </section>
              );
            }

            const ps = perf.summary || {};
            const perfPages = Array.isArray(perf.pages) ? perf.pages : [];
            const activePerfPage =
              perfPages.find((p) => p.url === selectedPerfPageUrl) || perfPages[0] || null;

            const renderStatusPill = (statusKey) => {
              const meta = PERF_STATUS_META[statusKey || 'not_measured'];
              return (
                <span
                  style={{
                    padding: '2px 7px',
                    borderRadius: 999,
                    fontSize: 10.5,
                    fontWeight: 700,
                    color: meta.color,
                    background: meta.bg,
                  }}
                >
                  {meta.label}
                </span>
              );
            };

            return (
              <>
                {/* Lab vs Field Disclaimer & Active Settings */}
                <div className="card" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, padding: '10px 14px', fontSize: 12 }}>
                  <div style={{ color: 'var(--text-secondary)' }}>
                    <strong>Lab Measurement (Simulated Viewports):</strong> {perf.simulatedNote}
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', fontSize: 11 }}>
                    <span className="feature-pill">Device: {perf.settings?.device || 'both'}</span>
                    <span className="feature-pill">Load: {perf.settings?.loadType || 'cold'}</span>
                    <span className="feature-pill">Runs: {perf.settings?.testRuns || 1}</span>
                    <span className="feature-pill">Network: {perf.settings?.networkProfile === 'slow4g' ? 'Slow 4G' : 'Normal'}</span>
                  </div>
                </div>

                {/* 6 Summary Cards */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12 }}>
                  {[
                    { key: 'loadTimeMs', title: 'Average Page Load Time', val: formatPerfMs(ps.avgLoadTimeMs), status: ps.statuses?.loadTime, hint: PERF_THRESHOLDS.loadTimeMs.hint },
                    { key: 'lcpMs', title: 'Average LCP', val: formatPerfMs(ps.avgLcpMs), status: ps.statuses?.lcp, hint: PERF_THRESHOLDS.lcpMs.hint },
                    { key: 'fcpMs', title: 'Average FCP', val: formatPerfMs(ps.avgFcpMs), status: ps.statuses?.fcp, hint: PERF_THRESHOLDS.fcpMs.hint },
                    { key: 'ttfbMs', title: 'Average TTFB', val: formatPerfMs(ps.avgTtfbMs), status: ps.statuses?.ttfb, hint: PERF_THRESHOLDS.ttfbMs.hint },
                    { key: 'cls', title: 'Average CLS', val: typeof ps.avgCls === 'number' ? String(ps.avgCls) : 'Not Measured', status: ps.statuses?.cls, hint: PERF_THRESHOLDS.cls.hint },
                    {
                      title: 'Pages Measured',
                      val: `${ps.pagesMeasured ?? 0}`,
                      status: (ps.pagesMeasured ?? 0) > 0 ? 'good' : (ps.pagesPartial ?? 0) > 0 ? 'needs_improvement' : 'not_measured',
                      hint: `Partial: ${ps.pagesPartial ?? 0} • Not Measured: ${ps.pagesNotMeasured ?? 0} • Failed: ${ps.pagesFailed ?? 0}`,
                      overridePill: `${ps.pagesMeasured ?? 0} / ${(ps.pagesMeasured ?? 0) + (ps.pagesPartial ?? 0) + (ps.pagesNotMeasured ?? 0) + (ps.pagesFailed ?? 0)}`,
                    },
                  ].map((card) => {
                    const meta = PERF_STATUS_META[card.status || 'not_measured'];
                    const sampleInfo = card.key && ps.sampleCounts?.[card.key];
                    const sampleLabel = sampleInfo?.count > 0
                      ? `${sampleInfo.count} sample${sampleInfo.count === 1 ? '' : 's'}${sampleInfo.sources?.length ? `: ${sampleInfo.sources.join(', ')}` : ''}`
                      : null;
                    return (
                      <div key={card.title} className="card audit-metric-card">
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                          <span style={{ fontSize: 12, fontWeight: 600 }}>{card.title}</span>
                          {card.overridePill ? (
                            <span style={{ fontSize: 11, fontWeight: 700, color: meta.color }}>{card.overridePill}</span>
                          ) : (
                            renderStatusPill(card.status)
                          )}
                        </div>
                        <div style={{ fontSize: 22, fontWeight: 700, marginTop: 6, color: meta.color }}>
                          {card.val}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 3 }}>
                          {sampleLabel ? `${sampleLabel} • ${card.hint}` : card.hint}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Core Web Vitals (LCP, INP, CLS) */}
                <section className="card" style={{ display: 'grid', gap: 10, padding: 14 }}>
                  <strong style={{ fontSize: 14 }}>Core Web Vitals (Google Thresholds)</strong>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
                    {[
                      {
                        name: 'Largest Contentful Paint (LCP)',
                        val: formatPerfMs(ps.avgLcpMs),
                        status: ps.statuses?.lcp,
                        desc: `${PERF_THRESHOLDS.lcpMs.hint}. Measures main content loading speed.`,
                      },
                      {
                        name: 'Interaction to Next Paint (INP)',
                        val: formatPerfMs(ps.avgInpMs),
                        status: ps.statuses?.inp,
                        desc: `${PERF_THRESHOLDS.inpMs.hint}. Requires real user interaction; shows Not Measured in passive lab loads.`,
                      },
                      {
                        name: 'Cumulative Layout Shift (CLS)',
                        val: typeof ps.avgCls === 'number' ? String(ps.avgCls) : 'Not Measured',
                        status: ps.statuses?.cls,
                        desc: `${PERF_THRESHOLDS.cls.hint}. Measures visual stability during load.`,
                      },
                    ].map((cwv) => (
                      <div key={cwv.name} style={{ padding: 10, borderRadius: 8, border: '1px solid var(--border-color)', background: 'var(--bg-secondary)', display: 'grid', gap: 4 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                          <strong style={{ fontSize: 12.5 }}>{cwv.name}</strong>
                          {renderStatusPill(cwv.status)}
                        </div>
                        <div style={{ fontSize: 18, fontWeight: 700, color: PERF_STATUS_META[cwv.status || 'not_measured'].color }}>
                          {cwv.val}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{cwv.desc}</div>
                      </div>
                    ))}
                  </div>
                </section>

                {/* Desktop vs Mobile Comparison */}
                <section className="card" style={{ display: 'grid', gap: 10, padding: 14 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <strong style={{ fontSize: 14 }}>Desktop vs Mobile Comparison (Simulated Viewport Emulation)</strong>
                    <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      Desktop (1440×900) vs Mobile (390×844) • Not physical device testing
                    </span>
                  </div>
                  {perf.desktopVsMobile?.comparabilityNote && (
                    <div
                      style={{
                        fontSize: 11.5,
                        padding: '6px 10px',
                        borderRadius: 6,
                        background: perf.desktopVsMobile.comparable ? 'rgba(16, 185, 129, 0.08)' : 'rgba(245, 158, 11, 0.12)',
                        color: perf.desktopVsMobile.comparable ? 'var(--text-secondary)' : '#D97706',
                        border: '1px solid var(--border-color)',
                      }}
                    >
                      {perf.desktopVsMobile.comparabilityNote}
                    </div>
                  )}
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    <strong>Metric Definitions:</strong> Page Load Time = <code>{ps.loadTimeMetricSource === 'navigation_duration_fallback' ? 'Navigation Duration' : 'Window Load Event (loadEventEnd)'}</code> from <code>navigationStart (0 ms)</code> • DOM Content Loaded = HTML/DOM parse ready • TTFB = server first byte.
                  </div>
                  <div style={{ overflowX: 'auto' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                      <thead>
                        <tr style={{ textAlign: 'left', borderBottom: '1px solid var(--border-color)', color: 'var(--text-muted)' }}>
                          <th style={{ padding: '6px 8px' }}>Metric</th>
                          <th style={{ padding: '6px 8px' }}>Desktop</th>
                          <th style={{ padding: '6px 8px' }}>Mobile</th>
                          <th style={{ padding: '6px 8px' }}>Difference (Mobile − Desktop)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {[
                          { label: 'Window Load Time (loadEventEnd)', d: perf.desktopSummary?.loadTimeMs, m: perf.mobileSummary?.loadTimeMs, diff: perf.desktopVsMobile?.loadTimeDiffMs, isMs: true },
                          { label: 'LCP', d: perf.desktopSummary?.lcpMs, m: perf.mobileSummary?.lcpMs, diff: perf.desktopVsMobile?.lcpDiffMs, isMs: true },
                          { label: 'FCP', d: perf.desktopSummary?.fcpMs, m: perf.mobileSummary?.fcpMs, diff: perf.desktopVsMobile?.fcpDiffMs, isMs: true },
                          { label: 'TTFB', d: perf.desktopSummary?.ttfbMs, m: perf.mobileSummary?.ttfbMs, diff: null, isMs: true },
                          { label: 'DOM Content Loaded', d: perf.desktopSummary?.domContentLoadedMs, m: perf.mobileSummary?.domContentLoadedMs, diff: null, isMs: true },
                          { label: 'CLS', d: perf.desktopSummary?.cls, m: perf.mobileSummary?.cls, diff: perf.desktopVsMobile?.clsDiff, isMs: false },
                        ].map((row) => (
                          <tr key={row.label} style={{ borderBottom: '1px solid var(--border-color)' }}>
                            <td style={{ padding: '7px 8px', fontWeight: 600 }}>{row.label}</td>
                            <td style={{ padding: '7px 8px' }}>{row.isMs ? formatPerfMs(row.d) : (typeof row.d === 'number' ? row.d : 'Not Measured')}</td>
                            <td style={{ padding: '7px 8px' }}>{row.isMs ? formatPerfMs(row.m) : (typeof row.m === 'number' ? row.m : 'Not Measured')}</td>
                            <td style={{ padding: '7px 8px', color: typeof row.diff === 'number' && row.diff > 0 ? '#EA580C' : 'var(--text-muted)' }}>
                              {perf.desktopVsMobile && perf.desktopVsMobile.comparable === false
                                ? 'Not comparable'
                                : typeof row.diff === 'number'
                                  ? `${row.diff > 0 ? '+' : ''}${row.isMs ? formatPerfMs(Math.abs(row.diff)) : row.diff}${row.diff < 0 && row.isMs ? ' faster' : row.diff > 0 && row.isMs ? ' slower' : ''}`
                                  : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>

                {/* Slowest Pages List + Individual Page Inspector */}
                <section className="card" style={{ display: 'grid', gap: 10, padding: 14 }}>
                  <strong style={{ fontSize: 14 }}>Page-Wise Loading Performance (Sorted Slowest First)</strong>
                  <div style={{ overflowX: 'auto', maxHeight: 360, overflowY: 'auto' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                      <thead>
                        <tr style={{ textAlign: 'left', borderBottom: '1px solid var(--border-color)', color: 'var(--text-muted)' }}>
                          <th style={{ padding: '6px 8px' }}>Page</th>
                          <th style={{ padding: '6px 8px' }}>Status</th>
                          <th style={{ padding: '6px 8px' }}>Load Time</th>
                          <th style={{ padding: '6px 8px' }}>LCP</th>
                          <th style={{ padding: '6px 8px' }}>FCP</th>
                          <th style={{ padding: '6px 8px' }}>TTFB</th>
                          <th style={{ padding: '6px 8px' }}>CLS</th>
                        </tr>
                      </thead>
                      <tbody>
                        {perfPages.map((pp) => {
                          const loadMs = pp.desktop?.loadTimeMs ?? pp.mobile?.loadTimeMs ?? null;
                          const lcpMs = pp.desktop?.lcpMs ?? pp.mobile?.lcpMs ?? null;
                          const fcpMs = pp.desktop?.fcpMs ?? pp.mobile?.fcpMs ?? null;
                          const ttfbMs = pp.desktop?.ttfbMs ?? pp.mobile?.ttfbMs ?? null;
                          const clsVal = typeof pp.desktop?.cls === 'number' ? pp.desktop.cls : (typeof pp.mobile?.cls === 'number' ? pp.mobile.cls : null);
                          const isSelected = activePerfPage?.url === pp.url;
                          return (
                            <tr
                              key={pp.url}
                              onClick={() => setSelectedPerfPageUrl(pp.url)}
                              style={{
                                borderBottom: '1px solid var(--border-color)',
                                cursor: 'pointer',
                                background: isSelected ? 'rgba(99, 102, 241, 0.08)' : 'transparent',
                              }}
                            >
                              <td style={{ padding: '7px 8px', maxWidth: 280 }}>
                                <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{pp.pageName || pp.url}</div>
                                <div style={{ fontSize: 11, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{pp.url}</div>
                              </td>
                              <td style={{ padding: '7px 8px' }}>
                                {pp.failed || pp.measurementStatus === 'failed' ? (
                                  <span style={{ color: '#DC2626', fontWeight: 600 }}>Failed</span>
                                ) : pp.measurementStatus === 'partial' ? (
                                  <span style={{ color: '#D97706', fontWeight: 600 }}>Partial</span>
                                ) : pp.measured ? (
                                  <span style={{ color: '#10B981', fontWeight: 600 }}>Measured</span>
                                ) : (
                                  <span style={{ color: '#64748B', fontWeight: 600 }}>Not Measured</span>
                                )}
                              </td>
                              <td style={{ padding: '7px 8px', fontWeight: 700 }}>{formatPerfMs(loadMs)}</td>
                              <td style={{ padding: '7px 8px' }}>{formatPerfMs(lcpMs)}</td>
                              <td style={{ padding: '7px 8px' }}>{formatPerfMs(fcpMs)}</td>
                              <td style={{ padding: '7px 8px' }}>{formatPerfMs(ttfbMs)}</td>
                              <td style={{ padding: '7px 8px' }}>{typeof clsVal === 'number' ? clsVal : 'Not Measured'}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  {activePerfPage && (
                    <div style={{ padding: 12, borderRadius: 8, background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', fontSize: 12, display: 'grid', gap: 10 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                        <strong>Selected Page Detail: {activePerfPage.url}</strong>
                        {activePerfPage.actionPlan?.detectedStack?.length > 0 && (
                          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                            {activePerfPage.actionPlan.detectedStack.map((st) => (
                              <span key={st} className="feature-pill" style={{ fontSize: 10.5, textTransform: 'capitalize' }}>{st}</span>
                            ))}
                          </div>
                        )}
                      </div>
                      {activePerfPage.failed ? (
                        <div style={{ color: '#DC2626' }}>Page failed to load: {activePerfPage.error}</div>
                      ) : !activePerfPage.measured ? (
                        <div style={{ color: 'var(--text-muted)' }}>Not Measured: {activePerfPage.reason || 'Browser performance API unavailable.'}</div>
                      ) : (
                        <>
                          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                            <span><strong>Desktop Load:</strong> {formatPerfMs(activePerfPage.desktop?.loadTimeMs)}</span>
                            <span><strong>Mobile Load:</strong> {formatPerfMs(activePerfPage.mobile?.loadTimeMs)}</span>
                            <span><strong>Repeat Load:</strong> {formatPerfMs(activePerfPage.repeatLoad?.loadTimeMs)}</span>
                            <span><strong>DOM Loaded:</strong> {formatPerfMs(activePerfPage.desktop?.domContentLoadedMs)}</span>
                            <span><strong>INP:</strong> {formatPerfMs(activePerfPage.desktop?.inpMs)}</span>
                            <span><strong>Requests:</strong> {activePerfPage.resourceAnalysis?.resourceCount ?? 'N/A'} ({activePerfPage.resourceAnalysis?.totalTransferKb ?? 0} KB)</span>
                            <span><strong>JS:</strong> {activePerfPage.resourceAnalysis?.jsTransferKb ?? 0} KB</span>
                            <span><strong>CSS:</strong> {activePerfPage.resourceAnalysis?.cssTransferKb ?? 0} KB</span>
                            <span><strong>Images:</strong> {activePerfPage.resourceAnalysis?.imageTransferKb ?? 0} KB</span>
                            <span><strong>Third-Party:</strong> {activePerfPage.resourceAnalysis?.thirdPartyCount ?? 0} req ({activePerfPage.resourceAnalysis?.thirdPartyTransferKb ?? 0} KB)</span>
                            <span><strong>Render-Blocking CSS:</strong> {activePerfPage.resourceAnalysis?.renderBlockingCssCount ?? 0}</span>
                            <span><strong>Duplicates:</strong> {activePerfPage.resourceAnalysis?.duplicateResources?.length ?? 0}</span>
                          </div>

                          {/* Largest Images & Largest Scripts for this page */}
                          {((activePerfPage.resourceAnalysis?.largestImages?.length || 0) > 0 || (activePerfPage.resourceAnalysis?.largestScripts?.length || 0) > 0) && (
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 10 }}>
                              {activePerfPage.resourceAnalysis?.largestImages?.length > 0 && (
                                <div style={{ padding: 8, borderRadius: 6, border: '1px solid var(--border-color)', background: 'var(--bg-primary)' }}>
                                  <strong style={{ fontSize: 11.5 }}>Largest Images on Page</strong>
                                  <ul style={{ margin: '4px 0 0', paddingLeft: 16, fontSize: 11, display: 'grid', gap: 3 }}>
                                    {activePerfPage.resourceAnalysis.largestImages.slice(0, 3).map((im, i) => (
                                      <li key={`${im.url}-${i}`} style={{ overflowWrap: 'anywhere' }}>
                                        <a href={im.url} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent-primary)', textDecoration: 'underline' }}>
                                          {im.url.split('/').pop()?.split('?')[0] || im.url}
                                        </a>
                                        {' — '}
                                        {typeof im.transferKb === 'number' ? `${im.transferKb} KB` : 'Size unavailable'}
                                        {typeof im.durationMs === 'number' ? ` • ${im.durationMs} ms` : ''}
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              )}
                              {activePerfPage.resourceAnalysis?.largestScripts?.length > 0 && (
                                <div style={{ padding: 8, borderRadius: 6, border: '1px solid var(--border-color)', background: 'var(--bg-primary)' }}>
                                  <strong style={{ fontSize: 11.5 }}>Largest Scripts on Page</strong>
                                  <ul style={{ margin: '4px 0 0', paddingLeft: 16, fontSize: 11, display: 'grid', gap: 3 }}>
                                    {activePerfPage.resourceAnalysis.largestScripts.slice(0, 3).map((sc, i) => (
                                      <li key={`${sc.url}-${i}`} style={{ overflowWrap: 'anywhere' }}>
                                        <a href={sc.url} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent-primary)', textDecoration: 'underline' }}>
                                          {sc.url.split('/').pop()?.split('?')[0] || sc.url}
                                        </a>
                                        {sc.isThirdParty ? ' [3rd-party]' : ' [1st-party]'}
                                        {' — '}
                                        {typeof sc.transferKb === 'number' ? `${sc.transferKb} KB` : 'Size unavailable'}
                                        {typeof sc.durationMs === 'number' ? ` • ${sc.durationMs} ms` : ''}
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              )}
                            </div>
                          )}

                          {/* Page-Specific Action Plan Summary */}
                          {activePerfPage.actionPlan && (
                            <div style={{ padding: 10, borderRadius: 6, border: '1px solid var(--border-color)', background: 'var(--bg-primary)', display: 'grid', gap: 6 }}>
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                                <strong style={{ fontSize: 12 }}>Page-Specific Optimization Action Plan ({activePerfPage.actionPlan.totalActions} actions)</strong>
                                <div style={{ display: 'flex', gap: 6, fontSize: 11 }}>
                                  <span>Critical: <strong>{activePerfPage.actionPlan.countsByPriority?.critical ?? 0}</strong></span>
                                  <span>High: <strong>{activePerfPage.actionPlan.countsByPriority?.high ?? 0}</strong></span>
                                  <span>Medium: <strong>{activePerfPage.actionPlan.countsByPriority?.medium ?? 0}</strong></span>
                                  <span>Low: <strong>{activePerfPage.actionPlan.countsByPriority?.low ?? 0}</strong></span>
                                </div>
                              </div>
                              {activePerfPage.actionPlan.impactEstimate && (
                                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                                  <strong>Estimated Improvement (not guaranteed):</strong>{' '}
                                  Load {activePerfPage.actionPlan.impactEstimate.estimatedSavings?.loadTimeRangeMs?.[0] ?? 0}–{activePerfPage.actionPlan.impactEstimate.estimatedSavings?.loadTimeRangeMs?.[1] ?? 0} ms
                                  {activePerfPage.actionPlan.impactEstimate.expectedOptimizedRange?.loadTimeMs && (
                                    <> → Expected range: {formatPerfMs(activePerfPage.actionPlan.impactEstimate.expectedOptimizedRange.loadTimeMs[0])} – {formatPerfMs(activePerfPage.actionPlan.impactEstimate.expectedOptimizedRange.loadTimeMs[1])}</>
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </section>

                {/* Resource Bottlenecks & Actionable Recommendations */}
                <section className="card" style={{ display: 'grid', gap: 10, padding: 14 }}>
                  <strong style={{ fontSize: 14 }}>
                    Resource Bottlenecks &amp; Performance Recommendations ({perf.bottlenecks?.length || 0})
                  </strong>
                  {!perf.bottlenecks || perf.bottlenecks.length === 0 ? (
                    <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                      {perf.available
                        ? 'No major resource bottlenecks detected from the collected browser resource timings.'
                        : 'Resource bottleneck analysis requires browser performance telemetry.'}
                    </div>
                  ) : (
                    <div style={{ display: 'grid', gap: 8, maxHeight: 420, overflowY: 'auto' }}>
                      {perf.bottlenecks.map((b, idx) => {
                        const sev = SEV_META[b.priority] || SEV_META.medium;
                        return (
                          <div key={`${b.type}-${idx}`} style={{ padding: 10, borderRadius: 8, border: '1px solid var(--border-color)', background: 'var(--bg-secondary)', display: 'grid', gap: 4, fontSize: 12 }}>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                              <strong style={{ fontSize: 13 }}>{b.title}</strong>
                              <span style={{ padding: '2px 8px', borderRadius: 999, fontSize: 10.5, fontWeight: 700, color: sev.color, background: sev.bg }}>
                                {sev.label} • {b.measured}
                              </span>
                            </div>
                            <div style={{ fontSize: 11.5, color: 'var(--text-muted)', overflowWrap: 'anywhere' }}>
                              Affected Page: {b.pageUrl} • Primary Resource: {b.resourceUrl}
                            </div>
                            {Array.isArray(b.affectedResources) && b.affectedResources.length > 0 && (() => {
                              const normalizedRows = b.affectedResources
                                .map((ar) => {
                                  const resUrl = typeof ar === 'string' ? ar.trim() : String(ar?.url || ar?.name || '').trim();
                                  let fileName = '';
                                  if (resUrl) {
                                    try {
                                      const parsed = new URL(resUrl);
                                      fileName = parsed.pathname.split('/').filter(Boolean).pop() || parsed.hostname;
                                    } catch {
                                      fileName = resUrl.split('/').filter(Boolean).pop() || resUrl;
                                    }
                                  }
                                  return {
                                    url: resUrl || null,
                                    fileName: fileName || 'URL unavailable',
                                    source: typeof ar === 'object' ? ar?.source || null : null,
                                    dimensions: typeof ar === 'object' ? ar?.dimensions || null : null,
                                    transferKb: typeof ar === 'object' && typeof ar?.transferKb === 'number' ? ar.transferKb : null,
                                    durationMs: typeof ar === 'object' && typeof ar?.durationMs === 'number' ? ar.durationMs : null,
                                  };
                                });
                              return (
                                <details style={{ fontSize: 11.5 }}>
                                  <summary style={{ cursor: 'pointer', color: 'var(--accent-primary)', fontWeight: 600 }}>
                                    View {normalizedRows.length} affected resource(s)
                                  </summary>
                                  {normalizedRows.length === 0 ? (
                                    <div style={{ marginTop: 4, color: 'var(--text-muted)' }}>
                                      Individual resource details unavailable for this entry.
                                    </div>
                                  ) : (
                                    <ul style={{ margin: '4px 0 0', paddingLeft: 18, display: 'grid', gap: 4 }}>
                                      {normalizedRows.map((ar, rIdx) => (
                                        <li key={`${ar.url || 'missing'}-${rIdx}`} style={{ overflowWrap: 'anywhere', color: 'var(--text-secondary)' }}>
                                          <strong>{ar.fileName}</strong>
                                          {ar.url ? (
                                            <>
                                              {' — '}
                                              <a
                                                href={ar.url}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                style={{ color: 'var(--accent-primary)', textDecoration: 'underline' }}
                                              >
                                                {ar.url}
                                              </a>
                                            </>
                                          ) : (
                                            ' — URL unavailable'
                                          )}
                                          {ar.source ? ` [${ar.source}]` : ''}
                                          {ar.dimensions ? ` (${ar.dimensions})` : ''}
                                          {ar.transferKb !== null
                                            ? ` • ${Number(ar.transferKb.toFixed(1))} KB`
                                            : ' • Size unavailable'}
                                          {ar.durationMs !== null ? ` • ${ar.durationMs} ms` : ' • Duration unavailable'}
                                        </li>
                                      ))}
                                    </ul>
                                  )}
                                </details>
                              );
                            })()}
                            <div><strong>Why it matters:</strong> {b.why}</div>
                            <div><strong>Recommendation:</strong> {b.recommendation}</div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                {/* Website Speed Optimization Action Plan */}
                {perf.actionPlan && (
                  <section className="card" style={{ display: 'grid', gap: 12, padding: 14 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                      <div>
                        <strong style={{ fontSize: 14 }}>Website Speed Optimization Action Plan ({perf.actionPlan.totalActions || 0} prioritized actions)</strong>
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          Safe, page-specific optimizations ranked by impact and risk. Never executes automatically or disables assets blindly.
                        </div>
                      </div>
                      {perf.actionPlan.detectedStack?.length > 0 && (
                        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                          {perf.actionPlan.detectedStack.map((st) => (
                            <span key={st} className="feature-pill" style={{ fontSize: 10.5, textTransform: 'capitalize' }}>
                              Detected: {st}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Non-Overlapping Optimization Impact Estimation */}
                    {perf.actionPlan.impactEstimate && (
                      <div style={{ padding: 12, borderRadius: 8, background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', display: 'grid', gap: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                          <strong style={{ fontSize: 12.5 }}>Optimization Impact Estimation (Estimate Only — Not Guaranteed)</strong>
                          <span style={{ fontSize: 10.5, padding: '2px 8px', borderRadius: 999, background: 'rgba(99, 102, 241, 0.12)', color: 'var(--accent-primary)', fontWeight: 700 }}>
                            Non-Overlapping Range
                          </span>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10, fontSize: 12 }}>
                          <div style={{ padding: 8, borderRadius: 6, background: 'var(--bg-primary)', border: '1px solid var(--border-color)' }}>
                            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Current Measured Average</div>
                            <div style={{ marginTop: 4 }}>
                              Load: <strong>{formatPerfMs(perf.actionPlan.impactEstimate.current?.loadTimeMs)}</strong> • LCP: <strong>{formatPerfMs(perf.actionPlan.impactEstimate.current?.lcpMs)}</strong>
                            </div>
                          </div>
                          <div style={{ padding: 8, borderRadius: 6, background: 'var(--bg-primary)', border: '1px solid var(--border-color)' }}>
                            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Estimated Improvement Range</div>
                            <div style={{ marginTop: 4 }}>
                              Load: <strong>~{perf.actionPlan.impactEstimate.estimatedSavings?.loadTimeRangeMs?.[0] ?? 0}–{perf.actionPlan.impactEstimate.estimatedSavings?.loadTimeRangeMs?.[1] ?? 0} ms</strong>
                              {' • '}
                              LCP: <strong>~{perf.actionPlan.impactEstimate.estimatedSavings?.lcpRangeMs?.[0] ?? 0}–{perf.actionPlan.impactEstimate.estimatedSavings?.lcpRangeMs?.[1] ?? 0} ms</strong>
                            </div>
                          </div>
                          <div style={{ padding: 8, borderRadius: 6, background: 'var(--bg-primary)', border: '1px solid var(--border-color)' }}>
                            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Expected Optimized Range (Estimate)</div>
                            <div style={{ marginTop: 4 }}>
                              Load: <strong>
                                {perf.actionPlan.impactEstimate.expectedOptimizedRange?.loadTimeMs
                                  ? `${formatPerfMs(perf.actionPlan.impactEstimate.expectedOptimizedRange.loadTimeMs[0])} – ${formatPerfMs(perf.actionPlan.impactEstimate.expectedOptimizedRange.loadTimeMs[1])}`
                                  : 'Not Measured'}
                              </strong>
                              {' • '}
                              LCP: <strong>
                                {perf.actionPlan.impactEstimate.expectedOptimizedRange?.lcpMs
                                  ? `${formatPerfMs(perf.actionPlan.impactEstimate.expectedOptimizedRange.lcpMs[0])} – ${formatPerfMs(perf.actionPlan.impactEstimate.expectedOptimizedRange.lcpMs[1])}`
                                  : 'Not Measured'}
                              </strong>
                            </div>
                          </div>
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {perf.actionPlan.impactEstimate.note}
                        </div>
                      </div>
                    )}

                    {/* Priority Filter Pills */}
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {[
                        { id: 'all', label: `All (${perf.actionPlan.totalActions || 0})` },
                        { id: 'critical', label: `Critical (${perf.actionPlan.countsByPriority?.critical ?? 0})` },
                        { id: 'high', label: `High (${perf.actionPlan.countsByPriority?.high ?? 0})` },
                        { id: 'medium', label: `Medium (${perf.actionPlan.countsByPriority?.medium ?? 0})` },
                        { id: 'low', label: `Low (${perf.actionPlan.countsByPriority?.low ?? 0})` },
                      ].map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          className={actionPlanPriorityFilter === tab.id ? 'btn-primary' : 'btn-secondary'}
                          style={{ padding: '4px 10px', fontSize: 11.5 }}
                          onClick={() => setActionPlanPriorityFilter(tab.id)}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>

                    {/* Prioritized Recommendations List */}
                    {(() => {
                      const items = actionPlanPriorityFilter === 'all'
                        ? (perf.recommendations || [])
                        : (perf.actionPlan.prioritized?.[actionPlanPriorityFilter] || []);
                      if (items.length === 0) {
                        return (
                          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                            No optimization items in this priority level.
                          </div>
                        );
                      }
                      return (
                        <div style={{ display: 'grid', gap: 8, maxHeight: 460, overflowY: 'auto' }}>
                          {items.map((rec, idx) => {
                            const sev = SEV_META[rec.priority] || SEV_META.medium;
                            return (
                              <div key={`${rec.category}-${idx}`} style={{ padding: 10, borderRadius: 8, border: '1px solid var(--border-color)', background: 'var(--bg-secondary)', display: 'grid', gap: 4, fontSize: 12 }}>
                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                                  <strong style={{ fontSize: 13 }}>{rec.title || rec.problem}</strong>
                                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                                    {rec.riskLevel && (
                                      <span style={{ padding: '2px 7px', borderRadius: 999, fontSize: 10.5, fontWeight: 600, background: 'var(--bg-primary)', border: '1px solid var(--border-color)' }}>
                                        Risk: {rec.riskLevel}
                                      </span>
                                    )}
                                    <span style={{ padding: '2px 8px', borderRadius: 999, fontSize: 10.5, fontWeight: 700, color: sev.color, background: sev.bg }}>
                                      {sev.label}{rec.measured ? ` • ${rec.measured}` : ''}
                                    </span>
                                  </div>
                                </div>
                                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', overflowWrap: 'anywhere' }}>
                                  Affected Page(s): {Array.isArray(rec.affectedPages) && rec.affectedPages.length > 0 ? rec.affectedPages.join(', ') : rec.pageUrl}
                                  {' • '}Resource: {rec.resourceUrl}
                                </div>
                                {rec.rootCause && <div><strong>Root Cause:</strong> {rec.rootCause}</div>}
                                {rec.whyItSlowsPage && <div><strong>Why it slows the page:</strong> {rec.whyItSlowsPage}</div>}
                                <div><strong>Recommended Action:</strong> {rec.solution}</div>
                                {rec.platformInstructions && (
                                  <div style={{ padding: '6px 8px', borderRadius: 6, background: 'var(--bg-primary)', border: '1px solid var(--border-color)', fontSize: 11.5 }}>
                                    <strong>Platform Instructions:</strong> {rec.platformInstructions}
                                  </div>
                                )}
                                {rec.estimatedImpact?.label && (
                                  <div style={{ fontSize: 11.5, color: 'var(--accent-primary)', fontWeight: 600 }}>
                                    {rec.estimatedImpact.label}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      );
                    })()}
                  </section>
                )}

                {/* Before vs After Verification */}
                <section className="card" style={{ display: 'grid', gap: 10, padding: 14 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <div>
                      <strong style={{ fontSize: 14 }}>Before vs After Verification</strong>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        Compare this audit against an earlier saved audit for the same website to verify actual improvements without altering audit history.
                      </div>
                    </div>
                    {(() => {
                      let currentHost = '';
                      try {
                        currentHost = new URL(report.targetUrl).hostname.toLowerCase();
                      } catch {
                        // ignore
                      }
                      const candidates = historyItems.filter((h) => {
                        if (h.id === activeAuditId) return false;
                        if (!currentHost) return true;
                        try {
                          return new URL(h.targetUrl).hostname.toLowerCase() === currentHost;
                        } catch {
                          return String(h.domain || '').toLowerCase() === currentHost;
                        }
                      });
                      return (
                        <select
                          aria-label="Select baseline audit to compare"
                          value={compareBaselineId}
                          onChange={(e) => handleSelectCompareBaseline(e.target.value)}
                          style={{ padding: '6px 10px', borderRadius: 8, border: '1px solid var(--border-color)', background: 'var(--bg-secondary)', color: 'var(--text-primary)', fontSize: 12, maxWidth: 340 }}
                        >
                          <option value="">Select baseline audit ({candidates.length} available)…</option>
                          {candidates.map((h) => (
                            <option key={h.id} value={h.id}>
                              {new Date(h.createdAt).toLocaleString()} — Score {h.overallScore}/100 ({h.analysedCount} pages)
                            </option>
                          ))}
                        </select>
                      );
                    })()}
                  </div>

                  {compareLoading && (
                    <div style={{ fontSize: 12, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
                      <Loader2 size={14} className="spin" /> Loading baseline audit for comparison…
                    </div>
                  )}

                  {!compareLoading && compareBaselineAudit && (() => {
                    const cmp = comparePerformanceReportsClient(compareBaselineAudit.report?.performance, perf);
                    if (!cmp.comparable) {
                      return (
                        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                          {cmp.reason}
                        </div>
                      );
                    }
                    const badgeFor = (status) => {
                      if (status === 'improved') return { label: 'Improved', color: '#10B981', bg: 'rgba(16, 185, 129, 0.12)' };
                      if (status === 'worsened') return { label: 'Worsened', color: '#EF4444', bg: 'rgba(239, 68, 68, 0.12)' };
                      if (status === 'unchanged') return { label: 'Unchanged', color: '#64748B', bg: 'rgba(100, 116, 139, 0.12)' };
                      return { label: 'Not Measured', color: '#64748B', bg: 'rgba(100, 116, 139, 0.12)' };
                    };
                    const clsBadge = badgeFor(cmp.clsVerification?.status);
                    return (
                      <div style={{ display: 'grid', gap: 10 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, padding: 8, borderRadius: 6, background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', fontSize: 12 }}>
                          <span>
                            <strong>CLS Verification:</strong>{' '}
                            {typeof cmp.clsVerification.beforeCls === 'number' ? cmp.clsVerification.beforeCls : 'N/A'} →{' '}
                            {typeof cmp.clsVerification.afterCls === 'number' ? cmp.clsVerification.afterCls : 'N/A'}
                            {typeof cmp.clsVerification.delta === 'number' ? ` (${cmp.clsVerification.delta > 0 ? '+' : ''}${cmp.clsVerification.delta})` : ''}
                          </span>
                          <span style={{ padding: '2px 8px', borderRadius: 999, fontSize: 11, fontWeight: 700, color: clsBadge.color, background: clsBadge.bg }}>
                            CLS {clsBadge.label}
                          </span>
                        </div>

                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8 }}>
                          {[
                            { key: 'avgLoadTimeMs', label: 'Avg Load Time', isMs: true },
                            { key: 'avgLcpMs', label: 'Avg LCP', isMs: true },
                            { key: 'avgFcpMs', label: 'Avg FCP', isMs: true },
                            { key: 'avgTtfbMs', label: 'Avg TTFB', isMs: true },
                            { key: 'avgCls', label: 'Avg CLS', isMs: false },
                          ].map((m) => {
                            const d = cmp.summaryDiffs[m.key];
                            const b = badgeFor(d?.status);
                            return (
                              <div key={m.key} style={{ padding: 8, borderRadius: 6, border: '1px solid var(--border-color)', background: 'var(--bg-secondary)', fontSize: 11.5 }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 4 }}>
                                  <strong>{m.label}</strong>
                                  <span style={{ padding: '1px 6px', borderRadius: 999, fontSize: 10, fontWeight: 700, color: b.color, background: b.bg }}>{b.label}</span>
                                </div>
                                <div style={{ marginTop: 4 }}>
                                  {m.isMs ? formatPerfMs(d?.before) : (d?.before ?? 'N/A')} → <strong>{m.isMs ? formatPerfMs(d?.after) : (d?.after ?? 'N/A')}</strong>
                                </div>
                              </div>
                            );
                          })}
                        </div>

                        {cmp.pageComparisons.length > 0 && (
                          <div style={{ overflowX: 'auto', maxHeight: 260, overflowY: 'auto' }}>
                            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5 }}>
                              <thead>
                                <tr style={{ textAlign: 'left', borderBottom: '1px solid var(--border-color)', color: 'var(--text-muted)' }}>
                                  <th style={{ padding: '6px 8px' }}>Page</th>
                                  <th style={{ padding: '6px 8px' }}>Load (Before → After)</th>
                                  <th style={{ padding: '6px 8px' }}>LCP</th>
                                  <th style={{ padding: '6px 8px' }}>CLS</th>
                                  <th style={{ padding: '6px 8px' }}>Total KB</th>
                                  <th style={{ padding: '6px 8px' }}>JS KB</th>
                                  <th style={{ padding: '6px 8px' }}>CSS KB</th>
                                </tr>
                              </thead>
                              <tbody>
                                {cmp.pageComparisons.map((pc) => (
                                  <tr key={pc.url} style={{ borderBottom: '1px solid var(--border-color)' }}>
                                    <td style={{ padding: '6px 8px', maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{pc.pageName || pc.url}</td>
                                    <td style={{ padding: '6px 8px' }}>{formatPerfMs(pc.loadTimeMs.before)} → {formatPerfMs(pc.loadTimeMs.after)}</td>
                                    <td style={{ padding: '6px 8px' }}>{formatPerfMs(pc.lcpMs.before)} → {formatPerfMs(pc.lcpMs.after)}</td>
                                    <td style={{ padding: '6px 8px' }}>{pc.cls.before ?? 'N/A'} → {pc.cls.after ?? 'N/A'}</td>
                                    <td style={{ padding: '6px 8px' }}>{pc.totalTransferKb.before ?? 'N/A'} → {pc.totalTransferKb.after ?? 'N/A'} KB</td>
                                    <td style={{ padding: '6px 8px' }}>{pc.jsTransferKb.before ?? 'N/A'} → {pc.jsTransferKb.after ?? 'N/A'} KB</td>
                                    <td style={{ padding: '6px 8px' }}>{pc.cssTransferKb.before ?? 'N/A'} → {pc.cssTransferKb.after ?? 'N/A'} KB</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </section>
              </>
            );
          })()}

          {reportSectionTab === 'designSystem' && (
          <>
              {/* Brand System Tokens */}
              {report.designSystem?.colors && (
                <section className="card" style={{ display: 'grid', gap: 8, padding: 14 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <strong style={{ fontSize: 13.5 }}>Brand System Tokens</strong>
                    <button
                      type="button"
                      className="btn-secondary"
                      style={{ padding: '4px 10px', fontSize: 11.5 }}
                      onClick={() => {
                        navigator.clipboard?.writeText(buildDesignSystemCss(report.designSystem));
                        setDsCopied(true);
                        setTimeout(() => setDsCopied(false), 2000);
                      }}
                    >
                      {dsCopied ? 'Copied CSS Tokens!' : 'Copy CSS Tokens'}
                    </button>
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', fontSize: 11.5 }}>
                    {Object.entries(report.designSystem.colors).slice(0, 6).map(([k, hex]) => (
                      <span
                        key={k}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          padding: '4px 8px',
                          borderRadius: 6,
                          border: '1px solid var(--border-color)',
                          background: 'var(--bg-secondary)',
                        }}
                      >
                        <span style={{ width: 12, height: 12, borderRadius: 3, background: hex, border: '1px solid var(--border-color)' }} />
                        <span>{hex}</span>
                      </span>
                    ))}
                  </div>
                </section>
              )}
          </>
          )}

          {reportSectionTab === 'issues' && (
          <>
          {/* Optional Expandable Complete Page-by-Page Improvement Guide */}
          {showFullGuide && Array.isArray(report.pageScores) && report.pageScores.length > 0 && (
            <section className="card" style={{ display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <strong style={{ fontSize: 14 }}>Complete Website Improvement Guide (Page-by-Page)</strong>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <input
                    type="search"
                    className="form-input"
                    style={{ minWidth: 180, padding: '4px 10px', fontSize: 12 }}
                    placeholder="Search page URL or name..."
                    value={pageGuideSearch}
                    onChange={(e) => setPageGuideSearch(e.target.value)}
                  />
                  <select
                    aria-label="Sort pages by score"
                    className="select-compact"
                    value={pageGuideSort}
                    onChange={(e) => setPageGuideSort(e.target.value)}
                  >
                    <option value="score_asc">Lowest Score First</option>
                    <option value="score_desc">Highest Score First</option>
                    <option value="issues_desc">Most Issues First</option>
                  </select>
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ padding: '4px 10px', fontSize: 12 }}
                    onClick={() => {
                      navigator.clipboard?.writeText(buildPageCssBundle(report.issues, pageFilter));
                      setCopiedCssId('bundle');
                      setTimeout(() => setCopiedCssId(''), 2000);
                    }}
                  >
                    {copiedCssId === 'bundle' ? 'Copied Page CSS!' : 'Copy Page-Specific CSS'}
                  </button>
                </div>
              </div>
              <div style={{ overflowX: 'auto', maxHeight: 420, overflowY: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                  <thead>
                    <tr style={{ textAlign: 'left', borderBottom: '1px solid var(--border-color)', color: 'var(--text-muted)' }}>
                      <th style={{ padding: '6px 8px' }}>Page</th>
                      <th style={{ padding: '6px 8px' }}>Score</th>
                      <th style={{ padding: '6px 8px' }}>Issues (C / H / M / L)</th>
                      <th style={{ padding: '6px 8px' }}>Effort</th>
                      <th style={{ padding: '6px 8px' }}>Expected Gain</th>
                      <th style={{ padding: '6px 8px' }}>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.pageScores
                      .filter((ps) => {
                        const q = pageGuideSearch.trim().toLowerCase();
                        return !q || ps.pageName.toLowerCase().includes(q) || ps.url.toLowerCase().includes(q);
                      })
                      .sort((a, b) => {
                        if (pageGuideSort === 'score_desc') return b.score - a.score;
                        if (pageGuideSort === 'issues_desc') return b.issueCount - a.issueCount;
                        return a.score - b.score;
                      })
                      .map((ps) => (
                        <tr key={ps.url} style={{ borderBottom: '1px solid var(--border-color)' }}>
                          <td style={{ padding: '6px 8px', maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            <strong>{ps.pageName}</strong>
                            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{ps.url}</div>
                          </td>
                          <td style={{ padding: '6px 8px', fontWeight: 700, color: scoreColor(ps.score) }}>{ps.score}/100</td>
                          <td style={{ padding: '6px 8px' }}>
                            {ps.issueCount} ({ps.criticalCount}/{ps.highCount}/{ps.mediumCount ?? 0}/{ps.lowCount ?? 0})
                          </td>
                          <td style={{ padding: '6px 8px' }}>{ps.estimatedEffort || 'Medium'}</td>
                          <td style={{ padding: '6px 8px', color: '#16A34A', fontWeight: 600 }}>+{ps.expectedScoreGain ?? 0} pts</td>
                          <td style={{ padding: '6px 8px' }}>
                            <button
                              type="button"
                              className="btn-ghost"
                              style={{ fontSize: 11.5, color: 'var(--accent-primary)', padding: '2px 6px' }}
                              onClick={() => {
                                setPageFilter(ps.url);
                                setSelectedPageUrl(ps.url);
                                setPreviewPageUrl(ps.url);
                                setReportSectionTab('issues');
                              }}
                            >
                              View Issues &rarr;
                            </button>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* Row 4: Interactive Issues Feed & AI Fix Center */}
          <div id="design-issues-feed" className="card" style={{ padding: 0, overflow: 'hidden' }}>
            <div style={{ padding: '12px 14px', borderBottom: '1px solid var(--border-color)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <strong style={{ fontSize: 14.5 }}>Interactive Issues Feed &amp; AI Fix Center</strong>
              {report.techStack?.primaryCms && (
                <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                  Stack: <strong>{report.techStack.primaryCms}</strong> — {report.techStack.implementationGuide}
                </span>
              )}
            </div>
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

            <div style={{ padding: 14, display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', borderBottom: '1px solid var(--border-color)' }}>
              <input
                type="search"
                className="form-input"
                style={{ minWidth: 190, flex: '1 1 200px', padding: '5px 10px', fontSize: 12 }}
                placeholder="Search issues, selectors, or pages..."
                value={issueSearch}
                onChange={(e) => setIssueSearch(e.target.value)}
              />
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={actionableOnly}
                  onChange={(e) => setActionableOnly(e.target.checked)}
                />
                <span>Actionable CSS Fixes Only</span>
              </label>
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
                      {selectedIssue.colorFix?.recommendedFgHex && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '6px 8px', borderRadius: 6, background: 'var(--bg-secondary)' }}>
                          <span style={{ width: 12, height: 12, borderRadius: 3, background: selectedIssue.colorFix.currentFgHex, border: '1px solid var(--border-color)' }} />
                          <span>{selectedIssue.colorFix.currentFgHex} ({selectedIssue.colorFix.currentRatio}:1)</span>
                          <span>&rarr;</span>
                          <span style={{ width: 12, height: 12, borderRadius: 3, background: selectedIssue.colorFix.recommendedFgHex, border: '1px solid var(--border-color)' }} />
                          <strong>{selectedIssue.colorFix.recommendedFgHex} ({selectedIssue.colorFix.newRatio}:1 WCAG AA)</strong>
                          <button
                            type="button"
                            className="btn-secondary"
                            style={{ padding: '2px 8px', fontSize: 11 }}
                            onClick={() => {
                              navigator.clipboard?.writeText(selectedIssue.colorFix.recommendedFgHex);
                              setCopiedCssId(`hex-${selectedIssue.id}`);
                              setTimeout(() => setCopiedCssId(''), 1800);
                            }}
                          >
                            {copiedCssId === `hex-${selectedIssue.id}` ? 'Copied HEX!' : 'Copy HEX'}
                          </button>
                        </div>
                      )}
                      {selectedIssue.cssSnippet && isValidCssSnippet(selectedIssue.cssSnippet) && (
                        <div style={{ marginTop: 4 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                            <strong>Proposed Scoped CSS Fix:</strong>
                            <button
                              type="button"
                              className="btn-secondary"
                              style={{ padding: '2px 8px', fontSize: 11 }}
                              onClick={() => {
                                navigator.clipboard?.writeText(selectedIssue.cssSnippet);
                                setCopiedCssId(selectedIssue.id);
                                setTimeout(() => setCopiedCssId(''), 1800);
                              }}
                            >
                              {copiedCssId === selectedIssue.id ? 'Copied CSS!' : 'Copy CSS'}
                            </button>
                          </div>
                          <pre style={{ margin: 0, padding: 8, borderRadius: 6, background: 'var(--bg-secondary)', overflowX: 'auto', fontSize: 11.5 }}>
                            {selectedIssue.cssSnippet}
                          </pre>
                        </div>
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
          </>
          )}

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
              Website Design Auditor
            </h1>
            <p style={{ color: 'var(--text-secondary)', fontSize: 13, margin: 0 }}>
              Discover all eligible public pages, audit cross-page visual &amp; responsive consistency, and track persistent audit history.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 6, marginLeft: 'auto', flexWrap: 'wrap' }}>
            <button
              type="button"
              className={viewMode === 'inspector' ? 'btn-primary' : 'btn-secondary'}
              style={{ padding: '6px 12px', fontSize: 12.5 }}
              onClick={() => setViewMode('inspector')}
            >
              <Globe size={14} />
              <span>Inspector</span>
            </button>
            <button
              type="button"
              className={viewMode === 'history' ? 'btn-primary' : 'btn-secondary'}
              style={{ padding: '6px 12px', fontSize: 12.5 }}
              onClick={() => {
                setViewMode('history');
                loadHistory();
              }}
            >
              <LayoutGrid size={14} />
              <span>Audit History ({historyItems.length})</span>
            </button>
          </div>
        </header>

        {viewMode === 'history' ? (
          <section className="card" style={{ display: 'grid', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
              <strong style={{ fontSize: 15 }}>Persistent Website Design Audit History</strong>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <input
                  type="search"
                  className="form-input"
                  style={{ minWidth: 220 }}
                  placeholder="Search history by domain..."
                  value={historySearch}
                  onChange={(e) => {
                    setHistorySearch(e.target.value);
                    loadHistory(e.target.value);
                  }}
                />
                <button type="button" className="btn-secondary" onClick={() => loadHistory()}>
                  <RefreshCw size={14} />
                  <span>Refresh</span>
                </button>
              </div>
            </div>

            {historyLoading ? (
              <div style={{ padding: 24, textAlign: 'center', fontSize: 13, color: 'var(--text-muted)' }}>
                <Loader2 size={16} className="spin" /> Loading audit history…
              </div>
            ) : historyItems.length === 0 ? (
              <div style={{ padding: 24, textAlign: 'center', fontSize: 13, color: 'var(--text-muted)' }}>
                No saved website design audits yet. Run an audit to save it here permanently.
              </div>
            ) : (
              <div style={{ display: 'grid', gap: 10 }}>
                {historyItems.map((item) => (
                  <div
                    key={item.id}
                    style={{
                      border: '1px solid var(--border-color)',
                      borderRadius: 10,
                      padding: 12,
                      display: 'grid',
                      gap: 8,
                      background: 'var(--bg-secondary)',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                      <div>
                        <strong style={{ fontSize: 14 }}>{item.domain}</strong>
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          {item.targetUrl} • {new Date(item.updatedAt || item.createdAt).toLocaleString()} • Status:{' '}
                          <strong>{String(item.status || 'completed').toUpperCase()}</strong>
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <span style={{ fontSize: 18, fontWeight: 700, color: scoreColor(item.overallScore) }}>
                          {typeof item.overallScore === 'number' ? `${item.overallScore}/100` : 'N/A'}
                        </span>
                        <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                          {item.grade || ''}
                        </span>
                      </div>
                    </div>

                    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11.5, color: 'var(--text-secondary)' }}>
                      <span>Design: <strong>{item.designQualityScore ?? 'N/A'}</strong></span>
                      <span>A11y: <strong>{item.accessibilityScore ?? 'N/A'}</strong></span>
                      <span>Responsive: <strong>{item.responsiveScore ?? 'N/A'}</strong></span>
                      <span>Cross-Page: <strong>{item.crossPageScore ?? 'N/A'}</strong></span>
                      <span>Tech Health: <strong>{item.technicalHealthScore ?? 'N/A'}</strong></span>
                      <span>Coverage: <strong>{item.analysedCount}/{item.discoveredCount} ({item.coveragePercent}%)</strong></span>
                      <span>Failed: <strong>{item.failedCount}</strong></span>
                    </div>

                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn-primary"
                        style={{ padding: '5px 10px', fontSize: 12 }}
                        onClick={() => handleOpenHistoryReport(item.id)}
                      >
                        <span>View Report</span>
                      </button>
                      {!isViewer && (item.status === 'cancelled' || item.status === 'partial' || item.status === 'failed') && (
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ padding: '5px 10px', fontSize: 12 }}
                          onClick={() => handleResumeOrRetry(item.id, 'resume')}
                        >
                          <span>Resume Audit</span>
                        </button>
                      )}
                      {!isViewer && item.failedCount > 0 && (
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ padding: '5px 10px', fontSize: 12 }}
                          onClick={() => handleResumeOrRetry(item.id, 'retry')}
                        >
                          <span>Retry Failed ({item.failedCount})</span>
                        </button>
                      )}
                      {!isViewer && (
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ padding: '5px 10px', fontSize: 12 }}
                          onClick={() => handleRerunHistoryItem(item)}
                        >
                          <RefreshCw size={12} />
                          <span>Rerun Audit</span>
                        </button>
                      )}
                      {!isViewer && (
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ padding: '5px 10px', fontSize: 12, color: '#DC2626' }}
                          onClick={() => handleDeleteHistory(item.id)}
                        >
                          <X size={12} />
                          <span>Delete</span>
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        ) : (
        <>

        <div className="audit-start-grid">
          {/* LEFT: Start a New Website Design Audit (4 Clear Modes) */}
          <form className="card audit-start-card" onSubmit={handleModePrimarySubmit}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <h2 style={{ fontSize: 15.5, fontWeight: 700, margin: 0 }}>
                Start a New Website Design Audit
              </h2>
              <span className="feature-pill">
                <Sparkles size={12} /> AI-Powered
              </span>
            </div>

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
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={discovering || auditing || isViewer || !urlInput.trim()}
                >
                  {discovering ? <Loader2 size={15} className="spin" /> : <Search size={15} />}
                  <span>
                    {discovering
                      ? 'Discovering…'
                      : auditMode === 'single'
                        ? 'Audit Single Page'
                        : auditMode === 'custom'
                          ? 'Discover Pages'
                          : auditMode === 'quick'
                            ? `Start Quick Audit (${quickCount} ${quickCount === 1 ? 'page' : 'pages'})`
                            : `Start Full Audit (up to ${maxPages})`}
                  </span>
                </button>
              </div>
            </div>

            {/* 4 Audit Scope Mode Cards */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(185px, 1fr))', gap: 8 }}>
              {[
                {
                  id: 'full',
                  title: 'Full Website Audit',
                  desc: 'Crawl and audit public pages up to your selected limit.',
                },
                {
                  id: 'single',
                  title: 'Single Page Audit',
                  desc: 'Audit the entered homepage URL only without crawling.',
                },
                {
                  id: 'custom',
                  title: 'Custom Page Selection',
                  desc: 'Discover pages first and choose exact URLs via checkboxes.',
                },
                {
                  id: 'quick',
                  title: 'Quick Main Pages Audit',
                  desc: 'Auto-pick 1–5 main pages (Home, About, Services, Contact).',
                },
              ].map((m) => {
                const active = auditMode === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    disabled={discovering || auditing}
                    onClick={() => setAuditMode(m.id)}
                    style={{
                      textAlign: 'left',
                      padding: '10px 12px',
                      borderRadius: 10,
                      border: active ? '1.5px solid var(--accent-primary)' : '1px solid var(--border-color)',
                      background: active ? 'rgba(99, 102, 241, 0.08)' : 'var(--bg-secondary)',
                      cursor: 'pointer',
                      display: 'grid',
                      gap: 4,
                    }}
                  >
                    <strong style={{ fontSize: 12.5, color: active ? 'var(--accent-primary)' : 'var(--text-primary)' }}>
                      {m.title}
                    </strong>
                    <span style={{ fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.35 }}>
                      {m.desc}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* Mode 1: Full Website Audit Crawl Limit (shown ONLY for Full Website Audit) */}
            {auditMode === 'full' && (
              <div style={{ display: 'grid', gap: 6, padding: '10px 12px', borderRadius: 8, background: 'var(--bg-secondary)', border: '1px solid var(--border-color)' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <span style={{ fontSize: 12.5, fontWeight: 600 }}>Maximum Pages to Crawl &amp; Audit</span>
                  {discovery && normalizeInspectorPageUrl(discovery.startUrl) === normalizeInspectorPageUrl(urlInput) && (
                    <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                      Discovered: <strong>{discovery.pages?.length || 0}</strong>
                      {discovery.limitReached ? ` (limit ${discovery.maxPagesLimit} reached; ${discovery.unvisitedQueueCount} more queued)` : ''}
                    </span>
                  )}
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {[50, 100, 250, 500, 1000].map((n) => (
                    <button
                      key={n}
                      type="button"
                      className={`img-studio-preset-pill ${maxPages === n ? 'active' : ''}`}
                      onClick={() => setMaxPages(n)}
                      disabled={discovering || auditing}
                    >
                      {n} pages
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Mode 4: Quick Main Pages Audit Selector (shown ONLY for Quick Main Pages Audit) */}
            {auditMode === 'quick' && (
              <div style={{ display: 'grid', gap: 8, padding: '10px 12px', borderRadius: 8, background: 'var(--bg-secondary)', border: '1px solid var(--border-color)' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <span style={{ fontSize: 12.5, fontWeight: 600 }}>Number of Main Pages (1–5)</span>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    {[1, 2, 3, 4, 5].map((n) => (
                      <button
                        key={n}
                        type="button"
                        className={`img-studio-preset-pill ${quickCount === n ? 'active' : ''}`}
                        onClick={() => setQuickCount(n)}
                        disabled={discovering || auditing}
                      >
                        {n}
                      </button>
                    ))}
                    {quickCount > 1 && (
                      <button
                        type="button"
                        className="btn-secondary"
                        style={{ padding: '4px 10px', fontSize: 11.5 }}
                        disabled={discovering || auditing || !urlInput.trim()}
                        onClick={() => handleDiscover(null, { maxPagesOverride: 35, maxDepthOverride: 1 })}
                      >
                        Preview URLs
                      </button>
                    )}
                  </div>
                </div>
                {quickSelectedUrls.length > 0 ? (
                  <div style={{ display: 'grid', gap: 4 }}>
                    <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      Exact URLs selected for Quick Audit ({quickSelectedUrls.length}):
                    </span>
                    {quickSelectedUrls.length < quickCount && (
                      <span style={{ fontSize: 11.5, color: '#D97706', fontWeight: 600 }}>
                        Only {quickSelectedUrls.length} eligible main page(s) found on this site (requested {quickCount}).
                      </span>
                    )}
                    <ul style={{ margin: 0, paddingLeft: 18, fontSize: 11.5, color: 'var(--text-secondary)', display: 'grid', gap: 2 }}>
                      {quickSelectedUrls.map((u) => (
                        <li key={u} style={{ overflowWrap: 'anywhere' }}>{u}</li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    Click &ldquo;Preview URLs&rdquo; to inspect the {quickCount} auto-selected main pages, or click &ldquo;Start Quick Audit&rdquo; directly.
                  </span>
                )}
              </div>
            )}

            {/* Optional Collapsible Performance Test Settings */}
            <div style={{ border: '1px solid var(--border-color)', borderRadius: 8, padding: '8px 12px', background: 'var(--bg-secondary)' }}>
              <button
                type="button"
                className="btn-ghost"
                style={{ width: '100%', justifyContent: 'space-between', padding: '2px 0', fontSize: 12.5, fontWeight: 600 }}
                onClick={() => setShowPerfSettings((v) => !v)}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <SlidersVertical size={13} />
                  <span>Performance Test Settings (Optional)</span>
                </span>
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  {perfSettings.device} • {perfSettings.loadType} • {perfSettings.testRuns} run(s) • {perfSettings.networkProfile === 'slow4g' ? 'Slow 4G' : 'Normal'} {showPerfSettings ? '▲' : '▼'}
                </span>
              </button>
              {showPerfSettings && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border-color)', fontSize: 12 }}>
                  <label style={{ display: 'grid', gap: 4 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>Device</span>
                    <select
                      className="select-compact"
                      value={perfSettings.device}
                      disabled={discovering || auditing}
                      onChange={(e) => setPerfSettings((p) => ({ ...p, device: e.target.value }))}
                    >
                      <option value="both">Both (Desktop &amp; Mobile)</option>
                      <option value="desktop">Desktop</option>
                      <option value="mobile">Mobile</option>
                    </select>
                  </label>
                  <label style={{ display: 'grid', gap: 4 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>Load Type</span>
                    <select
                      className="select-compact"
                      value={perfSettings.loadType}
                      disabled={discovering || auditing}
                      onChange={(e) => setPerfSettings((p) => ({ ...p, loadType: e.target.value }))}
                    >
                      <option value="cold">Cold Load</option>
                      <option value="repeat">Repeat Load</option>
                      <option value="both">Both</option>
                    </select>
                  </label>
                  <label style={{ display: 'grid', gap: 4 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>Test Runs</span>
                    <select
                      className="select-compact"
                      value={perfSettings.testRuns}
                      disabled={discovering || auditing}
                      onChange={(e) => setPerfSettings((p) => ({ ...p, testRuns: Number(e.target.value) }))}
                    >
                      <option value={1}>1 run</option>
                      <option value={3}>3 runs</option>
                      <option value={5}>5 runs</option>
                    </select>
                  </label>
                  <label style={{ display: 'grid', gap: 4 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>Network Profile</span>
                    <select
                      className="select-compact"
                      value={perfSettings.networkProfile}
                      disabled={discovering || auditing}
                      onChange={(e) => setPerfSettings((p) => ({ ...p, networkProfile: e.target.value }))}
                    >
                      <option value="normal">Normal</option>
                      <option value="slow4g">Slow 4G (Simulated)</option>
                    </select>
                  </label>
                </div>
              )}
            </div>

            {error && (
              <div className="alert alert-error">
                <AlertCircle size={15} />
                <span style={{ overflowWrap: 'anywhere' }}>{error}</span>
              </div>
            )}

            {auditing && (
              <div style={{ display: 'grid', gap: 8, padding: '10px 12px', borderRadius: 8, background: 'var(--bg-secondary)' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                    <Loader2 size={15} className="spin" />
                    <span>{progressMsg || 'Running batch design audit…'}</span>
                  </div>
                  <button type="button" className="btn-secondary" onClick={handleCancelAudit}>
                    <X size={14} />
                    <span>Pause / Cancel</span>
                  </button>
                </div>
                {batchProgress && (
                  <div style={{ display: 'grid', gap: 4, fontSize: 11.5, color: 'var(--text-secondary)' }}>
                    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                      <span>Discovered: <strong>{batchProgress.totalDiscovered ?? 0}</strong></span>
                      <span>Selected: <strong>{batchProgress.totalSelected ?? batchProgress.totalPages ?? 0}</strong></span>
                      <span>Completed: <strong>{batchProgress.completedPages ?? 0}</strong></span>
                      <span>Failed: <strong>{batchProgress.failedCount ?? 0}</strong></span>
                      <span>Remaining: <strong>{batchProgress.remainingPages ?? 0}</strong></span>
                      <span>Progress: <strong>{batchProgress.progressPercent ?? 0}%</strong></span>
                    </div>
                    <div style={{ height: 6, borderRadius: 999, background: 'var(--border-color)', overflow: 'hidden' }}>
                      <div style={{ height: '100%', width: `${batchProgress.progressPercent ?? 0}%`, background: 'var(--accent-primary)', transition: 'width 0.25s ease' }} />
                    </div>
                  </div>
                )}
              </div>
            )}
          </form>

          {/* RIGHT: Recent Audits & History (Matches Website SEO Auditor Model) */}
          <section className="card audit-history-card">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <h2 style={{ fontSize: 15.5, fontWeight: 700, margin: 0 }}>
                Recent Audits &amp; History
              </h2>
              <button
                type="button"
                className="btn-secondary"
                style={{ padding: '4px 10px', fontSize: 12 }}
                onClick={() => loadHistory()}
              >
                <RefreshCw size={12} />
                <span>Refresh</span>
              </button>
            </div>

            <input
              type="search"
              className="form-input"
              placeholder="Search audited domains..."
              value={historySearch}
              onChange={(e) => {
                setHistorySearch(e.target.value);
                loadHistory(e.target.value);
              }}
            />

            <div className="audit-history-stats">
              <div>
                <span>Total Audits</span>
                <strong>{historyItems.length}</strong>
              </div>
              <div>
                <span>Avg. Design Score</span>
                <strong>
                  {historyItems.length > 0
                    ? `${Math.round(historyItems.reduce((acc, h) => acc + (h.overallScore || 0), 0) / historyItems.length)}%`
                    : '—'}
                </strong>
              </div>
              <div>
                <span>Pages Analysed</span>
                <strong>{historyItems.reduce((acc, h) => acc + (h.analysedCount || 0), 0)}</strong>
              </div>
            </div>

            <div style={{ display: 'grid', gap: 8, maxHeight: 320, overflowY: 'auto' }}>
              {historyLoading ? (
                <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '24px 12px', fontSize: 12.5 }}>
                  <Loader2 size={15} className="spin" /> Loading audit history…
                </div>
              ) : historyItems.length === 0 ? (
                <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '24px 12px', fontSize: 12.5 }}>
                  Run your first website design audit on the left to see saved reports here.
                </div>
              ) : (
                historyItems.slice(0, 8).map((item) => (
                  <div key={item.id} className="audit-history-item" style={{ flexWrap: 'wrap', gap: 8 }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 13.5 }}>{item.domain}</strong>
                        <span
                          className="audit-level-pill"
                          style={{
                            color: scoreColor(item.overallScore),
                            background: 'rgba(99, 102, 241, 0.12)',
                          }}
                        >
                          {item.grade || String(item.status || 'completed').toUpperCase()}
                        </span>
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                        {new Date(item.updatedAt || item.createdAt).toLocaleString()} • Score:{' '}
                        <strong style={{ color: scoreColor(item.overallScore) }}>{item.overallScore ?? 'N/A'}/100</strong> •{' '}
                        {item.analysedCount}/{item.discoveredCount} pages ({item.coveragePercent}%)
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn-ghost"
                        style={{ color: 'var(--accent-primary)', fontSize: 12, fontWeight: 600, padding: '4px 6px' }}
                        onClick={() => handleOpenHistoryReport(item.id)}
                      >
                        View Report &rarr;
                      </button>
                      {!isViewer && (item.status === 'cancelled' || item.status === 'partial' || item.status === 'failed') && (
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ padding: '3px 8px', fontSize: 11 }}
                          onClick={() => handleResumeOrRetry(item.id, 'resume')}
                        >
                          Resume
                        </button>
                      )}
                      {!isViewer && item.failedCount > 0 && (
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ padding: '3px 8px', fontSize: 11 }}
                          onClick={() => handleResumeOrRetry(item.id, 'retry')}
                        >
                          Retry ({item.failedCount})
                        </button>
                      )}
                      {!isViewer && (
                        <button
                          type="button"
                          className="btn-ghost"
                          title="Delete history entry"
                          style={{ color: '#DC2626', padding: '3px 6px' }}
                          onClick={() => handleDeleteHistory(item.id)}
                        >
                          <X size={13} />
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>

        {auditMode === 'custom' && discovery && (
          <section className="card" style={{ display: 'grid', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
              <div>
                <strong style={{ fontSize: 15 }}>
                  Discovered Public Pages ({discovery.pages?.length || 0})
                </strong>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  Origin: {discovery.origin} • robots.txt: {discovery.robotsStatus} • sitemap:{' '}
                  {discovery.sitemapStatus} • Excluded private/restricted: {discovery.excludedCount || 0}
                  {discovery.limitReached ? ` • Safety limit (${discovery.maxPagesLimit}) reached (${discovery.unvisitedQueueCount} more queued)` : ''}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '6px 10px', fontSize: 12 }}
                  onClick={() => setSelectedUrls(new Set((discovery.pages || []).map((p) => p.url)))}
                >
                  Select All ({discovery.pages?.length || 0})
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '6px 10px', fontSize: 12 }}
                  onClick={() => setSelectedUrls(new Set())}
                >
                  Deselect All
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={auditing || isViewer || selectedUrls.size === 0}
                  onClick={() => handleStartAudit()}
                >
                  <RefreshCw size={14} />
                  <span>Run Design Audit ({selectedUrls.size} selected)</span>
                </button>
              </div>
            </div>

            <div style={{ display: 'grid', gap: 6, maxHeight: 420, overflowY: 'auto' }}>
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

        {/* Bottom: What We Analyze (Matches Website SEO Auditor Model) */}
        <section className="card" style={{ display: 'grid', gap: 12 }}>
          <div style={{ fontSize: 14, fontWeight: 700 }}>What We Analyze</div>
          <div className="audit-analyze-grid">
            {[
              { icon: Palette, title: 'Colour & Contrast', desc: 'Brand HEX tokens, WCAG AA contrast, gradients', color: '#8B5CF6' },
              { icon: Sparkles, title: 'Typography & Scale', desc: 'H1–H4 hierarchy, body sizing, font families', color: '#2563EB' },
              { icon: LayoutGrid, title: 'Layout & Cross-Page', desc: 'Section padding, cards, headers vs Home ref', color: '#0EA5E9' },
              { icon: Smartphone, title: 'Responsive & Tech', desc: '5 viewports, overflow, JS/network health', color: '#16A34A' },
            ].map((item) => {
              const Icon = item.icon;
              return (
                <div key={item.title} className="audit-analyze-card">
                  <div className="audit-analyze-icon" style={{ color: item.color }}>
                    <Icon size={16} />
                  </div>
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>{item.title}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{item.desc}</div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
        </>
        )}
      </div>
    </div>
  );
}
