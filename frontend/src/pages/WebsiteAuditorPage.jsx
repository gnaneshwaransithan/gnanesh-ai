import React, { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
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

export default function WebsiteAuditorPage() {
  const [url, setUrl] = useState('');
  const [includeAi, setIncludeAi] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [data, setData] = useState(null);
  const [activeCategory, setActiveCategory] = useState('all');

  const handleAudit = async (e) => {
    e.preventDefault();
    const trimmed = url.trim();
    if (!trimmed || loading) return;
    setLoading(true);
    setError('');
    setData(null);
    setActiveCategory('all');
    try {
      const res = await api.tools.auditWebsite({ url: trimmed, includeAi });
      setData(res);
    } catch (err) {
      setError(err.message || 'Failed to audit website.');
    } finally {
      setLoading(false);
    }
  };

  const audit = data?.audit;
  const filteredIssues =
    audit?.issues?.filter((i) => activeCategory === 'all' || i.category === activeCategory) || [];

  return (
    <div className="page-scroll">
      <div className="page-container" style={{ maxWidth: 960 }}>
        <div>
          <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>Website Auditor</h2>
          <p style={{ color: 'var(--text-secondary)', fontSize: 13.5 }}>
            Inspect SEO, accessibility, mobile responsiveness, static performance, and sampled links
            from real fetched HTML.
          </p>
        </div>

        <form className="card form-grid" onSubmit={handleAudit}>
          <div className="form-field">
            <label className="form-label" htmlFor="audit-url">
              Website URL
            </label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                id="audit-url"
                type="url"
                className="form-input"
                style={{ flex: 1, minWidth: 200 }}
                placeholder="https://example.com"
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

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--text-secondary)', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={includeAi}
              onChange={(e) => setIncludeAi(e.target.checked)}
            />
            <span>Include AI-powered explanations & suggested fixes</span>
          </label>
        </form>

        {error && (
          <div className="alert alert-error">
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        )}

        {audit && (
          <>
            {/* Score Summary Cards */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))',
                gap: 12,
              }}
            >
              {[
                { label: 'Overall Score', value: audit.scores.overall },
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

            {/* Technical Metrics */}
            <div className="card" style={{ display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <div className="card-title">Snapshot Metrics</div>
                <a
                  href={audit.url}
                  target="_blank"
                  rel="noreferrer"
                  style={{ fontSize: 12, color: 'var(--accent-secondary)', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                >
                  <span>{audit.url}</span>
                  <ExternalLink size={12} />
                </a>
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
                  gap: 10,
                  fontSize: 12.5,
                }}
              >
                <div>HTTP Status: <strong>{audit.statusCode}</strong></div>
                <div>Response Time: <strong>{audit.metrics.responseTimeMs} ms</strong></div>
                <div>HTML Size: <strong>{Math.round(audit.metrics.htmlBytes / 1024)} KB</strong></div>
                <div>Compression: <strong>{audit.metrics.compression}</strong></div>
                <div>Images Missing Alt: <strong>{audit.metrics.imagesMissingAlt}/{audit.metrics.totalImages}</strong></div>
                <div>Blocking Scripts: <strong>{audit.metrics.blockingHeadScripts}</strong></div>
                <div>Sampled Links: <strong>{audit.metrics.sampledLinksChecked} ({audit.metrics.brokenLinksCount} broken)</strong></div>
              </div>
            </div>

            {/* Issues by Category & Severity */}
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
                  <span>No issues detected in this category.</span>
                </div>
              ) : (
                <div style={{ display: 'grid', gap: 10 }}>
                  {filteredIssues.map((issue) => {
                    const sev = SEVERITY_STYLES[issue.severity] || SEVERITY_STYLES.info;
                    return (
                      <div
                        key={issue.id}
                        style={{
                          border: '1px solid var(--border-subtle)',
                          borderRadius: 'var(--radius-sm)',
                          padding: 12,
                          background: 'var(--bg-root)',
                          display: 'grid',
                          gap: 6,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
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
                          <strong style={{ fontSize: 13.5 }}>{issue.title}</strong>
                        </div>
                        <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>{issue.detail}</div>
                        <div style={{ fontSize: 12.5, color: '#C4B5FD' }}>
                          Fix: {issue.recommendation}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* AI Suggestions */}
            {(data.aiSuggestions || data.aiNote) && (
              <div className="card" style={{ display: 'grid', gap: 10 }}>
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Sparkles size={16} color="var(--accent-primary)" />
                  <span>AI Explanations & Suggested Fixes</span>
                </div>
                {data.aiNote && (
                  <div className="alert alert-error">{data.aiNote}</div>
                )}
                {data.aiSuggestions && <MarkdownRenderer content={data.aiSuggestions} />}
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
                    <li key={idx}>{c}</li>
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
                    <li key={idx}>{c}</li>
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
