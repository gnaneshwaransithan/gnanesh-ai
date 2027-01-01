import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Filter,
  GitCompare,
  Globe,
  HelpCircle,
  Info,
  Loader2,
  Lock,
  RefreshCw,
  Search,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { api } from '../services/api.js';
import { fetchWithTimeout } from '../utils/fetchWithTimeout.js';

const CATEGORY_LABELS = {
  all: 'All Categories',
  ssl_tls: 'SSL / TLS',
  headers: 'HTTP Headers',
  dns: 'DNS & Email',
  cookies: 'Cookies',
  mixed_content: 'Mixed Content',
  configuration: 'Configuration',
  wordpress: 'WordPress',
};

const RISK_META = {
  critical: { label: 'Critical Risk', color: '#DC2626', bg: 'rgba(220,38,38,0.12)', summary: 'Immediate remediation recommended for critical security findings.' },
  high: { label: 'High Risk', color: '#EA580C', bg: 'rgba(234,88,12,0.12)', summary: 'Multiple significant issues require prompt attention.' },
  medium: { label: 'Medium Risk', color: '#D97706', bg: 'rgba(217,119,6,0.12)', summary: 'Solid baseline with recommended hardening improvements.' },
  low: { label: 'Low Risk', color: '#16A34A', bg: 'rgba(22,163,74,0.12)', summary: 'Good passive security posture. No passive scan guarantees 100% security.' },
  inconclusive: { label: 'Inconclusive', color: '#64748B', bg: 'rgba(100,116,139,0.14)', summary: 'Insufficient checks completed to assign a reliable risk score.' },
};

const SEV_META = {
  critical: { label: 'CRITICAL', color: '#DC2626', bg: 'rgba(220,38,38,0.12)' },
  high: { label: 'HIGH', color: '#EA580C', bg: 'rgba(234,88,12,0.12)' },
  medium: { label: 'MEDIUM', color: '#D97706', bg: 'rgba(217,119,6,0.12)' },
  low: { label: 'LOW', color: '#2E3192', bg: 'rgba(46,49,146,0.12)' },
  info: { label: 'INFO', color: '#475569', bg: 'rgba(100,116,139,0.14)' },
  passed: { label: 'PASSED', color: '#16A34A', bg: 'rgba(22,163,74,0.12)' },
  inconclusive: { label: 'INCONCLUSIVE', color: '#64748B', bg: 'rgba(100,116,139,0.14)' },
  not_checked: { label: 'NOT CHECKED', color: '#64748B', bg: 'rgba(100,116,139,0.14)' },
};

function scoreColor(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) return '#64748B';
  if (score >= 80) return '#16A34A';
  if (score >= 60) return '#D97706';
  if (score >= 40) return '#EA580C';
  return '#DC2626';
}

function formatTimestamp(iso) {
  if (!iso) return 'N/A';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString();
}

export default function SecurityAuditorPage({ user }) {
  const isViewer = user?.role === 'viewer';
  const [urlInput, setUrlInput] = useState('');
  const [dkimSelector, setDkimSelector] = useState('');
  const [includeAi, setIncludeAi] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [copiedId, setCopiedId] = useState('');

  const [activeScan, setActiveScan] = useState(null);
  const [reportTab, setReportTab] = useState('all');
  const [categoryFilter, setCategoryFilter] = useState('all');

  const [history, setHistory] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [showHistorySearch, setShowHistorySearch] = useState(false);
  const [historySearch, setHistorySearch] = useState('');
  const [highRiskOnly, setHighRiskOnly] = useState(false);

  const [compareA, setCompareA] = useState('');
  const [compareB, setCompareB] = useState('');
  const [comparison, setComparison] = useState(null);
  const [compareBusy, setCompareBusy] = useState(false);

  const scanAbortRef = useRef(null);

  const loadHistory = useCallback(async () => {
    if (!user) return;
    setHistoryLoading(true);
    try {
      const data = await api.securityAuditor.listScans({ limit: 50 });
      setHistory(Array.isArray(data?.scans) ? data.scans : []);
    } catch (err) {
      setError(err?.message || 'Unable to load scan history.');
    } finally {
      setHistoryLoading(false);
    }
  }, [user]);

  useEffect(() => {
    loadHistory();
    return () => {
      scanAbortRef.current?.abort?.();
    };
  }, [loadHistory]);

  const executeScan = async (targetUrl) => {
    if (isViewer || scanning) return;
    const trimmed = String(targetUrl || '').trim();
    if (!trimmed) {
      setError('Please enter a website URL (e.g. https://example.com).');
      return;
    }
    if (
      (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !/^https?:\/\//i.test(trimmed)) ||
      /^(javascript|data|vbscript|file|ftp|gopher):/i.test(trimmed)
    ) {
      setError('Only http:// and https:// website URLs are supported.');
      return;
    }

    scanAbortRef.current?.abort?.();
    const ac = new AbortController();
    scanAbortRef.current = ac;

    setScanning(true);
    setError('');
    setNotice('');
    setComparison(null);

    try {
      const res = await api.securityAuditor.runScan(
        {
          url: trimmed,
          dkimSelector: dkimSelector.trim() || null,
          includeAi,
        },
        ac.signal
      );
      if (res?.scan) {
        setActiveScan(res.scan);
        setReportTab('all');
        setCategoryFilter('all');
        setNotice(`Security audit completed for ${res.scan.hostname}.`);
        await loadHistory();
      }
    } catch (err) {
      if (err?.name !== 'AbortError') {
        setError(err?.message || 'Security scan failed. Please verify the URL and try again.');
      }
    } finally {
      if (scanAbortRef.current === ac) scanAbortRef.current = null;
      setScanning(false);
    }
  };

  const handleScanSubmit = (e) => {
    e?.preventDefault?.();
    executeScan(urlInput);
  };

  const handleOpenScan = async (scanId) => {
    setError('');
    setNotice('');
    setComparison(null);
    try {
      const data = await api.securityAuditor.getScan(scanId);
      if (data?.scan) {
        setActiveScan(data.scan);
        setReportTab('all');
        setCategoryFilter('all');
      }
    } catch (err) {
      setError(err?.message || 'Unable to load scan details.');
    }
  };

  const handleDeleteScan = async (scanId) => {
    if (isViewer) return;
    if (!window.confirm('Delete this security scan report from your history?')) return;
    setError('');
    try {
      await api.securityAuditor.deleteScan(scanId);
      if (activeScan?.id === scanId) setActiveScan(null);
      if (compareA === scanId) setCompareA('');
      if (compareB === scanId) setCompareB('');
      setComparison(null);
      setNotice('Scan report deleted.');
      await loadHistory();
    } catch (err) {
      setError(err?.message || 'Unable to delete scan report.');
    }
  };

  const handleCompare = async () => {
    if (!compareA || !compareB || compareA === compareB) {
      setError('Select two different scans to compare.');
      return;
    }
    setCompareBusy(true);
    setError('');
    try {
      const data = await api.securityAuditor.compareScans(compareA, compareB);
      setComparison(data?.comparison || null);
    } catch (err) {
      setError(err?.message || 'Unable to compare selected scans.');
    } finally {
      setCompareBusy(false);
    }
  };

  const handleDownloadPdf = async () => {
    if (!activeScan?.id || pdfBusy) return;
    setPdfBusy(true);
    setError('');
    try {
      const res = await fetchWithTimeout(
        api.securityAuditor.getReportPdfUrl(activeScan.id),
        { credentials: 'include' },
        60000
      );
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.error || `Could not download PDF (HTTP ${res.status}).`);
      }
      const cd = res.headers.get('content-disposition') || '';
      const fnMatch = cd.match(/filename="([^"]+)"/i);
      const filename = fnMatch?.[1] || `${activeScan.hostname || 'website'}-security-audit-report.pdf`;
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      setNotice('Security audit PDF report downloaded.');
    } catch (err) {
      setError(err?.message || 'Unable to download security report PDF.');
    } finally {
      setPdfBusy(false);
    }
  };

  const handleCopyText = async (id, text) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId(''), 1800);
    } catch {
      // ignore
    }
  };

  const filteredHistory = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    return history.filter((item) => {
      if (highRiskOnly && item.riskLevel !== 'critical' && item.riskLevel !== 'high') return false;
      if (!q) return true;
      return (
        String(item.hostname || '').toLowerCase().includes(q) ||
        String(item.targetUrl || '').toLowerCase().includes(q) ||
        String(item.riskLevel || '').toLowerCase().includes(q)
      );
    });
  }, [history, historySearch, highRiskOnly]);

  const historyStats = useMemo(() => {
    if (history.length === 0) return { total: 0, avgScore: '—', totalIssues: 0 };
    const scored = history.filter((h) => typeof h.securityScore === 'number');
    const avg =
      scored.length > 0
        ? `${Math.round(scored.reduce((s, h) => s + h.securityScore, 0) / scored.length)}/100`
        : '—';
    const totalIssues = history.reduce(
      (s, h) => s + (h.counts?.critical || 0) + (h.counts?.high || 0),
      0
    );
    return { total: history.length, avgScore: avg, totalIssues };
  }, [history]);

  const filteredFindings = useMemo(() => {
    const list = activeScan?.findings || [];
    return list.filter((f) => {
      if (categoryFilter !== 'all' && f.category !== categoryFilter) return false;
      if (reportTab === 'all') return true;
      if (reportTab === 'crit_high') return f.status === 'failed' && (f.severity === 'critical' || f.severity === 'high');
      if (reportTab === 'med_low') return f.status === 'failed' && (f.severity === 'medium' || f.severity === 'low');
      if (reportTab === 'passed') return f.status === 'passed';
      if (reportTab === 'unchecked') return f.status === 'inconclusive' || f.status === 'not_checked';
      return true;
    });
  }, [activeScan, reportTab, categoryFilter]);

  // =========================================================================
  // VIEW 2: SECURITY AUDIT REPORT VIEW (Matches Website Auditor Report Model)
  // =========================================================================
  if (activeScan) {
    const counts = activeScan.counts || {};
    const score = typeof activeScan.securityScore === 'number' ? activeScan.securityScore : null;
    const risk = RISK_META[activeScan.riskLevel] || RISK_META.inconclusive;
    const ringRadius = 32;
    const ringCircumference = 2 * Math.PI * ringRadius;
    const ringOffset =
      score === null ? ringCircumference : ringCircumference - (score / 100) * ringCircumference;

    const critHighCount = (counts.critical || 0) + (counts.high || 0);
    const medLowCount = (counts.medium || 0) + (counts.low || 0);
    const uncheckedCount = (counts.inconclusive || 0) + (counts.not_checked || 0);

    return (
      <div className="page-scroll">
        <div className="audit-shell">
          {/* Top Bar */}
          <header className="audit-report-topbar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-secondary"
                style={{ padding: '6px 12px', fontSize: 12.5 }}
                onClick={() => setActiveScan(null)}
              >
                <ArrowLeft size={14} />
                <span>Back to Audits</span>
              </button>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <h2 style={{ fontSize: 18, fontWeight: 700, margin: 0 }}>
                    AI Security Auditor / Audit Report: {activeScan.hostname}
                  </h2>
                  <span
                    className="audit-level-pill"
                    style={{ color: risk.color, background: risk.bg }}
                  >
                    {risk.label}
                  </span>
                  {activeScan.wordpressDetected && (
                    <span className="audit-status-chip">WordPress Detected</span>
                  )}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12, color: 'var(--text-secondary)', marginTop: 4, flexWrap: 'wrap' }}>
                  <span>Last Scanned: {formatTimestamp(activeScan.createdAt)}</span>
                  <span>•</span>
                  <span>HTTP {activeScan.httpStatus ?? 'N/A'}</span>
                  <span>•</span>
                  <span>{activeScan.responseTimeMs ?? 0} ms</span>
                  <span>•</span>
                  <span className="audit-status-chip">Passive Read-Only Scan</span>
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-primary"
                disabled={pdfBusy}
                onClick={handleDownloadPdf}
              >
                {pdfBusy ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
                <span>{pdfBusy ? 'Building PDF...' : 'Download PDF'}</span>
              </button>
              {!isViewer && (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={scanning}
                  onClick={() => executeScan(activeScan.targetUrl)}
                >
                  {scanning ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
                  <span>Re-Run Scan</span>
                </button>
              )}
              {!isViewer && (
                <button
                  type="button"
                  className="btn-secondary"
                  title="Delete scan"
                  onClick={() => handleDeleteScan(activeScan.id)}
                >
                  <Trash2 size={14} />
                  <span>Delete</span>
                </button>
              )}
            </div>
          </header>

          {error && (
            <div className="alert alert-error">
              <AlertCircle size={15} />
              <span style={{ overflowWrap: 'anywhere' }}>{error}</span>
            </div>
          )}

          {/* 5 Score / Summary Cards (Matches Website Auditor grid) */}
          <div className="audit-score-grid">
            <div className="card audit-overall-card">
              <div className="audit-ring-wrap">
                <svg width="78" height="78" viewBox="0 0 78 78">
                  <circle
                    cx="39"
                    cy="39"
                    r={ringRadius}
                    fill="none"
                    stroke="var(--border-subtle)"
                    strokeWidth="7"
                  />
                  <circle
                    cx="39"
                    cy="39"
                    r={ringRadius}
                    fill="none"
                    stroke={scoreColor(score)}
                    strokeWidth="7"
                    strokeLinecap="round"
                    strokeDasharray={ringCircumference}
                    strokeDashoffset={ringOffset}
                    transform="rotate(-90 39 39)"
                  />
                </svg>
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-secondary)' }}>
                  Overall Security Score
                </div>
                <div style={{ fontSize: 28, fontWeight: 700, lineHeight: 1.15 }}>
                  <span style={{ color: scoreColor(score) }}>{score === null ? 'N/A' : score}</span>
                  {score !== null && (
                    <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>/100</span>
                  )}
                </div>
                <div style={{ fontSize: 12, fontWeight: 600, color: risk.color, marginTop: 2 }}>
                  {risk.label}
                </div>
              </div>
            </div>

            {[
              { title: 'Critical / High', value: critHighCount, desc: `${counts.critical || 0} critical, ${counts.high || 0} high`, color: critHighCount > 0 ? '#DC2626' : '#16A34A', icon: ShieldAlert },
              { title: 'Medium / Low', value: medLowCount, desc: `${counts.medium || 0} medium, ${counts.low || 0} low`, color: medLowCount > 0 ? '#D97706' : '#16A34A', icon: Shield },
              { title: 'Passed Checks', value: counts.passed || 0, desc: 'Verified criteria met', color: '#16A34A', icon: CheckCircle2 },
              { title: 'Inconclusive / N/C', value: uncheckedCount, desc: `${counts.inconclusive || 0} inconcl., ${counts.not_checked || 0} not checked`, color: '#64748B', icon: HelpCircle },
            ].map((card) => {
              const Icon = card.icon;
              return (
                <div key={card.title} className="card audit-metric-card">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5, fontWeight: 600 }}>
                    <Icon size={14} color={card.color} />
                    <span>{card.title}</span>
                  </div>
                  <div style={{ fontSize: 26, fontWeight: 700, marginTop: 6, color: card.color }}>
                    {card.value}
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                    {card.desc}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Security Verdict Summary Bar */}
          <div className="card audit-verdict-bar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span className="audit-level-pill" style={{ color: risk.color, background: risk.bg }}>
                Security Verdict: {risk.label}
              </span>
              <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{risk.summary}</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', fontSize: 12.5 }}>
              <span>
                Critical: <strong>{counts.critical || 0}</strong>{' '}
                {(counts.critical || 0) > 0 && <span className="audit-tag-red">Fix Now</span>}
              </span>
              <span>
                High: <strong>{counts.high || 0}</strong>{' '}
                {(counts.high || 0) > 0 && <span className="audit-tag-red">Urgent</span>}
              </span>
              <span>
                Medium: <strong>{counts.medium || 0}</strong>{' '}
                {(counts.medium || 0) > 0 && <span className="audit-tag-amber">Attention</span>}
              </span>
              <span>
                Passed: <strong>{counts.passed || 0}</strong>{' '}
                <span className="audit-tag-green">Verified</span>
              </span>
            </div>
          </div>

          {/* Two-Column Report Body */}
          <div className="audit-report-grid">
            {/* LEFT: Findings & Checks Tabs */}
            <div className="card" style={{ padding: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
              <nav className="doc-studio-tabs">
                {[
                  { id: 'all', label: `All Checks (${activeScan.findings?.length || 0})` },
                  { id: 'crit_high', label: `Critical/High (${critHighCount})` },
                  { id: 'med_low', label: `Med/Low (${medLowCount})` },
                  { id: 'passed', label: `Passed (${counts.passed || 0})` },
                  { id: 'unchecked', label: `Not Checked (${uncheckedCount})` },
                ].map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={`doc-studio-tab ${reportTab === t.id ? 'active' : ''}`}
                    onClick={() => setReportTab(t.id)}
                  >
                    <span>{t.label}</span>
                  </button>
                ))}
              </nav>

              <div style={{ padding: 16, display: 'grid', gap: 12 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    Showing <strong>{filteredFindings.length}</strong> check(s)
                  </span>
                  <select
                    className="select-compact"
                    value={categoryFilter}
                    onChange={(e) => setCategoryFilter(e.target.value)}
                    aria-label="Filter findings by category"
                  >
                    {Object.entries(CATEGORY_LABELS).map(([k, lbl]) => (
                      <option key={k} value={k}>{lbl}</option>
                    ))}
                  </select>
                </div>

                {filteredFindings.length === 0 ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--text-muted)', padding: 16, fontSize: 13 }}>
                    <CheckCircle2 size={16} />
                    <span>No checks match the selected tab and category.</span>
                  </div>
                ) : (
                  filteredFindings.map((f) => {
                    const sevKey = f.status === 'failed' ? f.severity : f.status;
                    const sev = SEV_META[sevKey] || SEV_META.info;
                    const copyKey = f.id || f.checkKey;
                    return (
                      <div key={copyKey} className="audit-issue-card">
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <span
                              style={{
                                fontSize: 11,
                                fontWeight: 700,
                                padding: '2px 8px',
                                borderRadius: 999,
                                color: sev.color,
                                background: sev.bg,
                              }}
                            >
                              {sev.label}
                            </span>
                            <span style={{ fontSize: 11, textTransform: 'uppercase', color: 'var(--text-muted)' }}>
                              {CATEGORY_LABELS[f.category] || f.category}
                            </span>
                            <strong style={{ fontSize: 13.5 }}>{f.title}</strong>
                          </div>
                        </div>

                        {f.evidence && (
                          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', overflowWrap: 'anywhere' }}>
                            <strong>Evidence:</strong> {f.evidence}
                          </div>
                        )}
                        {f.explanation && (
                          <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                            {f.explanation}
                          </div>
                        )}

                        {f.recommendation && (
                          <div className="audit-fix-box">
                            <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--accent-primary)', marginBottom: 4 }}>
                              Recommended Fix
                            </div>
                            <div style={{ fontSize: 12.5, color: 'var(--text-primary)' }}>
                              {f.recommendation}
                            </div>
                            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                              <button
                                type="button"
                                className="btn-secondary"
                                style={{ padding: '4px 9px', fontSize: 11.5 }}
                                onClick={() => handleCopyText(copyKey, f.recommendation)}
                              >
                                {copiedId === copyKey ? <Check size={12} color="#16A34A" /> : <Copy size={12} />}
                                <span>{copiedId === copyKey ? 'Copied' : 'Copy Fix'}</span>
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            {/* RIGHT: AI Summary, Metrics, Methodology, Limitations */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
              {activeScan.aiSummary && (
                <section className="card" style={{ display: 'grid', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 13.5 }}>
                      <Sparkles size={15} color="var(--accent-primary)" />
                      <span>AI Security Summary</span>
                    </div>
                    <span className="feature-pill" style={{ fontSize: 10.5 }}>
                      {activeScan.aiSummary.provider === 'local_deterministic'
                        ? 'Deterministic'
                        : activeScan.aiSummary.provider || 'Gemini'}
                    </span>
                  </div>
                  <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.55, color: 'var(--text-secondary)' }}>
                    {activeScan.aiSummary.executiveSummary}
                  </p>
                  {activeScan.aiSummary.simpleGuidance && (
                    <div style={{ fontSize: 12, color: 'var(--text-primary)', padding: '8px 10px', borderRadius: 8, background: 'var(--bg-surface-elevated)' }}>
                      <strong>Guidance:</strong> {activeScan.aiSummary.simpleGuidance}
                    </div>
                  )}
                  {Array.isArray(activeScan.aiSummary.priorityFixes) && activeScan.aiSummary.priorityFixes.length > 0 && (
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                      <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 4 }}>Priority Fixes</div>
                      <ul style={{ margin: 0, paddingLeft: 16, display: 'grid', gap: 3 }}>
                        {activeScan.aiSummary.priorityFixes.map((fix, i) => (
                          <li key={i}>{fix}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </section>
              )}

              <section className="card" style={{ display: 'grid', gap: 8 }}>
                <div style={{ fontWeight: 600, fontSize: 13.5 }}>Scan &amp; Target Metrics</div>
                <div className="audit-metrics-mini-grid">
                  <div>
                    <span>HTTP Status</span>
                    <strong>{activeScan.httpStatus ?? 'N/A'}</strong>
                  </div>
                  <div>
                    <span>Response Time</span>
                    <strong>{activeScan.responseTimeMs ?? 0} ms</strong>
                  </div>
                  <div>
                    <span>Redirects</span>
                    <strong>{activeScan.redirectCount ?? 0}</strong>
                  </div>
                  <div>
                    <span>WordPress</span>
                    <strong>{activeScan.wordpressDetected ? 'Detected' : 'No'}</strong>
                  </div>
                </div>
              </section>

              <section className="card" style={{ display: 'grid', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 13.5 }}>
                  <Info size={14} color="var(--accent-primary)" />
                  <span>Scoring Methodology</span>
                </div>
                <div style={{ fontSize: 12, lineHeight: 1.5, color: 'var(--text-secondary)' }}>
                  Starts at <strong>100</strong>. Deductions apply only to failed checks: Critical (<strong>-25</strong>), High (<strong>-15</strong>), Medium (<strong>-7</strong>), Low (<strong>-3</strong>). Inconclusive and Not Checked items are never treated as Passed.
                </div>
              </section>

              <section className="card" style={{ display: 'grid', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 13.5 }}>
                  <HelpCircle size={14} color="var(--text-muted)" />
                  <span>Scan Limitations</span>
                </div>
                <ul style={{ margin: 0, paddingLeft: 16, fontSize: 12, lineHeight: 1.5, color: 'var(--text-secondary)', display: 'grid', gap: 3 }}>
                  {(activeScan.limitations || []).map((l, idx) => (
                    <li key={idx}>{l}</li>
                  ))}
                </ul>
              </section>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // =========================================================================
  // VIEW 1: START A NEW SECURITY AUDIT + RECENT SCANS & HISTORY
  // =========================================================================
  return (
    <div className="page-scroll">
      <div className="audit-shell">
        <header style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div
            className="feature-icon-badge"
            style={{ background: 'linear-gradient(135deg, #1B1464, #662D91, #8A2BE2)' }}
          >
            <ShieldCheck size={20} color="#FFFFFF" />
          </div>
          <div>
            <h1 className="card-title" style={{ fontSize: 19, marginBottom: 2 }}>
              AI Security Auditor
            </h1>
            <p style={{ color: 'var(--text-secondary)', fontSize: 13, margin: 0 }}>
              Safe, non-intrusive passive security checks for websites &amp; WordPress sites — SSL/TLS, HTTP headers, DNS/SPF/DMARC/DKIM, cookies &amp; mixed content.
            </p>
          </div>
        </header>

        <div className="audit-start-grid">
          {/* LEFT: Start a New Security Audit */}
          <form className="card audit-start-card" onSubmit={handleScanSubmit}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <h2 style={{ fontSize: 15.5, fontWeight: 700, margin: 0 }}>
                Start a New Security Audit
              </h2>
              <span className="feature-pill">
                <Sparkles size={12} /> AI-Powered
              </span>
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="sec-audit-url">
                Website URL
              </label>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <input
                  id="sec-audit-url"
                  type="text"
                  className="form-input"
                  style={{ flex: 1, minWidth: 220 }}
                  placeholder="https://example.com"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  disabled={scanning || isViewer}
                  required
                />
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={scanning || isViewer || !urlInput.trim()}
                >
                  {scanning ? <Loader2 size={15} className="spin" /> : <Shield size={15} />}
                  <span>{scanning ? 'Scanning…' : 'Scan Website'}</span>
                </button>
              </div>
              <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                Passive read-only checks • Standard ports 80/443 only • Rate limit: 10 scans / 5 min
              </span>
            </div>

            <div style={{ display: 'grid', gap: 10 }}>
              <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-primary)' }}>
                Advanced Security Configuration
              </div>

              <div className="form-field" style={{ marginBottom: 0 }}>
                <label className="form-label" htmlFor="sec-dkim-selector" style={{ fontSize: 12 }}>
                  DKIM Selector (optional)
                </label>
                <input
                  id="sec-dkim-selector"
                  type="text"
                  className="form-input"
                  placeholder="e.g. default, google, selector1 (leave blank to skip)"
                  value={dkimSelector}
                  onChange={(e) => setDkimSelector(e.target.value)}
                  disabled={scanning || isViewer}
                />
              </div>

              <label className="audit-checkbox-row">
                <input
                  type="checkbox"
                  checked={includeAi}
                  onChange={(e) => setIncludeAi(e.target.checked)}
                  disabled={scanning || isViewer}
                />
                <span>Include Gemini AI explanations &amp; priority fixes (sanitized evidence only)</span>
              </label>
            </div>

            <div className="audit-prescan-box">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 12.5 }}>
                <Sparkles size={13} color="var(--accent-primary)" />
                <span>AI Pre-Scan Security Protections</span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                SSRF-protected DNS/IP pinning, redirect revalidation, no cookie values stored, no private-file probing or exploitation. Unchecked items are never counted as Passed.
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
              <span style={{ color: 'var(--text-muted)' }}>Example target:</span>
              {['https://example.com'].map((sample) => (
                <button
                  key={sample}
                  type="button"
                  className="img-studio-preset-pill"
                  onClick={() => setUrlInput(sample)}
                  disabled={isViewer}
                >
                  example.com
                </button>
              ))}
            </div>

            {isViewer && (
              <div className="alert">
                <Lock size={15} />
                <span>Viewer accounts have read-only access and can open past reports but cannot run new scans or delete history.</span>
              </div>
            )}

            {error && (
              <div className="alert alert-error">
                <AlertCircle size={15} />
                <span style={{ overflowWrap: 'anywhere' }}>{error}</span>
              </div>
            )}
            {notice && (
              <div className="alert" style={{ borderColor: 'rgba(22,163,74,0.35)', color: '#15803D' }}>
                <CheckCircle2 size={15} />
                <span>{notice}</span>
              </div>
            )}
          </form>

          {/* RIGHT: Recent Scans & History */}
          <section className="card audit-history-card">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <h2 style={{ fontSize: 15.5, fontWeight: 700, margin: 0 }}>
                Recent Scans &amp; History
              </h2>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '4px 10px', fontSize: 12 }}
                  onClick={() => setShowHistorySearch((v) => !v)}
                >
                  <Search size={12} />
                  <span>Search</span>
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '4px 10px', fontSize: 12 }}
                  onClick={() => setHighRiskOnly((v) => !v)}
                >
                  <Filter size={12} />
                  <span>{highRiskOnly ? 'High/Critical' : 'Filter'}</span>
                </button>
              </div>
            </div>

            {showHistorySearch && (
              <input
                type="text"
                className="form-input"
                placeholder="Search scanned domains..."
                value={historySearch}
                onChange={(e) => setHistorySearch(e.target.value)}
              />
            )}

            <div className="audit-history-stats">
              <div>
                <span>Total Scans</span>
                <strong>{historyStats.total}</strong>
              </div>
              <div>
                <span>Avg. Score</span>
                <strong>{historyStats.avgScore}</strong>
              </div>
              <div>
                <span>Critical / High</span>
                <strong>{historyStats.totalIssues}</strong>
              </div>
            </div>

            {history.length >= 2 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', padding: '8px 10px', borderRadius: 8, background: 'var(--bg-surface-elevated)', border: '1px solid var(--border-subtle)' }}>
                <GitCompare size={14} color="var(--accent-primary)" />
                <select
                  className="select-compact"
                  style={{ flex: 1, minWidth: 120 }}
                  value={compareA}
                  onChange={(e) => setCompareA(e.target.value)}
                  aria-label="Baseline scan"
                >
                  <option value="">Baseline…</option>
                  {history.map((h) => (
                    <option key={h.id} value={h.id}>{h.hostname} ({h.securityScore ?? 'N/A'})</option>
                  ))}
                </select>
                <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>vs</span>
                <select
                  className="select-compact"
                  style={{ flex: 1, minWidth: 120 }}
                  value={compareB}
                  onChange={(e) => setCompareB(e.target.value)}
                  aria-label="Newer scan"
                >
                  <option value="">Newer…</option>
                  {history.map((h) => (
                    <option key={h.id} value={h.id}>{h.hostname} ({h.securityScore ?? 'N/A'})</option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '4px 10px', fontSize: 12 }}
                  disabled={compareBusy || !compareA || !compareB || compareA === compareB}
                  onClick={handleCompare}
                >
                  {compareBusy ? '…' : 'Compare'}
                </button>
              </div>
            )}

            {comparison && (
              <div className="audit-fix-box" style={{ display: 'grid', gap: 6 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5 }}>
                  <strong>{comparison.previous.hostname} → {comparison.current.hostname}</strong>
                  <span>
                    Score Δ:{' '}
                    <strong>
                      {comparison.scoreDelta === null
                        ? 'N/A'
                        : `${comparison.scoreDelta >= 0 ? '+' : ''}${comparison.scoreDelta}`}
                    </strong>
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 12, fontSize: 12, flexWrap: 'wrap' }}>
                  <span className="audit-tag-green">Resolved: {comparison.resolved.length}</span>
                  <span className="audit-tag-red">Introduced: {comparison.introduced.length}</span>
                  <span className="audit-tag-amber">Persisting: {comparison.persisting.length}</span>
                </div>
              </div>
            )}

            <div style={{ display: 'grid', gap: 8 }}>
              {historyLoading ? (
                <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '20px 12px', fontSize: 12.5 }}>
                  <Loader2 size={14} className="spin" /> Loading scan history…
                </div>
              ) : filteredHistory.length === 0 ? (
                <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '28px 12px', fontSize: 12.5 }}>
                  Run your first security audit on the left to see saved reports and risk verdicts here.
                </div>
              ) : (
                filteredHistory.map((item) => {
                  const lvl = RISK_META[item.riskLevel] || RISK_META.inconclusive;
                  return (
                    <div key={item.id} className="audit-history-item">
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 13.5 }}>{item.hostname}</strong>
                          <span className="audit-level-pill" style={{ color: lvl.color, background: lvl.bg }}>
                            {lvl.label}
                          </span>
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                          {formatTimestamp(item.createdAt)} • Score:{' '}
                          <strong style={{ color: scoreColor(item.securityScore) }}>
                            {item.securityScore === null ? 'N/A' : `${item.securityScore}/100`}
                          </strong>{' '}
                          • C/H/M/L: {item.counts?.critical || 0}/{item.counts?.high || 0}/{item.counts?.medium || 0}/{item.counts?.low || 0}
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                        <button
                          type="button"
                          className="btn-ghost"
                          style={{ color: 'var(--accent-primary)', fontSize: 12.5, fontWeight: 600 }}
                          onClick={() => handleOpenScan(item.id)}
                        >
                          View Report &rarr;
                        </button>
                        {!isViewer && (
                          <button
                            type="button"
                            className="btn-ghost"
                            title="Delete scan"
                            aria-label={`Delete scan for ${item.hostname}`}
                            onClick={() => handleDeleteScan(item.id)}
                          >
                            <Trash2 size={14} color="var(--text-muted)" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </section>
        </div>

        {/* Bottom: What We Analyze */}
        <section className="card" style={{ display: 'grid', gap: 12 }}>
          <div style={{ fontSize: 14, fontWeight: 700 }}>What We Analyze</div>
          <div className="audit-analyze-grid">
            {[
              { icon: Lock, title: 'SSL / TLS Certificate', desc: 'HTTPS, expiry, chain validity & hostname match', color: '#8B5CF6' },
              { icon: Shield, title: 'HTTP Security Headers', desc: 'HSTS, CSP, XCTO, XFO, Referrer & Permissions', color: '#2563EB' },
              { icon: Globe, title: 'DNS & Email Auth', desc: 'A/AAAA, MX, NS, TXT, SPF, DMARC & optional DKIM', color: '#0EA5E9' },
              { icon: Server, title: 'Cookies, Mixed & WP', desc: 'Cookie flags, HTTP assets & public WP signals', color: '#16A34A' },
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
      </div>
    </div>
  );
}
