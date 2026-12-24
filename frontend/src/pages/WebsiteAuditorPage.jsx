import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Accessibility,
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Filter,
  Loader2,
  RefreshCw,
  Search,
  Share2,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Zap,
} from 'lucide-react';
import MarkdownRenderer from '../components/MarkdownRenderer.jsx';
import { api } from '../services/api.js';

const HISTORY_STORAGE_KEY = 'gnanesh_ai_website_audit_history_v1';

const SEVERITY_STYLES = {
  high: { color: '#DC2626', bg: 'rgba(239, 68, 68, 0.12)', label: 'Critical' },
  medium: { color: '#D97706', bg: 'rgba(245, 158, 11, 0.12)', label: 'Warning' },
  low: { color: '#2563EB', bg: 'rgba(59, 130, 246, 0.12)', label: 'Notice' },
  info: { color: '#64748B', bg: 'rgba(100, 116, 139, 0.12)', label: 'Info' },
};

function scoreColor(score) {
  if (score >= 85) return '#16A34A';
  if (score >= 65) return '#D97706';
  return '#DC2626';
}

function getWebsiteLevel(score) {
  if (score >= 90) {
    return {
      label: 'Excellent Level',
      badge: 'Top Performing Website',
      summary: 'Your website is in great shape with strong SEO, performance, and accessibility.',
      color: '#16A34A',
      bg: 'rgba(22, 163, 74, 0.12)',
    };
  }
  if (score >= 75) {
    return {
      label: 'Good Level',
      badge: 'Well Optimized',
      summary: 'Your website is performing well overall. Fixing a few remaining items will make it top-tier.',
      color: '#2563EB',
      bg: 'rgba(37, 99, 235, 0.12)',
    };
  }
  if (score >= 55) {
    return {
      label: 'Moderate Level',
      badge: 'Average — Needs Tuning',
      summary: 'Your website is functional at a basic level, but key SEO or performance fixes are recommended.',
      color: '#D97706',
      bg: 'rgba(217, 119, 6, 0.12)',
    };
  }
  return {
    label: 'Needs Improvement',
    badge: 'Low Health Level',
    summary: 'Several critical issues were found. Resolving the high-priority items below is recommended.',
    color: '#DC2626',
    bg: 'rgba(220, 38, 38, 0.12)',
  };
}

function safeHttpHref(rawUrl) {
  try {
    const p = new URL(rawUrl);
    return p.protocol === 'http:' || p.protocol === 'https:' ? p.href : null;
  } catch {
    return null;
  }
}

function extractDomain(rawUrl) {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return rawUrl || 'Website';
  }
}

function loadAuditHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export default function WebsiteAuditorPage() {
  const [url, setUrl] = useState('');
  const [includeAi, setIncludeAi] = useState(true);
  const [checkVitals, setCheckVitals] = useState(true);
  const [deepSeo, setDeepSeo] = useState(false);
  const [maxPages, setMaxPages] = useState(20);
  const [userAgent, setUserAgent] = useState('GnaneshAI Crawler (Mobile/Desktop)');
  const [auditScope, setAuditScope] = useState('domain'); // 'domain' | 'single'

  const [loading, setLoading] = useState(false);
  const [auditProgress, setAuditProgress] = useState('');
  const [error, setError] = useState('');
  const mountedRef = useRef(true);
  const pollRunRef = useRef(0);
  const [data, setData] = useState(null);
  const [history, setHistory] = useState(loadAuditHistory);
  const [historySearch, setHistorySearch] = useState('');
  const [showHistorySearch, setShowHistorySearch] = useState(false);
  const [minScoreFilter, setMinScoreFilter] = useState(0);

  // Report view states
  const [reportTab, setReportTab] = useState('all'); // 'all' | 'high' | 'medium' | 'passed' | 'ai'
  const [selectedPageUrl, setSelectedPageUrl] = useState('all');
  const [resolvedIds, setResolvedIds] = useState(() => new Set());
  const [copiedId, setCopiedId] = useState('');
  const [sharedCopied, setSharedCopied] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(history.slice(0, 15)));
    } catch {
      // ignore quota errors
    }
  }, [history]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pollRunRef.current += 1;
    };
  }, []);

  const executeAudit = async (targetUrlOverride = '') => {
    const trimmed = (targetUrlOverride || url).trim();
    if (!trimmed || loading) return;
    const runToken = ++pollRunRef.current;
    setLoading(true);
    setAuditProgress('Starting audit…');
    setError('');
    setReportTab('all');
    setSelectedPageUrl('all');
    setResolvedIds(new Set());

    const effectiveMode = auditScope === 'single' ? 'page' : 'site';
    const effectiveMaxPages = effectiveMode === 'page' ? 1 : maxPages;
    const auditPayload = {
      url: trimmed,
      includeAi,
      mode: effectiveMode,
      maxPages: effectiveMaxPages,
    };
    try {
      let startRes;
      try {
        startRes = await api.tools.startWebsiteAudit(auditPayload);
      } catch (startErr) {
        if (startErr?.status === 404) {
          setAuditProgress('Running audit…');
          startRes = { result: await api.tools.auditWebsite(auditPayload, { timeoutMs: 90000 }) };
        } else {
          throw startErr;
        }
      }

      if (!mountedRef.current || pollRunRef.current !== runToken) return;
      if (startRes?.progress?.message) {
        setAuditProgress(startRes.progress.message);
      }

      const jobId = startRes?.jobId;
      let res = startRes?.result || null;
      if (!res && jobId) {
        const pollStartedAt = Date.now();
        const MAX_POLL_MS = 3 * 60 * 1000;
        while (mountedRef.current && pollRunRef.current === runToken) {
          if (Date.now() - pollStartedAt > MAX_POLL_MS) {
            throw new Error('Website audit took longer than expected. Please try a smaller page limit.');
          }
          await new Promise((r) => setTimeout(r, 1500));
          if (!mountedRef.current || pollRunRef.current !== runToken) return;
          let statusRes;
          try {
            statusRes = await api.tools.getWebsiteAuditStatus(jobId);
          } catch (pollErr) {
            if (pollErr?.status === 404 || pollErr?.code === 'AUDIT_JOB_NOT_FOUND') {
              throw new Error(
                'The audit job expired or the server restarted while crawling. Please click Run Audit again.'
              );
            }
            throw pollErr;
          }
          if (!mountedRef.current || pollRunRef.current !== runToken) return;
          if (statusRes?.progress?.message) {
            setAuditProgress(statusRes.progress.message);
          }
          if (statusRes?.status === 'completed') {
            res = statusRes.result;
            break;
          }
          if (statusRes?.status === 'failed') {
            throw new Error(statusRes.error || 'Failed to audit website.');
          }
        }
      }

      if (!res || !mountedRef.current || pollRunRef.current !== runToken) return;
      setData(res);
      if (res?.audit) {
        const entry = {
          id: `audit-${Date.now()}`,
          domain: extractDomain(res.audit.url),
          url: res.audit.url,
          score: res.audit.scores?.overall ?? 0,
          pagesCount: res.audit.pages?.length || 1,
          auditedAt: res.audit.auditedAt || new Date().toISOString(),
          resolvedCount: 0,
          payload: res,
        };
        setHistory((prev) => [entry, ...prev.filter((h) => h.url !== entry.url)].slice(0, 15));
      }
    } catch (err) {
      if (mountedRef.current && pollRunRef.current === runToken) {
        setError(err.message || 'Failed to audit website.');
      }
    } finally {
      if (mountedRef.current && pollRunRef.current === runToken) {
        setLoading(false);
        setAuditProgress('');
      }
    }
  };

  const handleAudit = async (e) => {
    e.preventDefault();
    await executeAudit();
  };

  const audit = data?.audit;

  const issueCounts = useMemo(() => {
    const issues = audit?.issues || [];
    return {
      all: issues.length,
      high: issues.filter((i) => i.severity === 'high').length,
      medium: issues.filter((i) => i.severity === 'medium').length,
      low: issues.filter((i) => i.severity === 'low' || i.severity === 'info').length,
      passed: audit?.completedChecks?.length || 0,
    };
  }, [audit]);

  const filteredIssues = useMemo(() => {
    const issues = audit?.issues || [];
    return issues.filter((i) => {
      const pageOk = selectedPageUrl === 'all' || i.pageUrl === selectedPageUrl;
      if (!pageOk) return false;
      if (reportTab === 'high') return i.severity === 'high';
      if (reportTab === 'medium') return i.severity === 'medium';
      return true;
    });
  }, [audit, selectedPageUrl, reportTab]);

  const avgResponseMs = useMemo(() => {
    const pages = audit?.pages || [];
    if (pages.length === 0) return 0;
    const sum = pages.reduce((acc, p) => acc + (Number(p.metrics?.responseTimeMs) || 0), 0);
    return Math.round(sum / pages.length);
  }, [audit]);

  const filteredHistory = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    return history.filter((h) => {
      const matchQuery = !q || h.domain.toLowerCase().includes(q) || h.url.toLowerCase().includes(q);
      const matchScore = (h.score ?? 0) >= minScoreFilter;
      return matchQuery && matchScore;
    });
  }, [history, historySearch, minScoreFilter]);

  const historyStats = useMemo(() => {
    if (history.length === 0) {
      return { total: 0, avgScore: '—', totalResolved: 0 };
    }
    const avg = Math.round(history.reduce((s, h) => s + (h.score || 0), 0) / history.length);
    const resolved = history.reduce((s, h) => s + (h.resolvedCount || 0), 0);
    return { total: history.length, avgScore: `${avg}%`, totalResolved: resolved };
  }, [history]);

  const handleToggleResolved = (issueKey) => {
    setResolvedIds((prev) => {
      const next = new Set(prev);
      if (next.has(issueKey)) next.delete(issueKey);
      else next.add(issueKey);
      if (audit?.url) {
        setHistory((hist) =>
          hist.map((h) => (h.url === audit.url ? { ...h, resolvedCount: next.size } : h))
        );
      }
      return next;
    });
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

  const handleExportReport = () => {
    if (!audit) return;
    const level = getWebsiteLevel(audit.scores.overall);
    const lines = [
      `# Website Audit Report: ${extractDomain(audit.url)}`,
      `URL: ${audit.url}`,
      `Audited: ${new Date(audit.auditedAt).toLocaleString()}`,
      `Website Level: ${level.label} (${audit.scores.overall}/100) — ${level.summary}`,
      `Scores: SEO ${audit.scores.seo}/100 | Performance ${audit.scores.performance}/100 | Accessibility ${audit.scores.accessibility}/100 | Mobile ${audit.scores.mobile}/100`,
      '',
      `## Issues (${audit.issues?.length || 0})`,
      ...(audit.issues || []).map(
        (i) => `- [${(i.severity || 'info').toUpperCase()}] (${i.category}) ${i.title}: ${i.detail} | Fix: ${i.recommendation}`
      ),
      '',
      data?.aiSuggestions ? `## AI Recommendations\n${data.aiSuggestions}` : '',
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `audit-${extractDomain(audit.url)}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleShareReport = async () => {
    if (!audit) return;
    const level = getWebsiteLevel(audit.scores.overall);
    const summary = `Gnanesh AI Audit — ${extractDomain(audit.url)}: ${audit.scores.overall}/100 (${level.label}) | SEO ${audit.scores.seo}, Perf ${audit.scores.performance}, A11y ${audit.scores.accessibility}, Mobile ${audit.scores.mobile}`;
    try {
      await navigator.clipboard.writeText(summary);
      setSharedCopied(true);
      setTimeout(() => setSharedCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  // =========================================================================
  // VIEW 2: AUDIT REPORT / RESULT VIEW
  // =========================================================================
  if (audit) {
    const overall = audit.scores?.overall ?? 0;
    const level = getWebsiteLevel(overall);
    const ringRadius = 32;
    const ringCircumference = 2 * Math.PI * ringRadius;
    const ringOffset = ringCircumference - (overall / 100) * ringCircumference;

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
                onClick={() => setData(null)}
              >
                <ArrowLeft size={14} />
                <span>Back to Audits</span>
              </button>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <h2 style={{ fontSize: 18, fontWeight: 700, margin: 0 }}>
                    Website Auditor / Audit Report: {extractDomain(audit.url)}
                  </h2>
                  <span
                    className="audit-level-pill"
                    style={{ color: level.color, background: level.bg }}
                  >
                    {level.label}
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12, color: 'var(--text-secondary)', marginTop: 4, flexWrap: 'wrap' }}>
                  <span>Last Crawled: {new Date(audit.auditedAt).toLocaleString()}</span>
                  <span>•</span>
                  <span>{audit.pages?.length || 1} Pages Scanned</span>
                  <span>•</span>
                  <span className="audit-status-chip">Crawl Status: Completed</span>
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn-secondary" onClick={handleExportReport}>
                <Download size={14} />
                <span>Export Report</span>
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={loading}
                onClick={() => executeAudit(audit.url)}
              >
                {loading ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
                <span>Re-Run Audit</span>
              </button>
              <button type="button" className="btn-secondary" onClick={handleShareReport}>
                {sharedCopied ? <Check size={14} color="#16A34A" /> : <Share2 size={14} />}
                <span>{sharedCopied ? 'Summary Copied' : 'Share Report'}</span>
              </button>
            </div>
          </header>

          {/* 5 Score Cards + Overall Level Ring */}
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
                    stroke={level.color}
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
                  Overall Health Score
                </div>
                <div style={{ fontSize: 28, fontWeight: 700, lineHeight: 1.15 }}>
                  <span style={{ color: level.color }}>{overall}</span>
                  <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>/100</span>
                </div>
                <div style={{ fontSize: 12, fontWeight: 600, color: level.color, marginTop: 2 }}>
                  {level.label} • {level.badge}
                </div>
              </div>
            </div>

            {[
              { title: 'SEO Score', value: audit.scores.seo, desc: 'Meta tags, headings & indexing', icon: Search },
              { title: 'Performance', value: audit.scores.performance, desc: `Avg response ${avgResponseMs || '—'} ms`, icon: Zap },
              { title: 'Accessibility', value: audit.scores.accessibility, desc: 'Alt text, labels & semantics', icon: Accessibility },
              { title: 'Mobile', value: audit.scores.mobile, desc: 'Viewport & responsive readiness', icon: Smartphone },
            ].map((card) => {
              const Icon = card.icon;
              return (
                <div key={card.title} className="card audit-metric-card">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5, fontWeight: 600 }}>
                    <Icon size={14} color={scoreColor(card.value)} />
                    <span>{card.title}</span>
                  </div>
                  <div style={{ fontSize: 26, fontWeight: 700, marginTop: 6 }}>
                    <span style={{ color: scoreColor(card.value) }}>{card.value}</span>
                    <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>/100</span>
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                    {card.desc}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Website Level Verdict + Summary Bar */}
          <div className="card audit-verdict-bar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span className="audit-level-pill" style={{ color: level.color, background: level.bg }}>
                Website Verdict: {level.label}
              </span>
              <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{level.summary}</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', fontSize: 12.5 }}>
              <span>
                Critical Errors: <strong>{issueCounts.high}</strong>{' '}
                {issueCounts.high > 0 && <span className="audit-tag-red">Fix Now</span>}
              </span>
              <span>
                Warnings: <strong>{issueCounts.medium}</strong>{' '}
                {issueCounts.medium > 0 && <span className="audit-tag-amber">Needs Attention</span>}
              </span>
              <span>
                Passed Audits: <strong>{issueCounts.passed}</strong>{' '}
                <span className="audit-tag-green">Healthy</span>
              </span>
            </div>
          </div>

          {/* Two-Column Report Body */}
          <div className="audit-report-grid">
            {/* LEFT: Issues & Checks Tabs */}
            <div className="card" style={{ padding: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
              <nav className="doc-studio-tabs">
                {[
                  { id: 'all', label: `All Issues (${issueCounts.all})` },
                  { id: 'high', label: `Critical (${issueCounts.high})` },
                  { id: 'medium', label: `Warnings (${issueCounts.medium})` },
                  { id: 'passed', label: `Passed (${issueCounts.passed})` },
                  ...(data?.aiSuggestions ? [{ id: 'ai', label: 'AI Explanations & Fixes' }] : []),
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
                {selectedPageUrl !== 'all' && (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12.5, padding: '6px 10px', borderRadius: 6, background: 'var(--bg-surface-elevated)' }}>
                    <span>Filtering issues for: <strong>{selectedPageUrl}</strong></span>
                    <button type="button" className="btn-ghost" style={{ fontSize: 12 }} onClick={() => setSelectedPageUrl('all')}>
                      Show All Pages
                    </button>
                  </div>
                )}

                {reportTab === 'passed' ? (
                  <div style={{ display: 'grid', gap: 10 }}>
                    {(audit.completedChecks || []).map((c, idx) => (
                      <div key={idx} className="audit-issue-card">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#16A34A', fontWeight: 600, fontSize: 13 }}>
                          <CheckCircle2 size={15} />
                          <span>{c}</span>
                        </div>
                      </div>
                    ))}
                    {audit.unavailableChecks?.length > 0 && (
                      <div style={{ marginTop: 8 }}>
                        <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 6 }}>
                          Unavailable / Skipped Checks
                        </div>
                        {audit.unavailableChecks.map((u, idx) => (
                          <div key={idx} style={{ fontSize: 12, color: 'var(--text-muted)', padding: '4px 0' }}>
                            • {u}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ) : reportTab === 'ai' ? (
                  <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                    <MarkdownRenderer content={data.aiSuggestions || ''} />
                  </div>
                ) : filteredIssues.length === 0 ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#16A34A', padding: 16 }}>
                    <CheckCircle2 size={18} />
                    <span>No issues detected for this filter!</span>
                  </div>
                ) : (
                  filteredIssues.map((issue) => {
                    const sev = SEVERITY_STYLES[issue.severity] || SEVERITY_STYLES.info;
                    const issueKey = `${issue.pageUrl}-${issue.id}`;
                    const isResolved = resolvedIds.has(issueKey);
                    return (
                      <div
                        key={issueKey}
                        className={`audit-issue-card ${isResolved ? 'resolved' : ''}`}
                      >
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
                              {issue.category}
                            </span>
                            <strong style={{ fontSize: 13.5 }}>{issue.title}</strong>
                          </div>
                          {isResolved && (
                            <span style={{ fontSize: 11.5, color: '#16A34A', fontWeight: 600 }}>
                              Resolved
                            </span>
                          )}
                        </div>

                        {issue.pageUrl && (
                          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', overflowWrap: 'anywhere' }}>
                            Page: {issue.pageUrl}
                          </div>
                        )}
                        <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>{issue.detail}</div>

                        {issue.recommendation && (
                          <div className="audit-fix-box">
                            <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--accent-primary)', marginBottom: 4 }}>
                              Suggested Fix
                            </div>
                            <div style={{ fontSize: 12.5, color: 'var(--text-primary)' }}>
                              {issue.recommendation}
                            </div>
                            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                              <button
                                type="button"
                                className="btn-secondary"
                                style={{ padding: '4px 9px', fontSize: 11.5 }}
                                onClick={() => handleCopyText(issueKey, issue.recommendation)}
                              >
                                {copiedId === issueKey ? <Check size={12} color="#16A34A" /> : <Copy size={12} />}
                                <span>{copiedId === issueKey ? 'Copied' : 'Copy Fix'}</span>
                              </button>
                              <button
                                type="button"
                                className="btn-secondary"
                                style={{ padding: '4px 9px', fontSize: 11.5 }}
                                onClick={() => handleToggleResolved(issueKey)}
                              >
                                <CheckCircle2 size={12} />
                                <span>{isResolved ? 'Reopen' : 'Mark Resolved'}</span>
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

            {/* RIGHT: AI Summary, Pages Scanned, Metrics */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
              {(data?.aiSuggestions || data?.aiNote) && (
                <section className="card" style={{ display: 'grid', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 13.5 }}>
                    <Sparkles size={15} color="var(--accent-primary)" />
                    <span>AI Executive Summary &amp; Recommendations</span>
                  </div>
                  {data.aiNote && <div className="alert alert-error">{data.aiNote}</div>}
                  {data.aiSuggestions && (
                    <div style={{ fontSize: 12.5, maxHeight: 280, overflowY: 'auto', overflowWrap: 'anywhere' }}>
                      <MarkdownRenderer content={data.aiSuggestions} />
                    </div>
                  )}
                </section>
              )}

              {Array.isArray(audit.pages) && audit.pages.length > 0 && (
                <section className="card" style={{ display: 'grid', gap: 8 }}>
                  <div style={{ fontWeight: 600, fontSize: 13.5 }}>
                    Pages Scanned ({audit.pages.length})
                  </div>
                  <div style={{ display: 'grid', gap: 6, maxHeight: 280, overflowY: 'auto' }}>
                    {audit.pages.map((p) => {
                      const isSel = selectedPageUrl === p.url;
                      return (
                        <button
                          key={p.url}
                          type="button"
                          className={`audit-page-row ${isSel ? 'active' : ''}`}
                          onClick={() => setSelectedPageUrl(isSel ? 'all' : p.url)}
                        >
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 }}>
                            {p.url}
                          </span>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                            <strong style={{ fontSize: 12, color: scoreColor(p.scores.overall) }}>
                              {p.scores.overall}/100
                            </strong>
                            <span className={p.issues.length === 0 ? 'audit-tag-green' : 'audit-tag-red'}>
                              {p.issues.length === 0 ? 'Passed' : `${p.issues.length} Issues`}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              {audit.crawlSummary && (
                <section className="card" style={{ display: 'grid', gap: 8 }}>
                  <div style={{ fontWeight: 600, fontSize: 13.5 }}>Crawl &amp; Metrics Breakdown</div>
                  <div className="audit-metrics-mini-grid">
                    <div>
                      <span>Avg Response</span>
                      <strong>{avgResponseMs} ms</strong>
                    </div>
                    <div>
                      <span>Crawled</span>
                      <strong>{audit.crawlSummary.crawledCount}</strong>
                    </div>
                    <div>
                      <span>Sitemap</span>
                      <strong>{audit.crawlSummary.sitemapStatus || (audit.crawlSummary.sitemapFound ? 'Found' : 'None')}</strong>
                    </div>
                    <div>
                      <span>robots.txt</span>
                      <strong>{audit.crawlSummary.robotsStatus || (audit.crawlSummary.robotsTxtRespected ? 'Respected' : 'None')}</strong>
                    </div>
                  </div>
                </section>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // =========================================================================
  // VIEW 1: START A NEW WEBSITE AUDIT + RECENT AUDITS & HISTORY
  // =========================================================================
  return (
    <div className="page-scroll">
      <div className="audit-shell">
        <header style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div
            className="feature-icon-badge"
            style={{ background: 'linear-gradient(135deg, #6366F1, #8B5CF6)' }}
          >
            <ShieldCheck size={20} color="#FFFFFF" />
          </div>
          <div>
            <h1 className="card-title" style={{ fontSize: 19, marginBottom: 2 }}>
              Website Auditor
            </h1>
            <p style={{ color: 'var(--text-secondary)', fontSize: 13, margin: 0 }}>
              Root domain URLs run a website-wide crawl (up to {auditScope === 'single' ? 1 : maxPages} pages), respecting robots.txt and sitemap.xml. Specific page URLs audit only that exact page.
            </p>
          </div>
        </header>

        <div className="audit-start-grid">
          {/* LEFT: Start a New Website Audit */}
          <form className="card audit-start-card" onSubmit={handleAudit}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <h2 style={{ fontSize: 15.5, fontWeight: 700, margin: 0 }}>
                Start a New Website Audit
              </h2>
              <span className="feature-pill">
                <Sparkles size={12} /> AI-Powered
              </span>
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="audit-url">
                Website or Page URL
              </label>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <input
                  id="audit-url"
                  type="url"
                  className="form-input"
                  style={{ flex: 1, minWidth: 220 }}
                  placeholder="https://example.com or https://example.com/about"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  required
                />
                <button type="submit" className="btn-primary" disabled={loading || !url.trim()}>
                  {loading ? <Loader2 size={15} className="spin" /> : <Search size={15} />}
                  <span>{loading ? auditProgress || 'Auditing…' : 'Run Audit'}</span>
                </button>
              </div>
              <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                or sample https://example.com
              </span>
            </div>

            <div style={{ display: 'grid', gap: 10 }}>
              <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-primary)' }}>
                Advanced Audit Configuration
              </div>

              <label className="audit-checkbox-row">
                <input
                  type="checkbox"
                  checked={includeAi}
                  onChange={(e) => setIncludeAi(e.target.checked)}
                />
                <span>Include AI-powered explanations &amp; suggested fixes</span>
              </label>

              <label className="audit-checkbox-row">
                <input
                  type="checkbox"
                  checked={checkVitals}
                  onChange={(e) => setCheckVitals(e.target.checked)}
                />
                <span>Check Core Web Vitals &amp; mobile responsiveness</span>
              </label>

              <label className="audit-checkbox-row">
                <input
                  type="checkbox"
                  checked={deepSeo}
                  onChange={(e) => setDeepSeo(e.target.checked)}
                />
                <span>Deep SEO &amp; Metadata Analysis</span>
              </label>

              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
                <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>Crawl Limit:</span>
                <select
                  className="select-compact"
                  value={maxPages}
                  onChange={(e) => setMaxPages(Number(e.target.value))}
                  disabled={auditScope === 'single'}
                  aria-label="Max crawl pages"
                >
                  <option value={5}>Up to 5 pages</option>
                  <option value={10}>Up to 10 pages</option>
                  <option value={20}>Up to 20 pages</option>
                  <option value={25}>Up to 25 pages</option>
                </select>
                {[5, 20, 25].map((n) => (
                  <button
                    key={n}
                    type="button"
                    className={`img-studio-preset-pill ${maxPages === n && auditScope !== 'single' ? 'active' : ''}`}
                    onClick={() => {
                      setAuditScope('domain');
                      setMaxPages(n);
                    }}
                  >
                    {n} pages
                  </button>
                ))}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>User-Agent:</span>
                <select
                  className="select-compact"
                  value={userAgent}
                  onChange={(e) => setUserAgent(e.target.value)}
                >
                  <option value="GnaneshAI Crawler (Mobile/Desktop)">
                    GnaneshAI Crawler (Mobile/Desktop)
                  </option>
                  <option value="Googlebot (Desktop)">Googlebot (Desktop)</option>
                  <option value="Mobile Crawler">Mobile Crawler</option>
                </select>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', fontSize: 12.5 }}>
                <span style={{ color: 'var(--text-secondary)' }}>Audit Scope:</span>
                <label className="audit-checkbox-row">
                  <input
                    type="radio"
                    name="audit-scope"
                    checked={auditScope === 'domain'}
                    onChange={() => setAuditScope('domain')}
                  />
                  <span>Full Domain Crawl</span>
                </label>
                <label className="audit-checkbox-row">
                  <input
                    type="radio"
                    name="audit-scope"
                    checked={auditScope === 'single'}
                    onChange={() => setAuditScope('single')}
                  />
                  <span>Single Page Only</span>
                </label>
              </div>
            </div>

            <div className="audit-prescan-box">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 12.5 }}>
                <Sparkles size={13} color="var(--accent-primary)" />
                <span>AI Pre-Scan Insights</span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                Checks: SEO, Performance, Accessibility, Mobile Readiness &amp; Security Headers.
                Output includes an overall Website Health Level verdict.
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
              <span style={{ color: 'var(--text-muted)' }}>Try auditing:</span>
              {['https://gnanesh-ai.pages.dev', 'https://example.com'].map((sample) => (
                <button
                  key={sample}
                  type="button"
                  className="img-studio-preset-pill"
                  onClick={() => setUrl(sample)}
                >
                  {extractDomain(sample)}
                </button>
              ))}
            </div>

            {error && (
              <div className="alert alert-error">
                <AlertCircle size={15} />
                <span style={{ overflowWrap: 'anywhere' }}>{error}</span>
              </div>
            )}
          </form>

          {/* RIGHT: Recent Audits & History */}
          <section className="card audit-history-card">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <h2 style={{ fontSize: 15.5, fontWeight: 700, margin: 0 }}>
                Recent Audits &amp; History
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
                  onClick={() => setMinScoreFilter((v) => (v === 0 ? 75 : 0))}
                >
                  <Filter size={12} />
                  <span>{minScoreFilter > 0 ? 'Score ≥75' : 'Filter'}</span>
                </button>
              </div>
            </div>

            {showHistorySearch && (
              <input
                type="text"
                className="form-input"
                placeholder="Search audited domains..."
                value={historySearch}
                onChange={(e) => setHistorySearch(e.target.value)}
              />
            )}

            <div className="audit-history-stats">
              <div>
                <span>Total Audits</span>
                <strong>{historyStats.total}</strong>
              </div>
              <div>
                <span>Avg. Health Score</span>
                <strong>{historyStats.avgScore}</strong>
              </div>
              <div>
                <span>Issues Resolved</span>
                <strong>{historyStats.totalResolved}</strong>
              </div>
            </div>

            <div style={{ display: 'grid', gap: 8 }}>
              {filteredHistory.length === 0 ? (
                <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '28px 12px', fontSize: 12.5 }}>
                  Run your first website audit on the left to see saved reports and health levels here.
                </div>
              ) : (
                filteredHistory.map((item) => {
                  const lvl = getWebsiteLevel(item.score);
                  return (
                    <div key={item.id} className="audit-history-item">
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 13.5 }}>{item.domain}</strong>
                          <span className="audit-level-pill" style={{ color: lvl.color, background: lvl.bg }}>
                            {lvl.label}
                          </span>
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                          {new Date(item.auditedAt).toLocaleString()} • Score:{' '}
                          <strong style={{ color: scoreColor(item.score) }}>{item.score}/100</strong> •{' '}
                          {item.pagesCount} page{item.pagesCount === 1 ? '' : 's'} crawled
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn-ghost"
                        style={{ color: 'var(--accent-primary)', fontSize: 12.5, fontWeight: 600 }}
                        onClick={() => {
                          if (item.payload) {
                            setData(item.payload);
                            setReportTab('all');
                            setSelectedPageUrl('all');
                          } else {
                            setUrl(item.url);
                            executeAudit(item.url);
                          }
                        }}
                      >
                        View Full Report &rarr;
                      </button>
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
              { icon: Zap, title: 'Performance', desc: 'Speed, response time, images, asset size', color: '#8B5CF6' },
              { icon: Search, title: 'SEO & Metadata', desc: 'Meta tags, headings, indexing, sitemap', color: '#2563EB' },
              { icon: Accessibility, title: 'Accessibility', desc: 'WCAG checks, alt text, aria-labels', color: '#0EA5E9' },
              { icon: ShieldCheck, title: 'Mobile & Security', desc: 'Viewport, HTTPS, security headers', color: '#16A34A' },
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
