import React, { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  Globe,
  Loader2,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import MarkdownRenderer from '../components/MarkdownRenderer.jsx';
import { api } from '../services/api.js';

const SEVERITY_STYLES = {
  high: { color: '#FCA5A5', bg: 'rgba(239, 68, 68, 0.14)', label: 'High' },
  medium: { color: '#FCD34D', bg: 'rgba(245, 158, 11, 0.14)', label: 'Medium' },
  low: { color: '#93C5FD', bg: 'rgba(59, 130, 246, 0.14)', label: 'Low' },
  info: { color: '#A1A6B5', bg: 'rgba(255, 255, 255, 0.06)', label: 'Info' },
};

function scoreColor(score) {
  if (score >= 85) return 'var(--success)';
  if (score >= 60) return 'var(--warning)';
  return 'var(--error)';
}

function safeHttpHref(rawUrl) {
  try {
    const p = new URL(rawUrl);
    return p.protocol === 'http:' || p.protocol === 'https:' ? p.href : null;
  } catch {
    return null;
  }
}

export default function WebsiteAuditorPage() {
  const [url, setUrl] = useState('');
  const [includeAi, setIncludeAi] = useState(true);
  const [maxPages, setMaxPages] = useState(20);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [data, setData] = useState(null);
  const [activeCategory, setActiveCategory] = useState('all');
  const [selectedPageUrl, setSelectedPageUrl] = useState('all');

  const handleAudit = async (e) => {
    e.preventDefault();
    const trimmed = url.trim();
    if (!trimmed || loading) return;
    setLoading(true);
    setError('');
    setData(null);
    setActiveCategory('all');
    setSelectedPageUrl('all');
    try {
      const res = await api.tools.auditWebsite({ url: trimmed, includeAi, maxPages });
      setData(res);
    } catch (err) {
      setError(err.message || 'Failed to audit website.');
    } finally {
      setLoading(false);
    }
  };

  const audit = data?.audit;
  const filteredIssues =
    audit?.issues?.filter((i) => {
      const catOk = activeCategory === 'all' || i.category === activeCategory;
      const pageOk = selectedPageUrl === 'all' || i.pageUrl === selectedPageUrl;
      return catOk && pageOk;
    }) || [];

  return (
    <div className="page-scroll">
      <div className="page-container" style={{ maxWidth: 980, minWidth: 0 }}>
        <div>
          <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>Website Auditor</h2>
          <p style={{ color: 'var(--text-secondary)', fontSize: 13.5 }}>
            Root domain URLs run a website-wide crawl (up to {maxPages} pages, respecting
            robots.txt and sitemap.xml). Specific page URLs audit only that exact page.
          </p>
        </div>

        <form className="card form-grid" onSubmit={handleAudit}>
          <div className="form-field">
            <label className="form-label" htmlFor="audit-url">
              Website or Page URL
            </label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                id="audit-url"
                type="url"
                className="form-input"
                style={{ flex: 1, minWidth: 200 }}
                placeholder="https://example.com or https://example.com/about"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                required
              />
              <button type="submit" className="btn-primary" disabled={loading || !url.trim()}>
                {loading ? <Loader2 size={15} className="spin" /> : <Globe size={15} />}
                <span>{loading ? 'Auditing...' : 'Run Audit'}</span>
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--text-secondary)', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={includeAi}
                onChange={(e) => setIncludeAi(e.target.checked)}
              />
              <span>Include AI-powered explanations &amp; suggested fixes</span>
            </label>

            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
              <span style={{ color: 'var(--text-secondary)' }}>Crawl limit:</span>
              <select
                className="select-compact"
                value={maxPages}
                onChange={(e) => setMaxPages(Number(e.target.value))}
                aria-label="Max crawl pages"
              >
                <option value={10}>Up to 10 pages</option>
                <option value={20}>Up to 20 pages</option>
                <option value={25}>Up to 25 pages</option>
              </select>
            </div>
          </div>
        </form>

        {error && (
          <div className="alert alert-error">
            <AlertCircle size={15} />
            <span style={{ overflowWrap: 'anywhere' }}>{error}</span>
          </div>
        )}

        {audit && (
          <>
            {/* Mode & Crawl Summary Banner */}
            <div className="card" style={{ display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
                  <span
                    style={{
                      fontSize: 11.5,
                      fontWeight: 600,
                      padding: '3px 8px',
                      borderRadius: 4,
                      background: 'var(--accent-muted)',
                      color: 'var(--accent-primary)',
                    }}
                  >
                    {audit.mode === 'site' ? 'Website-Wide Crawl' : 'Individual Page Audit'}
                  </span>
                  {safeHttpHref(audit.url) && (
                    <a
                      href={safeHttpHref(audit.url)}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{
                        fontSize: 12.5,
                        color: 'var(--accent-secondary)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        overflowWrap: 'anywhere',
                      }}
                    >
                      <span>{audit.url}</span>
                      <ExternalLink size={12} style={{ flexShrink: 0 }} />
                    </a>
                  )}
                </div>
                <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  Audited {new Date(audit.auditedAt).toLocaleString()}
                </span>
              </div>

              {audit.crawlSummary && (
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(135px, 1fr))',
                    gap: 8,
                    fontSize: 12.5,
                    color: 'var(--text-secondary)',
                  }}
                >
                  {typeof audit.crawlSummary.discoveredCount === 'number' && (
                    <div>Discovered: <strong>{audit.crawlSummary.discoveredCount}</strong></div>
                  )}
                  <div>Crawled: <strong style={{ color: 'var(--text-primary)' }}>{audit.crawlSummary.crawledCount}</strong></div>
                  {typeof audit.crawlSummary.blockedCount === 'number' && (
                    <div>Blocked (403/429): <strong>{audit.crawlSummary.blockedCount}</strong></div>
                  )}
                  <div>Failed: <strong>{audit.crawlSummary.failedCount}</strong></div>
                  <div>Skipped: <strong>{audit.crawlSummary.skippedCount}</strong></div>
                  <div>Remaining: <strong>{audit.crawlSummary.remainingQueuedCount}</strong></div>
                  <div>Sitemap: <strong>{audit.crawlSummary.sitemapStatus || (audit.crawlSummary.sitemapFound ? 'Found' : 'None')}</strong></div>
                  <div>robots.txt: <strong>{audit.crawlSummary.robotsStatus || (audit.crawlSummary.robotsTxtRespected ? 'Respected' : 'None')}</strong></div>
                </div>
              )}

              {audit.crawlSummary?.partialCrawl && (
                <div style={{ fontSize: 12, color: 'var(--warning)' }}>
                  Note: Partial crawl — {audit.crawlSummary.crawledCount} page(s) audited
                  {audit.crawlSummary.blockedCount > 0 ? `, ${audit.crawlSummary.blockedCount} blocked (403/429)` : ''}
                  {audit.crawlSummary.failedCount > 0 ? `, ${audit.crawlSummary.failedCount} failed` : ''}
                  {audit.crawlSummary.remainingQueuedCount > 0
                    ? `, ${audit.crawlSummary.remainingQueuedCount} remaining at ${audit.crawlSummary.maxPages}-page limit`
                    : ''}.
                </div>
              )}
            </div>

            {/* Score Summary Cards */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
                gap: 12,
              }}
            >
              {[
                { label: audit.mode === 'site' ? 'Overall Website' : 'Overall Score', value: audit.scores.overall },
                { label: 'SEO', value: audit.scores.seo },
                { label: 'Accessibility', value: audit.scores.accessibility },
                { label: 'Mobile', value: audit.scores.mobile },
                { label: 'Performance', value: audit.scores.performance },
              ].map((s) => (
                <div key={s.label} className="card" style={{ textAlign: 'center', padding: 14 }}>
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>
                    {s.label}
                  </div>
                  <div style={{ fontSize: 26, fontWeight: 700, color: scoreColor(s.value) }}>
                    {s.value}
                    <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>/100</span>
                  </div>
                </div>
              ))}
            </div>

            {/* Crawled Pages Breakdown */}
            {Array.isArray(audit.pages) && audit.pages.length > 0 && (
              <div className="card" style={{ display: 'grid', gap: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <div className="card-title" style={{ marginBottom: 0 }}>
                    Crawled Pages ({audit.pages.length})
                  </div>
                  {selectedPageUrl !== 'all' && (
                    <button
                      type="button"
                      className="btn-secondary"
                      style={{ padding: '4px 10px', fontSize: 12 }}
                      onClick={() => setSelectedPageUrl('all')}
                    >
                      Show All Pages
                    </button>
                  )}
                </div>

                <div style={{ display: 'grid', gap: 8 }}>
                  {audit.pages.map((p) => {
                    const href = safeHttpHref(p.url);
                    const isSelected = selectedPageUrl === p.url;
                    return (
                      <div
                        key={p.url}
                        style={{
                          border: isSelected ? '1px solid var(--accent-primary)' : '1px solid var(--border-subtle)',
                          borderRadius: 'var(--radius-sm)',
                          padding: 10,
                          background: 'var(--bg-root)',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          flexWrap: 'wrap',
                          gap: 8,
                        }}
                      >
                        <div style={{ minWidth: 0, flex: 1 }}>
                          {href ? (
                            <a
                              href={href}
                              target="_blank"
                              rel="noopener noreferrer"
                              style={{
                                fontSize: 12.5,
                                fontWeight: 600,
                                color: 'var(--accent-secondary)',
                                overflowWrap: 'anywhere',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                              }}
                            >
                              <span>{p.url}</span>
                              <ExternalLink size={11} style={{ flexShrink: 0 }} />
                            </a>
                          ) : (
                            <span style={{ fontSize: 12.5, fontWeight: 600 }}>{p.url}</span>
                          )}
                          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                            HTTP {p.statusCode} • {p.metrics.responseTimeMs} ms • SEO {p.scores.seo} • A11y {p.scores.accessibility} • Mobile {p.scores.mobile} • Perf {p.scores.performance}
                          </div>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                          <span style={{ fontWeight: 700, color: scoreColor(p.scores.overall) }}>
                            {p.scores.overall}/100
                          </span>
                          <button
                            type="button"
                            className={isSelected ? 'btn-primary' : 'btn-secondary'}
                            style={{ padding: '4px 9px', fontSize: 11.5 }}
                            onClick={() => setSelectedPageUrl(isSelected ? 'all' : p.url)}
                          >
                            {p.issues.length} issue{p.issues.length === 1 ? '' : 's'}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Failed Pages (if any) */}
            {audit.failedPages?.length > 0 && (
              <div className="card" style={{ display: 'grid', gap: 8 }}>
                <div className="card-title" style={{ color: 'var(--warning)' }}>
                  Inaccessible / Failed Pages ({audit.failedPages.length})
                </div>
                <ul style={{ paddingLeft: 18, fontSize: 12.5, color: 'var(--text-secondary)', display: 'grid', gap: 4 }}>
                  {audit.failedPages.map((fp, idx) => (
                    <li key={idx} style={{ overflowWrap: 'anywhere' }}>
                      <strong>{fp.url}</strong>: {fp.reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Issues by Category & Severity (Expandable) */}
            <div className="card" style={{ display: 'grid', gap: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <div className="card-title" style={{ marginBottom: 0 }}>
                  Detected Issues ({filteredIssues.length})
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {['all', 'seo', 'accessibility', 'mobile', 'performance', 'links'].map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      className={activeCategory === cat ? 'btn-primary' : 'btn-secondary'}
                      style={{ padding: '5px 10px', fontSize: 12, textTransform: 'capitalize' }}
                      onClick={() => setActiveCategory(cat)}
                    >
                      {cat}
                    </button>
                  ))}
                </div>
              </div>

              {filteredIssues.length === 0 ? (
                <div style={{ color: 'var(--success)', fontSize: 13, display: 'flex', alignItems: 'center', gap: 8 }}>
                  <CheckCircle2 size={16} />
                  <span>No issues detected for the current filter.</span>
                </div>
              ) : (
                <div style={{ display: 'grid', gap: 8 }}>
                  {filteredIssues.map((issue) => {
                    const sev = SEVERITY_STYLES[issue.severity] || SEVERITY_STYLES.info;
                    return (
                      <details
                        key={`${issue.pageUrl}-${issue.id}`}
                        style={{
                          border: '1px solid var(--border-subtle)',
                          borderRadius: 'var(--radius-sm)',
                          padding: '10px 12px',
                          background: 'var(--bg-root)',
                        }}
                      >
                        <summary
                          style={{
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            listStyle: 'none',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0, flex: 1 }}>
                            <span
                              style={{
                                fontSize: 11,
                                fontWeight: 600,
                                padding: '2px 7px',
                                borderRadius: 4,
                                color: sev.color,
                                background: sev.bg,
                              }}
                            >
                              {sev.label}
                            </span>
                            <span style={{ fontSize: 11, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                              {issue.category}
                            </span>
                            <strong style={{ fontSize: 13.5, overflowWrap: 'anywhere' }}>{issue.title}</strong>
                          </div>
                          <ChevronDown size={14} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                        </summary>
                        <div style={{ marginTop: 10, paddingTop: 8, borderTop: '1px solid var(--border-subtle)', display: 'grid', gap: 6, fontSize: 12.5 }}>
                          {issue.pageUrl && (
                            <div style={{ color: 'var(--text-muted)', overflowWrap: 'anywhere' }}>
                              Page: {issue.pageUrl}
                            </div>
                          )}
                          <div style={{ color: 'var(--text-secondary)', overflowWrap: 'anywhere' }}>{issue.detail}</div>
                          <div style={{ color: 'var(--accent-primary)', overflowWrap: 'anywhere' }}>
                            Fix: {issue.recommendation}
                          </div>
                        </div>
                      </details>
                    );
                  })}
                </div>
              )}
            </div>

            {/* AI Suggestions */}
            {(data.aiSuggestions || data.aiNote) && (
              <div className="card" style={{ display: 'grid', gap: 10, minWidth: 0, overflow: 'hidden' }}>
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Sparkles size={16} color="var(--accent-primary)" />
                  <span>AI Explanations &amp; Suggested Fixes</span>
                </div>
                {data.aiNote && <div className="alert alert-error">{data.aiNote}</div>}
                {data.aiSuggestions && (
                  <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                    <MarkdownRenderer content={data.aiSuggestions} />
                  </div>
                )}
              </div>
            )}

            {/* Completed vs Unavailable Checks */}
            <div className="responsive-two-col">
              <div className="card">
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <CheckCircle2 size={15} color="var(--success)" />
                  <span>Completed Checks</span>
                </div>
                <ul style={{ paddingLeft: 18, fontSize: 12.5, color: 'var(--text-secondary)', display: 'grid', gap: 5 }}>
                  {audit.completedChecks.map((c, idx) => (
                    <li key={idx} style={{ overflowWrap: 'anywhere' }}>{c}</li>
                  ))}
                </ul>
              </div>
              <div className="card">
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <ShieldAlert size={15} color="var(--warning)" />
                  <span>Unavailable Checks</span>
                </div>
                <ul style={{ paddingLeft: 18, fontSize: 12.5, color: 'var(--text-secondary)', display: 'grid', gap: 5 }}>
                  {audit.unavailableChecks.map((c, idx) => (
                    <li key={idx} style={{ overflowWrap: 'anywhere' }}>{c}</li>
                  ))}
                </ul>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
