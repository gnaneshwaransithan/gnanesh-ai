import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Briefcase,
  Check,
  CheckCircle2,
  Code2,
  Download,
  FileText,
  Globe,
  GraduationCap,
  Info,
  Loader2,
  Mail,
  Phone,
  RefreshCw,
  Save,
  Share2,
  Sparkles,
  Star,
  XCircle,
} from 'lucide-react';
import { api } from '../services/api.js';
import { fetchWithTimeout } from '../utils/fetchWithTimeout.js';

function isScannedPdfCandidate(candidate) {
  return /scanned or image-only pdf/i.test(String(candidate?.analysisError || ''));
}

function isJobNotConfiguredCandidate(candidate) {
  const errText = String(candidate?.analysisError || '');
  return Boolean(
    candidate?.jobNotConfigured ||
      candidate?.jobId === 'unconfigured' ||
      errText.startsWith('Role Requirements Not Configured') ||
      errText.startsWith('Job Description Not Configured')
  );
}

function getDisplayRole(candidate) {
  return candidate?.appliedPosition || candidate?.jobTitle || candidate?.job?.title || 'Applicant';
}

function getClassification(score) {
  const n = Number(score) || 0;
  if (n >= 85) return { label: 'EXCELLENT MATCH', color: '#059669', bg: 'rgba(16, 185, 129, 0.12)' };
  if (n >= 70) return { label: 'STRONG MATCH', color: '#2563EB', bg: 'rgba(37, 99, 235, 0.12)' };
  if (n >= 50) return { label: 'FURTHER REVIEW', color: '#D97706', bg: 'rgba(245, 158, 11, 0.12)' };
  return { label: 'NOT SHORTLISTED', color: '#DC2626', bg: 'rgba(239, 68, 68, 0.12)' };
}

function getInitials(name) {
  const parts = String(name || 'C').trim().split(/\s+/);
  return parts
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('');
}

const DEV_ONLY_MATCH_FIXTURE = import.meta.env.DEV
  ? {
      candidate: {
        id: 'dev-preview',
        fullName: 'A. Mehta',
        jobTitle: 'Senior Backend Engineer',
        experienceLabel: '6 yrs',
        email: 'a.mehta@example.com',
        phone: '+91 98765 43210',
        hasPdf: false,
        status: 'shortlisted',
        matchScore: 92,
        analyzedAt: '2026-12-18T08:00:00.000Z',
        analysisModel: 'gemini-3.5-flash',
        aiSummary:
          'Strong alignment with backend engineering requirements across Python, FastAPI, Node.js, PostgreSQL, AWS, and event-driven systems.',
        recruiterNotes: '',
        matchedSkills: ['Python', 'FastAPI', 'PostgreSQL', 'AWS', 'Redis', 'Docker'],
        partialSkills: ['Kafka', 'Node.js', 'System Design'],
        missingSkills: ['Kubernetes'],
        keyStrengths: [
          'Strong overlap in backend technologies (Python, FastAPI, Node.js, PostgreSQL)',
          'Experience building and scaling distributed systems on AWS',
          'Hands-on with Kafka for event streaming and async processing',
          'Proven track record of delivering high-throughput, reliable APIs',
        ],
        missingEvidence: ['Production Kubernetes cluster administration not explicitly detailed'],
        educationSummary: 'B.Tech in Computer Science & Engineering',
        scoreBreakdown: {
          skillsScore: 38,
          experienceScore: 23,
          depthScore: 18,
          transferableScore: 9,
          educationScore: 4,
        },
        job: {
          title: 'Senior Backend Engineer',
          description: 'Build and scale distributed systems and APIs in a cloud environment.',
          requiredSkills: ['Python', 'FastAPI', 'Node.js', 'PostgreSQL', 'AWS', 'Kafka', 'Docker'],
          experienceRequirement: '6+ years of backend development experience',
        },
      },
      similarCandidates: [],
    }
  : null;

export default function CandidateMatchDetailsPage({ user, candidateId, onBack, onSelectCandidate }) {
  const isViewer = user?.role === 'viewer';
  const [candidate, setCandidate] = useState(null);
  const [similarCandidates, setSimilarCandidates] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [profileModalOpen, setProfileModalOpen] = useState(false);

  useEffect(() => {
    if (!profileModalOpen) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setProfileModalOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [profileModalOpen]);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [reportPdfBusy, setReportPdfBusy] = useState(false);

  const loadDetail = useCallback(async () => {
    if (!candidateId) {
      setLoading(false);
      return;
    }
    if (import.meta.env.DEV && candidateId === 'dev-preview' && DEV_ONLY_MATCH_FIXTURE) {
      setCandidate(DEV_ONLY_MATCH_FIXTURE.candidate);
      setSimilarCandidates(DEV_ONLY_MATCH_FIXTURE.similarCandidates);
      setNotes('');
      setError('');
      setNotice('Development-only UI fixture loaded (no database record created).');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const data = await api.shortlister.getCandidate(candidateId);
      const cand = data?.candidate || data;
      setCandidate(cand);
      setNotes(cand?.recruiterNotes || '');
      setSimilarCandidates(Array.isArray(data?.similarCandidates) ? data.similarCandidates : []);
    } catch (err) {
      setError(err?.message || 'Could not load candidate match details.');
    } finally {
      setLoading(false);
    }
  }, [candidateId]);

  useEffect(() => {
    loadDetail();
  }, [loadDetail]);

  const handleDecision = async (nextStatus) => {
    if (!candidate?.id) return;
    setSaving(true);
    setError('');
    try {
      await api.shortlister.updateDecision(candidate.id, { status: nextStatus, notes });
      setNotice('Recruiter decision saved.');
      await loadDetail();
    } catch (err) {
      setError(err?.message || 'Could not save recruiter decision.');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveNotes = async () => {
    if (!candidate?.id) return;
    setSaving(true);
    setError('');
    try {
      await api.shortlister.updateDecision(candidate.id, {
        status: candidate.status || 'in_review',
        notes,
      });
      setNotice('Recruiter notes saved.');
      await loadDetail();
    } catch (err) {
      setError(err?.message || 'Could not save notes.');
    } finally {
      setSaving(false);
    }
  };

  const handleRetry = async () => {
    if (!candidate?.id) return;
    setSaving(true);
    setError('');
    try {
      await api.shortlister.retryCandidate(candidate.id);
      setNotice('AI analysis completed.');
      await loadDetail();
    } catch (err) {
      setError(err?.message || 'Retry analysis failed.');
    } finally {
      setSaving(false);
    }
  };

  const handleShare = async () => {
    try {
      await navigator.clipboard?.writeText(window.location.href);
      setNotice('Candidate match link copied to clipboard.');
    } catch {
      setNotice('Copy the browser URL to share this candidate match.');
    }
  };

  const handleOpenPdf = async () => {
    if (!candidate?.id) return;
    setPdfBusy(true);
    setError('');
    try {
      const res = await fetchWithTimeout(
        api.shortlister.getPdfUrl(candidate.id),
        { credentials: 'include' },
        60000
      );
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.error || `Could not open PDF (HTTP ${res.status}).`);
      }
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      window.open(blobUrl, '_blank', 'noopener,noreferrer');
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    } catch (err) {
      setError(err?.message || 'Unable to preview candidate PDF.');
    } finally {
      setPdfBusy(false);
    }
  };

  const handleDownloadReportPdf = async () => {
    if (!candidate?.id || reportPdfBusy) return;
    if (import.meta.env.DEV && candidate.id === 'dev-preview') {
      setError('PDF evaluation export requires a saved database candidate record.');
      return;
    }
    setReportPdfBusy(true);
    setError('');
    try {
      const res = await fetchWithTimeout(
        api.shortlister.getReportPdfUrl(candidate.id),
        { credentials: 'include' },
        60000
      );
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.error || `Could not export evaluation PDF (HTTP ${res.status}).`);
      }
      const cd = res.headers.get('content-disposition') || '';
      const fnMatch = cd.match(/filename="([^"]+)"/i);
      const fallbackBase = String(candidate.fullName || 'candidate')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60);
      const filename = fnMatch?.[1] || `${fallbackBase || 'candidate'}-evaluation-report.pdf`;
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      setNotice('Evaluation report PDF downloaded.');
    } catch (err) {
      setError(err?.message || 'Unable to download evaluation report PDF.');
    } finally {
      setReportPdfBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="page-scroll">
        <div className="match-details-shell">
          <div className="card shortlister-empty-state">
            <Loader2 size={22} className="spin" />
            <span>Loading candidate match breakdown...</span>
          </div>
        </div>
      </div>
    );
  }

  if (!candidate) {
    return (
      <div className="page-scroll">
        <div className="match-details-shell">
          <div className="card shortlister-empty-state">
            <AlertCircle size={24} color="var(--text-muted)" />
            <div style={{ fontWeight: 600 }}>Candidate not selected or not found</div>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>
              {error || 'Return to Resume Shortlister to select an evaluated candidate.'}
            </p>
            <button type="button" className="btn-primary" onClick={onBack}>
              <ArrowLeft size={14} />
              <span>Back to Resume Shortlister</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  const isFailed = candidate.status === 'failed';
  const isScannedPdf = isFailed && isScannedPdfCandidate(candidate);
  const isJdMissing = isFailed && isJobNotConfiguredCandidate(candidate);
  const displayRole = getDisplayRole(candidate);
  const score = Math.round(Number(candidate.matchScore) || 0);
  const cls = isJdMissing
    ? { label: 'ROLE REQ. MISSING', color: '#B45309', bg: 'rgba(245, 158, 11, 0.14)' }
    : isScannedPdf
      ? { label: 'SCANNED PDF', color: '#B45309', bg: 'rgba(245, 158, 11, 0.14)' }
      : isFailed
        ? { label: 'ANALYSIS FAILED', color: '#DC2626', bg: 'rgba(239, 68, 68, 0.12)' }
        : getClassification(score);
  const radius = 58;
  const circumference = 2 * Math.PI * radius;
  const ringScore = isFailed ? 0 : Math.min(100, Math.max(0, score));
  const strokeDashoffset = circumference - (ringScore / 100) * circumference;

  const breakdown = candidate.scoreBreakdown || {};
  const rubricCategories = [
    {
      key: 'skills',
      label: 'Role-Critical Skills',
      icon: Code2,
      score: breakdown.skillsScore ?? 0,
      max: 40,
      req: (candidate.job?.requiredSkills || []).join(', ') || 'Core technical & role skills',
      evidence: (candidate.matchedSkills || []).join(', ') || 'See resume skills overlap',
    },
    {
      key: 'experience',
      label: 'Hands-on Experience & Projects',
      icon: Briefcase,
      score: breakdown.experienceScore ?? 0,
      max: 25,
      req: candidate.job?.experienceRequirement || 'Relevant project & production experience',
      evidence: candidate.experienceLabel || 'Evaluated from resume history',
    },
    {
      key: 'depth',
      label: 'Skills Depth & Evidence',
      icon: Globe,
      score: breakdown.depthScore ?? 0,
      max: 20,
      req: 'Applied problem solving, architecture, and real deliverables',
      evidence: (candidate.keyStrengths || [])[0] || candidate.aiSummary || 'Resume project depth',
    },
    {
      key: 'transferable',
      label: 'Related Transferable Skills',
      icon: Sparkles,
      score: breakdown.transferableScore ?? 0,
      max: 10,
      req: 'Complementary tools, collaboration, and domain familiarity',
      evidence: (candidate.partialSkills || []).join(', ') || 'Adjacent skills in resume',
    },
    {
      key: 'education',
      label: 'Qualifications & Certifications',
      icon: GraduationCap,
      score: breakdown.educationScore ?? 0,
      max: 5,
      req: 'Relevant degree or verified technical certifications',
      evidence: candidate.educationSummary || 'Checked against resume qualifications',
    },
  ];

  const skillBars = [
    ...(candidate.matchedSkills || []).map((s) => ({ name: s, status: 'matched', pct: 95 })),
    ...(candidate.partialSkills || []).map((s) => ({ name: s, status: 'partial', pct: 60 })),
    ...(candidate.missingSkills || []).map((s) => ({ name: s, status: 'missing', pct: 15 })),
  ].slice(0, 12);

  return (
    <div className="page-scroll">
      <div className="match-details-shell">
        {/* Breadcrumb & Header */}
        <div className="match-details-breadcrumb">
          <button type="button" className="btn-ghost" onClick={onBack} style={{ padding: '2px 6px' }}>
            Candidates
          </button>
          <span>&rsaquo;</span>
          <span>{candidate.fullName}</span>
          <span>&rsaquo;</span>
          <strong>Match Details</strong>
        </div>

        <header className="match-details-header">
          <div>
            <h1 className="match-details-title">Semantic JD Matching</h1>
            <p className="match-details-subtitle">
              Job: <strong>{displayRole}</strong>
              {candidate.experienceLabel ? ` • ${candidate.experienceLabel}` : ''}
              {candidate.analyzedAt
                ? ` • Analyzed ${new Date(candidate.analyzedAt).toLocaleDateString()}`
                : ''}
            </p>
          </div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <button type="button" className="btn-secondary" onClick={onBack}>
              <ArrowLeft size={14} />
              <span>Back to Candidates</span>
            </button>
            <button type="button" className="btn-secondary" onClick={handleShare}>
              <Share2 size={14} />
              <span>Share Match</span>
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={reportPdfBusy}
              onClick={handleDownloadReportPdf}
            >
              {reportPdfBusy ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
              <span>{reportPdfBusy ? 'Generating PDF...' : 'Download PDF'}</span>
            </button>
          </div>
        </header>

        {error && (
          <div className="alert alert-error" role="alert">
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        )}
        {notice && (
          <div className="alert alert-success" role="status">
            <CheckCircle2 size={15} />
            <span>{notice}</span>
          </div>
        )}

        {candidate.status === 'failed' && (
          <div
            className="alert alert-error"
            role="alert"
            style={{
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 10,
              ...(isScannedPdf
                ? {
                    background: 'rgba(245, 158, 11, 0.12)',
                    borderColor: 'rgba(245, 158, 11, 0.35)',
                    color: '#92400E',
                  }
                : {}),
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <AlertCircle size={15} />
              <span>
                <strong>{isScannedPdf ? 'Scanned / Image-Only PDF:' : 'Analysis Failed:'}</strong>{' '}
                {candidate.analysisError || 'AI analysis could not be completed.'}
              </span>
            </span>
            {isScannedPdf ? (
              <span style={{ fontSize: 12, fontWeight: 600 }}>
                Retry disabled — upload a text-based PDF to analyze.
              </span>
            ) : !isViewer ? (
              <button
                type="button"
                className="btn-secondary"
                disabled={saving}
                onClick={handleRetry}
              >
                <RefreshCw size={13} />
                <span>Retry Analysis</span>
              </button>
            ) : null}
          </div>
        )}

        {/* 3-Column Match Layout */}
        <div className="match-details-grid">
          {/* LEFT COLUMN */}
          <div className="match-details-col">
            <section className="card match-card">
              <div className="match-profile-head">
                <div className="match-avatar">{getInitials(candidate.fullName)}</div>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <h2 className="match-profile-name">{candidate.fullName}</h2>
                  <div className="match-profile-role">
                    {displayRole}
                    {candidate.experienceLabel ? ` • ${candidate.experienceLabel}` : ''}
                  </div>
                </div>
                <span className="match-parsed-pill">AI Parsed</span>
              </div>

              <div className="match-contact-list">
                {candidate.email && (
                  <div className="match-contact-item">
                    <Mail size={13} />
                    <span>{candidate.email}</span>
                  </div>
                )}
                {candidate.phone && (
                  <div className="match-contact-item">
                    <Phone size={13} />
                    <span>{candidate.phone}</span>
                  </div>
                )}
                {candidate.portfolioUrl && /^https?:\/\//i.test(candidate.portfolioUrl) && (
                  <div className="match-contact-item">
                    <Globe size={13} />
                    <a
                      href={candidate.portfolioUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ color: 'var(--accent-primary)', textDecoration: 'underline' }}
                      title="Submitted URL (content is not automatically fetched or verified)."
                    >
                      {candidate.portfolioUrlKind === 'linkedin' ? 'Submitted LinkedIn URL' : 'Submitted Link'}
                    </a>
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ width: '100%', justifyContent: 'center' }}
                  onClick={() => setProfileModalOpen(true)}
                >
                  <span>View Full Profile &rarr;</span>
                </button>
                {candidate.hasPdf !== false && (
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={pdfBusy}
                    onClick={handleOpenPdf}
                    style={{ width: '100%', justifyContent: 'center', fontSize: 12.5 }}
                  >
                    {pdfBusy ? <Loader2 size={14} className="spin" /> : <FileText size={14} />}
                    <span>View Resume PDF</span>
                  </button>
                )}
              </div>
            </section>

            <section className="card match-card">
              <h2 className="match-card-title">Job Description</h2>
              <div style={{ fontWeight: 700, fontSize: 14, color: 'var(--text-primary)' }}>
                {isJdMissing ? displayRole : candidate.job?.title || displayRole}
              </div>
              <p className="match-muted-text">
                {isJdMissing
                  ? `Role Requirements Not Configured for "${displayRole}". Add a matching role profile or job opening and click Retry to generate a role-accurate score.`
                  : candidate.job?.description || 'Job description attached to this evaluation.'}
              </p>
              {Array.isArray(candidate.job?.requiredSkills) &&
                candidate.job.requiredSkills.length > 0 && (
                  <div>
                    <div className="shortlister-preview-section-title">Required Skills</div>
                    <div className="shortlister-chip-wrap">
                      {candidate.job.requiredSkills.map((s) => (
                        <span key={s} className="shortlister-skill-chip">
                          {s}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              {candidate.job?.experienceRequirement && (
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  <strong>Experience:</strong> {candidate.job.experienceRequirement}
                </div>
              )}
            </section>

            <section className="card match-card">
              <h2 className="match-card-title">Matching Details</h2>
              <dl className="match-meta-dl">
                <div>
                  <dt>Analyzed on</dt>
                  <dd>
                    {candidate.analyzedAt
                      ? new Date(candidate.analyzedAt).toLocaleString()
                      : 'Pending'}
                  </dd>
                </div>
                <div>
                  <dt>Matching Model</dt>
                  <dd>{candidate.analysisModel || 'Gemini'}</dd>
                </div>
                <div>
                  <dt>Analysis Status</dt>
                  <dd>{candidate.status || 'in_review'}</dd>
                </div>
                <div>
                  <dt>Match ID</dt>
                  <dd style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5 }}>{candidate.id}</dd>
                </div>
              </dl>
            </section>
          </div>

          {/* CENTER COLUMN */}
          <div className="match-details-col">
            <section className="card match-card">
              <div className="match-score-top">
                <div className="match-ring-wrap">
                  <svg width="144" height="144" viewBox="0 0 144 144">
                    <circle
                      cx="72"
                      cy="72"
                      r={radius}
                      fill="none"
                      stroke="var(--border-subtle)"
                      strokeWidth="11"
                    />
                    <circle
                      cx="72"
                      cy="72"
                      r={radius}
                      fill="none"
                      stroke={cls.color}
                      strokeWidth="11"
                      strokeLinecap="round"
                      strokeDasharray={circumference}
                      strokeDashoffset={strokeDashoffset}
                      transform="rotate(-90 72 72)"
                    />
                  </svg>
                  <div className="match-ring-center">
                    <div className="match-ring-pct">{isFailed ? '—' : `${score}%`}</div>
                    <div className="match-ring-label" style={{ color: cls.color }}>
                      {cls.label}
                    </div>
                  </div>
                </div>

                <div className="match-bars-col">
                  <div className="match-bars-header">
                    <h2 className="match-card-title" style={{ margin: 0 }}>
                      Score Breakdown
                    </h2>
                    <span
                      className="shortlister-status-pill"
                      style={{ background: cls.bg, color: cls.color }}
                    >
                      {cls.label}
                    </span>
                  </div>
                  {rubricCategories.slice(0, 4).map((cat) => {
                    const pct = Math.round((Number(cat.score) / cat.max) * 100);
                    return (
                      <div key={cat.key} className="match-bar-item">
                        <div className="match-bar-row">
                          <span>{cat.label}</span>
                          <strong>
                            {cat.score}/{cat.max} ({pct}%)
                          </strong>
                        </div>
                        <div className="shortlister-score-track">
                          <div
                            className="shortlister-score-fill"
                            style={{ width: `${Math.min(100, pct)}%`, background: 'var(--accent-primary)' }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </section>

            <div className="match-info-callout">
              <Info size={16} color="var(--accent-primary)" />
              <span>
                Scores are evidence-based decision support computed from the 100-point rubric (40
                skills, 25 hands-on experience, 20 depth, 10 transferable, 5 qualifications). A
                human recruiter makes the final decision.
              </span>
            </div>

            <section className="card match-card">
              <h2 className="match-card-title">Detailed Score Breakdown</h2>
              <div className="shortlister-table-scroll">
                <table className="shortlister-table">
                  <thead>
                    <tr>
                      <th>Category</th>
                      <th>Job Requirement</th>
                      <th>Resume Evidence</th>
                      <th>Score</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rubricCategories.map((cat) => {
                      const Icon = cat.icon;
                      return (
                        <tr key={cat.key}>
                          <td>
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                              <Icon size={14} color="var(--accent-primary)" />
                              <span>{cat.label}</span>
                            </span>
                          </td>
                          <td style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{cat.req}</td>
                          <td style={{ fontSize: 12 }}>{cat.evidence}</td>
                          <td style={{ fontWeight: 700, whiteSpace: 'nowrap' }}>
                            {cat.score} / {cat.max}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          </div>

          {/* RIGHT COLUMN */}
          <div className="match-details-col">
            <section className="card match-card">
              <h2 className="match-card-title">Why This Candidate Matches</h2>
              <ul className="shortlister-strengths-list">
                {(candidate.keyStrengths || []).map((ev, i) => (
                  <li key={i}>
                    <Check size={14} color="#10B981" />
                    <span>{ev}</span>
                  </li>
                ))}
                {(!candidate.keyStrengths || candidate.keyStrengths.length === 0) && (
                  <li style={{ color: 'var(--text-muted)' }}>No matched evidence recorded.</li>
                )}
              </ul>

              {Array.isArray(candidate.missingEvidence) && candidate.missingEvidence.length > 0 && (
                <div style={{ marginTop: 10 }}>
                  <div className="shortlister-preview-section-title">Missing / Unverified Evidence</div>
                  <ul className="shortlister-strengths-list">
                    {candidate.missingEvidence.map((gap, i) => (
                      <li key={i}>
                        <XCircle size={14} color="#D97706" />
                        <span>{gap}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>

            <section className="card match-card">
              <h2 className="match-card-title">Skills Overlap</h2>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {skillBars.map((s) => (
                  <div key={s.name} className="match-bar-item">
                    <div className="match-bar-row">
                      <span>{s.name}</span>
                      <span
                        style={{
                          fontSize: 11,
                          fontWeight: 600,
                          color:
                            s.status === 'matched'
                              ? '#059669'
                              : s.status === 'partial'
                                ? '#D97706'
                                : '#DC2626',
                        }}
                      >
                        {s.status === 'matched'
                          ? 'Matched'
                          : s.status === 'partial'
                            ? 'Partial'
                            : 'Missing'}
                      </span>
                    </div>
                    <div className="shortlister-score-track">
                      <div
                        className="shortlister-score-fill"
                        style={{
                          width: `${s.pct}%`,
                          background:
                            s.status === 'matched'
                              ? '#10B981'
                              : s.status === 'partial'
                                ? '#F59E0B'
                                : '#EF4444',
                        }}
                      />
                    </div>
                  </div>
                ))}
                {skillBars.length === 0 && (
                  <p style={{ margin: 0, fontSize: 12.5, color: 'var(--text-muted)' }}>
                    No skill overlap data extracted yet.
                  </p>
                )}
              </div>
            </section>

            <section className="card match-card">
              <h2 className="match-card-title">Similar Candidates</h2>
              {similarCandidates.length === 0 ? (
                <p style={{ margin: 0, fontSize: 12.5, color: 'var(--text-muted)' }}>
                  No other evaluated candidates for this role yet.
                </p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {similarCandidates.map((sim) => (
                    <button
                      key={sim.id}
                      type="button"
                      className="match-similar-row"
                      onClick={() => onSelectCandidate?.(sim.id)}
                    >
                      <span className="match-similar-avatar">{getInitials(sim.fullName)}</span>
                      <span style={{ flex: 1, textAlign: 'left' }}>
                        <span style={{ display: 'block', fontWeight: 600 }}>{sim.fullName}</span>
                        {sim.roleLabel && (
                          <span style={{ display: 'block', fontSize: 11, color: 'var(--text-muted)' }}>
                            {sim.roleLabel}
                          </span>
                        )}
                      </span>
                      <span style={{ fontWeight: 700, color: 'var(--accent-primary)' }}>
                        {Math.round(Number(sim.matchScore) || 0)}%
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </section>
          </div>
        </div>

        {/* BOTTOM RECOMMENDATION & RECRUITER ACTIONS */}
        <section className="card match-bottom-bar" aria-label="AI Recommendation and Recruiter Actions">
          <div className="match-rec-summary">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700 }}>
              <Star size={16} color="var(--accent-primary)" />
              <span>AI Recommendation: {cls.label}</span>
            </div>
            <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--text-secondary)' }}>
              {candidate.aiSummary ||
                'Preliminary AI recommendation only. Final decision remains with the human recruiter.'}
            </p>
          </div>

          {isViewer && (
            <div style={{ fontSize: 12.5, color: 'var(--text-muted)', fontWeight: 600 }}>
              Read-only Viewer access — recruitment actions and notes editing are disabled.
            </div>
          )}
          {!isViewer && (
          <>
          <div className="match-rec-actions">
            {candidate.status === 'failed' && !isScannedPdf && (
              <button
                type="button"
                className="btn-primary"
                disabled={saving}
                onClick={handleRetry}
              >
                <RefreshCw size={14} />
                <span>Retry Analysis</span>
              </button>
            )}
            <button
              type="button"
              className="btn-primary"
              disabled={saving || candidate.status === 'failed'}
              onClick={() => handleDecision('shortlisted')}
            >
              <CheckCircle2 size={14} />
              <span>Add to Shortlist</span>
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={saving}
              onClick={() => handleDecision('in_review')}
            >
              <span>Move to Review</span>
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={saving}
              onClick={() => handleDecision('rejected')}
            >
              <span>Mark Not Shortlisted</span>
            </button>
          </div>

          <div className="match-notes-box">
            <label className="form-label" htmlFor="recruiter-notes-input">
              Recruiter Notes
            </label>
            <div className="match-notes-row">
              <textarea
                id="recruiter-notes-input"
                rows={2}
                className="form-input"
                placeholder="Add interview feedback, verification notes, or decision rationale..."
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
              <button
                type="button"
                className="btn-secondary"
                disabled={saving}
                onClick={handleSaveNotes}
                style={{ whiteSpace: 'nowrap' }}
              >
                <Save size={14} />
                <span>Save Notes</span>
              </button>
            </div>
          </div>
          </>
          )}
        </section>
      </div>

      {profileModalOpen && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Full Candidate Profile">
          <div className="card shortlister-modal">
            <div className="shortlister-modal-head">
              <h3>{candidate.fullName} — Full Candidate Profile</h3>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setProfileModalOpen(false)}
                aria-label="Close profile modal"
              >
                <XCircle size={16} />
              </button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontSize: 13 }}>
              <div>
                <strong>Role Applied:</strong> {displayRole}
                {candidate.experienceLabel ? ` (${candidate.experienceLabel})` : ''}
              </div>
              {candidate.email && (
                <div>
                  <strong>Email:</strong> {candidate.email}
                </div>
              )}
              {candidate.phone && (
                <div>
                  <strong>Phone:</strong> {candidate.phone}
                </div>
              )}
              <div>
                <strong>Education / Qualifications:</strong>{' '}
                {candidate.educationSummary || 'Not specified in parsed resume'}
              </div>
              <div>
                <strong>AI Evaluation Summary:</strong>
                <p className="match-muted-text" style={{ marginTop: 4 }}>
                  {candidate.aiSummary || 'No summary available.'}
                </p>
              </div>
              <div>
                <strong>Matched Skills:</strong>
                <div className="shortlister-chip-wrap" style={{ marginTop: 6 }}>
                  {(candidate.matchedSkills || []).map((s) => (
                    <span key={s} className="shortlister-skill-chip">
                      {s}
                    </span>
                  ))}
                </div>
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
              {candidate.hasPdf !== false && (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={pdfBusy}
                  onClick={handleOpenPdf}
                >
                  {pdfBusy ? <Loader2 size={14} className="spin" /> : <FileText size={14} />}
                  <span>Open Resume PDF</span>
                </button>
              )}
              <button
                type="button"
                className="btn-primary"
                onClick={() => setProfileModalOpen(false)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
