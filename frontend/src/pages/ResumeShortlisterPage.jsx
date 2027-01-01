import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  ExternalLink,
  FileCheck2,
  FileText,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  Trash2,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { api } from '../services/api.js';
import { fetchWithTimeout } from '../utils/fetchWithTimeout.js';

function getScoreTone(score) {
  const n = Number(score) || 0;
  if (n >= 85) return { color: '#10B981', label: 'High Fit' };
  if (n >= 70) return { color: '#3B82F6', label: 'Good Fit' };
  if (n >= 50) return { color: '#F59E0B', label: 'In Review' };
  return { color: '#64748B', label: 'Low Fit' };
}

function isScannedPdfCandidate(c) {
  return /scanned or image-only pdf/i.test(String(c?.analysisError || ''));
}

function isDriveAccessErrorCandidate(c) {
  return /drive pdf (not accessible|download blocked)|share the google form upload folder|\b404\b.*drive|drive.*\b404\b/i.test(
    String(c?.analysisError || '')
  );
}

function isJobNotConfiguredCandidate(c) {
  const errText = String(c?.analysisError || '');
  return Boolean(
    c?.jobNotConfigured ||
      c?.jobId === 'unconfigured' ||
      errText.startsWith('Role Requirements Not Configured') ||
      errText.startsWith('Job Description Not Configured')
  );
}

const DEFAULT_PAGE_SIZE = 5;
const MIN_DYNAMIC_PAGE_SIZE = 1;
const MAX_DYNAMIC_PAGE_SIZE = 25;
const ESTIMATED_ROW_HEIGHT = 64;
const ESTIMATED_THEAD_HEIGHT = 34;
const ESTIMATED_PAGINATION_HEIGHT = 42;
const TABLE_HEIGHT_SAFETY_PX = 6;

function getDisplayRole(c) {
  return c?.appliedPosition || c?.jobTitle || 'Role N/A';
}

function getStatusBadge(status, analysisError = '', jobNotConfigured = false) {
  switch (status) {
    case 'shortlisted':
      return { label: 'Shortlisted', bg: 'rgba(16, 185, 129, 0.12)', color: '#059669' };
    case 'rejected':
    case 'not_shortlisted':
      return { label: 'Not Shortlisted', bg: 'rgba(239, 68, 68, 0.12)', color: '#DC2626' };
    case 'failed': {
      const errText = String(analysisError || '');
      if (
        jobNotConfigured ||
        errText.startsWith('Role Requirements Not Configured') ||
        errText.startsWith('Job Description Not Configured')
      ) {
        return { label: 'Role Req. Missing', bg: 'rgba(245, 158, 11, 0.16)', color: '#B45309' };
      }
      if (/scanned or image-only pdf/i.test(errText)) {
        return { label: 'Scanned PDF', bg: 'rgba(245, 158, 11, 0.16)', color: '#B45309' };
      }
      return { label: 'Analysis Failed', bg: 'rgba(239, 68, 68, 0.12)', color: '#DC2626' };
    }
    case 'processing':
      return { label: 'Processing AI...', bg: 'rgba(99, 102, 241, 0.12)', color: '#4F46E5' };
    default:
      return { label: 'In Review', bg: 'rgba(245, 158, 11, 0.12)', color: '#D97706' };
  }
}

export default function ResumeShortlisterPage({ user, onOpenAdminPanel, onOpenCandidate }) {
  const isMainAdmin = user?.role === 'main_admin';
  const isProtectedOwner =
    isMainAdmin && String(user?.email || '').trim().toLowerCase() === 'thalagnanesh101@gmail.com';
  const isAdmin = user?.role === 'admin' || isMainAdmin;
  const isViewer = user?.role === 'viewer';
  const canReadAll = isAdmin;
  const [jobs, setJobs] = useState([]);
  const [candidates, setCandidates] = useState([]);
  const [stats, setStats] = useState({
    totalApplicants: 0,
    shortlisted: 0,
    inReview: 0,
    matchAccuracy: null,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Filters & pagination
  const [search, setSearch] = useState('');
  const [selectedJobId, setSelectedJobId] = useState('');
  const [minScore, setMinScore] = useState(0);
  const [statusFilter, setStatusFilter] = useState('all');
  const [activeSection, setActiveSection] = useState(() =>
    user?.role === 'admin' || user?.role === 'main_admin'
      ? 'google_sheets'
      : 'manual_pdf'
  ); // 'google_sheets' | 'manual_pdf' | 'public_form' | 'all'
  const [sourceFilter, setSourceFilter] = useState(() =>
    user?.role === 'admin' || user?.role === 'main_admin'
      ? 'google_sheets'
      : 'manual_pdf'
  );
  const userSelectedTabRef = useRef(false);
  const prevCanReadAllRef = useRef(canReadAll);
  const loadSeqRef = useRef(0);
  const [legacyFormCount, setLegacyFormCount] = useState(0);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deletingCandidate, setDeletingCandidate] = useState(false);
  const [page, setPage] = useState(1);
  const [dynamicPageSize, setDynamicPageSize] = useState(DEFAULT_PAGE_SIZE);
  const pageSize = activeSection === 'all' ? dynamicPageSize : DEFAULT_PAGE_SIZE;
  const tableCardRef = useRef(null);
  const filtersRef = useRef(null);
  const tableRef = useRef(null);
  const paginationRef = useRef(null);
  const peakRowHeightRef = useRef(0);

  const [selectedId, setSelectedId] = useState(null);
  const [actionBusyId, setActionBusyId] = useState(null);

  // Modals
  const [uploadModalOpen, setUploadModalOpen] = useState(false);

  useEffect(() => {
    if (!deleteTarget && !uploadModalOpen) return undefined;
    const onKeyDown = (e) => {
      if (e.key !== 'Escape') return;
      if (deleteTarget && !deletingCandidate) setDeleteTarget(null);
      else if (uploadModalOpen && !uploading) setUploadModalOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [deleteTarget, deletingCandidate, uploadModalOpen, uploading]);

  // Upload / Job creation state
  const [uploadJobMode, setUploadJobMode] = useState('existing');
  const [uploadJobId, setUploadJobId] = useState('');
  const [newJobTitle, setNewJobTitle] = useState('');
  const [newJobDesc, setNewJobDesc] = useState('');
  const [newJobSkills, setNewJobSkills] = useState('');
  const [newJobExp, setNewJobExp] = useState('2+ years');
  const [queuedFiles, setQueuedFiles] = useState([]);
  const [uploading, setUploading] = useState(false);
  const [uploadResults, setUploadResults] = useState([]);
  const [uploadProgressText, setUploadProgressText] = useState('');
  const [pdfBusyId, setPdfBusyId] = useState(null);

  const loadData = useCallback(async () => {
    const requestSeq = ++loadSeqRef.current;
    setLoading(true);
    setError('');
    try {
      const [jobsRes, candRes] = await Promise.all([
        api.shortlister.listJobs().catch((err) => {
          if (err?.status === 404 || err?.status === 501) return { jobs: [], _pendingBackend: true };
          throw err;
        }),
        api.shortlister
          .listCandidates({
            jobId: selectedJobId || undefined,
            search: search.trim() || undefined,
            minScore: minScore > 0 ? minScore : undefined,
            status: statusFilter !== 'all' ? statusFilter : undefined,
            source: sourceFilter || 'all',
          })
          .catch((err) => {
            if (err?.status === 404 || err?.status === 501) {
              return { candidates: [], stats: null, _pendingBackend: true };
            }
            throw err;
          }),
      ]);

      if (requestSeq !== loadSeqRef.current) return;

      const loadedJobs = Array.isArray(jobsRes?.jobs) ? jobsRes.jobs : [];
      const loadedCandidates = Array.isArray(candRes?.candidates) ? candRes.candidates : [];

      setJobs(loadedJobs);
      if (loadedJobs.length > 0) {
        setUploadJobId((prev) => prev || loadedJobs[0].id);
      } else {
        setUploadJobMode('new');
      }

      setCandidates(loadedCandidates);
      if (candRes?.stats) {
        setStats(candRes.stats);
      } else {
        const shortlisted = loadedCandidates.filter((c) => c.status === 'shortlisted').length;
        const inReview = loadedCandidates.filter(
          (c) => !c.status || c.status === 'in_review' || c.status === 'pending'
        ).length;
        const scored = loadedCandidates.filter((c) => typeof c.matchScore === 'number');
        const avg =
          scored.length > 0
            ? Number(
                (scored.reduce((acc, c) => acc + c.matchScore, 0) / scored.length).toFixed(1)
              )
            : null;
        setStats({
          totalApplicants: loadedCandidates.length,
          shortlisted,
          inReview,
          averageMatchScore: avg,
          matchAccuracy: null,
          verifiedOutcomeCount: 0,
        });
      }

      setSelectedId((prev) => {
        if (prev && loadedCandidates.some((c) => c.id === prev)) return prev;
        return loadedCandidates[0]?.id || null;
      });
    } catch (err) {
      if (requestSeq !== loadSeqRef.current) return;
      setError(err?.message || 'Unable to load Resume Shortlister data.');
    } finally {
      if (requestSeq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [selectedJobId, search, minScore, statusFilter, sourceFilter]);

  const [exportingExcel, setExportingExcel] = useState(false);

  const handleDownloadExcel = async (params) => {
    if (exportingExcel) return;
    setExportingExcel(true);
    setError('');
    try {
      const url = api.shortlister.getExportExcelUrl(params);
      const res = await fetchWithTimeout(url, { credentials: 'include' }, 60000);
      if (!res.ok) {
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const body = await res.json().catch(() => null);
          throw new Error(body?.error || `Excel export failed (HTTP ${res.status}).`);
        }
        const errText = await res.text().catch(() => '');
        throw new Error(errText || `Excel export failed (HTTP ${res.status}).`);
      }
      const blob = await res.blob();
      const cd = res.headers.get('content-disposition') || '';
      const fnMatch = cd.match(/filename="?([^";\n]+)"?/i);
      const filename = fnMatch?.[1] || `resumes-export-${new Date().toISOString().slice(0, 10)}.xlsx`;
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
    } catch (err) {
      setError(err?.message || 'Unable to download Excel report.');
    } finally {
      setExportingExcel(false);
    }
  };

  useEffect(() => {
    const wasCanReadAll = prevCanReadAllRef.current;
    prevCanReadAllRef.current = canReadAll;
    if (canReadAll && !wasCanReadAll && !userSelectedTabRef.current) {
      setActiveSection('google_sheets');
      setSourceFilter('google_sheets');
      setPage(1);
    } else if (!canReadAll && activeSection !== 'manual_pdf') {
      setActiveSection('manual_pdf');
      setSourceFilter('manual_pdf');
      setPage(1);
    }
  }, [canReadAll, activeSection]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Check whether historical Legacy Form (public_form) records exist so authorized roles can inspect them separately.
  useEffect(() => {
    if (!canReadAll) return undefined;
    let active = true;
    api.shortlister
      .listCandidates({ source: 'public_form' })
      .then((res) => {
        if (!active) return;
        const rows = Array.isArray(res?.candidates) ? res.candidates : [];
        setLegacyFormCount(rows.length);
      })
      .catch(() => {
        if (active) setLegacyFormCount(0);
      });
    return () => {
      active = false;
    };
  }, [canReadAll, activeSection]);

  // Auto-refresh while any public form candidate is processing AI analysis
  useEffect(() => {
    const hasProcessing = candidates.some((c) => c.status === 'processing');
    if (!hasProcessing) return undefined;
    const timer = setTimeout(() => {
      loadData();
    }, 5000);
    return () => clearTimeout(timer);
  }, [candidates, loadData]);

  const filteredCandidates = useMemo(() => {
    const q = search.trim().toLowerCase();
    const normalizedSource = String(sourceFilter || 'all').trim().toLowerCase();
    return candidates.filter((c) => {
      if (selectedJobId && c.jobId !== selectedJobId) return false;
      if (minScore > 0 && (Number(c.matchScore) || 0) < minScore) return false;
      if (statusFilter !== 'all' && (c.status || 'in_review') !== statusFilter) return false;
      if (normalizedSource && normalizedSource !== 'all') {
        const s = String(c.source || 'manual_pdf').trim().toLowerCase();
        if (normalizedSource === 'form_submissions') {
          if (s !== 'public_form' && !s.startsWith('google_sheets')) return false;
        } else if (normalizedSource === 'google_sheets') {
          if (!s.startsWith('google_sheets')) return false;
        } else if (s !== normalizedSource) {
          return false;
        }
      }
      if (q) {
        const haystack = [
          c.fullName,
          c.email || '',
          c.jobTitle,
          c.appliedPosition || '',
          ...(Array.isArray(c.skills) ? c.skills : []),
          ...(Array.isArray(c.matchedSkills) ? c.matchedSkills : []),
          ...(Array.isArray(c.partialSkills) ? c.partialSkills : []),
          ...(Array.isArray(c.submittedSkills) ? c.submittedSkills : []),
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [candidates, selectedJobId, minScore, statusFilter, sourceFilter, search]);

  const totalPages = Math.max(1, Math.ceil(filteredCandidates.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  const paginatedCandidates = useMemo(() => {
    const start = (currentPage - 1) * pageSize;
    return filteredCandidates.slice(start, start + pageSize);
  }, [filteredCandidates, currentPage, pageSize]);

  useEffect(() => {
    if (activeSection !== 'all') {
      peakRowHeightRef.current = 0;
      setDynamicPageSize(DEFAULT_PAGE_SIZE);
      return undefined;
    }

    const recalculatePageSize = (resetPeak = false) => {
      if (resetPeak) {
        peakRowHeightRef.current = 0;
      }
      if (typeof window === 'undefined' || window.innerWidth < 1200) {
        setDynamicPageSize(DEFAULT_PAGE_SIZE);
        return;
      }
      const cardEl = tableCardRef.current;
      if (!cardEl) return;

      const cardStyle = window.getComputedStyle(cardEl);
      const padTop = parseFloat(cardStyle.paddingTop) || 0;
      const padBottom = parseFloat(cardStyle.paddingBottom) || 0;
      const rowGap = parseFloat(cardStyle.rowGap || cardStyle.gap) || 10;
      const innerHeight = cardEl.clientHeight - padTop - padBottom;
      if (innerHeight <= 0) return;

      const filtersH = filtersRef.current?.offsetHeight || 0;
      const paginationH = paginationRef.current?.offsetHeight || ESTIMATED_PAGINATION_HEIGHT;
      const theadH =
        tableRef.current?.querySelector('thead')?.offsetHeight || ESTIMATED_THEAD_HEIGHT;

      const renderedRows = tableRef.current?.querySelectorAll('tbody tr');
      if (renderedRows && renderedRows.length > 0) {
        let maxRowH = 0;
        renderedRows.forEach((tr) => {
          const h = tr.getBoundingClientRect().height;
          if (h > maxRowH) maxRowH = h;
        });
        if (maxRowH > peakRowHeightRef.current) {
          peakRowHeightRef.current = maxRowH;
        }
      }

      const rowHeight = Math.max(44, Math.ceil(peakRowHeightRef.current || ESTIMATED_ROW_HEIGHT));
      const availableBodyHeight =
        innerHeight - filtersH - paginationH - theadH - rowGap * 2 - TABLE_HEIGHT_SAFETY_PX;
      const nextSize = Math.max(
        MIN_DYNAMIC_PAGE_SIZE,
        Math.min(MAX_DYNAMIC_PAGE_SIZE, Math.floor(availableBodyHeight / rowHeight))
      );
      setDynamicPageSize((prev) => (prev === nextSize ? prev : nextSize));
    };

    recalculatePageSize(false);

    const handleResize = () => recalculatePageSize(true);
    window.addEventListener('resize', handleResize);

    let observer = null;
    if (typeof ResizeObserver !== 'undefined' && tableCardRef.current) {
      observer = new ResizeObserver(() => recalculatePageSize(false));
      observer.observe(tableCardRef.current);
      if (filtersRef.current) observer.observe(filtersRef.current);
      if (paginationRef.current) observer.observe(paginationRef.current);
    }

    return () => {
      window.removeEventListener('resize', handleResize);
      if (observer) observer.disconnect();
    };
  }, [activeSection, loading, filteredCandidates.length, paginatedCandidates.length]);

  const selectedCandidate = useMemo(
    () =>
      filteredCandidates.find((c) => c.id === selectedId) ||
      candidates.find((c) => c.id === selectedId) ||
      paginatedCandidates[0] ||
      null,
    [filteredCandidates, candidates, selectedId, paginatedCandidates]
  );

  const handleDecision = async (candidateId, nextStatus) => {
    setActionBusyId(candidateId);
    setError('');
    try {
      await api.shortlister.updateDecision(candidateId, { status: nextStatus });
      setNotice(
        nextStatus === 'shortlisted'
          ? 'Candidate added to shortlist.'
          : nextStatus === 'rejected'
            ? 'Candidate marked as not shortlisted.'
            : 'Candidate moved to review.'
      );
      await loadData();
    } catch (err) {
      setError(err?.message || 'Could not update candidate status.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleRetryAnalysis = async (candidateId) => {
    setActionBusyId(candidateId);
    setError('');
    try {
      await api.shortlister.retryCandidate(candidateId);
      setNotice('Re-analysis completed.');
      await loadData();
    } catch (err) {
      setError(err?.message || 'Could not retry candidate analysis.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleConfirmDeleteCandidate = async () => {
    if (!deleteTarget?.id || deletingCandidate) return;
    setDeletingCandidate(true);
    setError('');
    setNotice('');
    try {
      await api.shortlister.deleteCandidate(deleteTarget.id);
      setNotice(`Deleted candidate "${deleteTarget.fullName}".`);
      if (selectedId === deleteTarget.id) setSelectedId(null);
      setDeleteTarget(null);
      await loadData();
      if (canReadAll) {
        api.shortlister
          .listCandidates({ source: 'public_form' })
          .then((res) => setLegacyFormCount(Array.isArray(res?.candidates) ? res.candidates.length : 0))
          .catch(() => {});
      }
    } catch (err) {
      setError(err?.message || 'Could not delete candidate.');
    } finally {
      setDeletingCandidate(false);
    }
  };

  const handleFileSelection = (fileList) => {
    const incoming = Array.from(fileList || []).filter((f) => {
      const isPdf = f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf');
      return isPdf && f.size <= 10 * 1024 * 1024;
    });
    if (incoming.length < (fileList?.length || 0)) {
      setError('Only PDF files up to 10 MB are accepted.');
    }
    setQueuedFiles((prev) => {
      const existingNames = new Set(prev.map((f) => `${f.name}:${f.size}`));
      return [...prev, ...incoming.filter((f) => !existingNames.has(`${f.name}:${f.size}`))];
    });
  };

  const handleOpenPdf = async (candidateId) => {
    setPdfBusyId(candidateId);
    setError('');
    try {
      const res = await fetchWithTimeout(
        api.shortlister.getPdfUrl(candidateId),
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
      setPdfBusyId(null);
    }
  };

  const handleRunShortlist = async (e) => {
    e.preventDefault();
    if (queuedFiles.length === 0) {
      setError('Please select at least one PDF resume.');
      return;
    }
    setUploading(true);
    setError('');
    setUploadResults([]);
    setUploadProgressText(`Uploading and analyzing ${queuedFiles.length} PDF(s)...`);
    try {
      let targetJobId = uploadJobId;
      if (uploadJobMode === 'new' || !targetJobId) {
        if (!newJobTitle.trim() || !newJobDesc.trim()) {
          setError('Job title and description are required.');
          setUploading(false);
          setUploadProgressText('');
          return;
        }
        const created = await api.shortlister.createJob({
          title: newJobTitle.trim(),
          description: newJobDesc.trim(),
          requiredSkills: newJobSkills
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          experienceRequirement: newJobExp.trim(),
        });
        targetJobId = created?.job?.id || created?.id;
        if (targetJobId) {
          setUploadJobId(targetJobId);
          setUploadJobMode('existing');
        }
      }

      const res = await api.shortlister.uploadResumes(targetJobId, queuedFiles);
      const results = Array.isArray(res?.results) ? res.results : [];
      setUploadResults(results);
      setQueuedFiles([]);
      const failedCount = results.filter((r) => r.status === 'failed').length;
      const dupCount = results.filter((r) => r.duplicate).length;
      setNotice(
        `Processed ${results.length || queuedFiles.length} resume(s)${
          dupCount ? ` (${dupCount} duplicate reused)` : ''
        }${failedCount ? ` (${failedCount} failed — retry available)` : ''}.`
      );
      await loadData();
    } catch (err) {
      setError(err?.message || 'Resume screening failed.');
    } finally {
      setUploading(false);
      setUploadProgressText('');
    }
  };

  return (
    <div className="page-scroll shortlister-page-fixed">
      <div className="shortlister-shell">
        {/* Top Header */}
        <header className="shortlister-header">
          <div className="shortlister-title-wrap">
            <div className="shortlister-icon-badge" aria-hidden="true">
              <FileCheck2 size={20} />
            </div>
            <div>
              <h1 className="shortlister-title">Resume Shortlister</h1>
              <p className="shortlister-subtitle">
                Upload PDF resumes to shortlist candidates with explainable AI scoring
              </p>
            </div>
          </div>

          <div className="shortlister-header-actions">
            <button
              type="button"
              className="btn-secondary"
              disabled={exportingExcel}
              title="Download multi-sheet Excel report with All Resumes, Shortlisted, Rejected, Failed / Errors, and Pending / Processing"
              onClick={() =>
                handleDownloadExcel({
                  source: canReadAll ? 'all' : 'manual_pdf',
                  scope: 'all',
                })
              }
            >
              <Download size={15} />
              <span>{exportingExcel ? 'Preparing...' : 'Download Excel'}</span>
            </button>
            {!isViewer && (
              <button
                type="button"
                className="btn-primary shortlister-run-btn"
                onClick={() => setUploadModalOpen(true)}
              >
                <Sparkles size={15} />
                <span>Run AI Shortlist</span>
              </button>
            )}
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

        {/* 4 Analytics Cards */}
        <section className="shortlister-kpi-grid" aria-label="Shortlisting Analytics">
          <div className="card shortlister-kpi-card">
            <div className="shortlister-kpi-top">
              <span className="shortlister-kpi-label">Total Applicants</span>
              <Users size={16} color="var(--text-muted)" />
            </div>
            <div className="shortlister-kpi-value">{stats.totalApplicants ?? 0}</div>
            <div className="shortlister-kpi-sub">
              {activeSection === 'google_sheets'
                ? 'Google Form submissions'
                : activeSection === 'manual_pdf'
                  ? 'Manual PDF uploads'
                  : activeSection === 'public_form'
                    ? 'Historical Legacy Form records'
                    : 'All candidates (across sources)'}
            </div>
          </div>

          <div className="card shortlister-kpi-card">
            <div className="shortlister-kpi-top">
              <span className="shortlister-kpi-label">Shortlisted</span>
              <CheckCircle2 size={16} color="#10B981" />
            </div>
            <div className="shortlister-kpi-value">{stats.shortlisted ?? 0}</div>
            <div className="shortlister-kpi-sub" style={{ color: '#059669' }}>
              {stats.totalApplicants > 0
                ? `${Math.round(((stats.shortlisted || 0) / stats.totalApplicants) * 100)}% of pool`
                : 'No applicants yet'}
            </div>
          </div>

          <div className="card shortlister-kpi-card">
            <div className="shortlister-kpi-top">
              <span className="shortlister-kpi-label">In Review</span>
              <Clock size={16} color="#D97706" />
            </div>
            <div className="shortlister-kpi-value">{stats.inReview ?? 0}</div>
            <div className="shortlister-kpi-sub">Pending recruiter decision</div>
          </div>

          <div className="card shortlister-kpi-card">
            <div className="shortlister-kpi-top">
              <span className="shortlister-kpi-label">Average Match Score</span>
              <Sparkles size={16} color="var(--accent-primary)" />
            </div>
            <div className="shortlister-kpi-value">
              {stats.averageMatchScore !== null && stats.averageMatchScore !== undefined
                ? `${stats.averageMatchScore}%`
                : '—'}
            </div>
            <div className="shortlister-kpi-sub">
              {stats.matchAccuracy !== null &&
              stats.matchAccuracy !== undefined &&
              (stats.verifiedOutcomeCount || 0) > 0
                ? `Match Accuracy: ${stats.matchAccuracy}% (${stats.verifiedOutcomeCount} verified)`
                : 'Match Accuracy: pending verified outcomes'}
            </div>
          </div>
        </section>

        {/* Section Separation Tabs: Google Form Submissions | Manual Uploads | Legacy Form | All Candidates */}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {canReadAll && (
              <button
                type="button"
                className={activeSection === 'google_sheets' ? 'btn-primary' : 'btn-secondary'}
                onClick={() => {
                  userSelectedTabRef.current = true;
                  setActiveSection('google_sheets');
                  setSourceFilter('google_sheets');
                  setPage(1);
                }}
              >
                <Users size={14} />
                <span>Google Form Submissions</span>
              </button>
            )}
            <button
              type="button"
              className={activeSection === 'manual_pdf' ? 'btn-primary' : 'btn-secondary'}
              onClick={() => {
                userSelectedTabRef.current = true;
                setActiveSection('manual_pdf');
                setSourceFilter('manual_pdf');
                setPage(1);
              }}
            >
              <Upload size={14} />
              <span>Manual Uploads</span>
            </button>
            {canReadAll && legacyFormCount > 0 && (
              <button
                type="button"
                className={activeSection === 'public_form' ? 'btn-primary' : 'btn-secondary'}
                onClick={() => {
                  userSelectedTabRef.current = true;
                  setActiveSection('public_form');
                  setSourceFilter('public_form');
                  setPage(1);
                }}
              >
                <Clock size={14} />
                <span>Legacy Form ({legacyFormCount})</span>
              </button>
            )}
            {canReadAll && (
              <button
                type="button"
                className={activeSection === 'all' ? 'btn-primary' : 'btn-secondary'}
                onClick={() => {
                  userSelectedTabRef.current = true;
                  setActiveSection('all');
                  setSourceFilter('all');
                  setPage(1);
                }}
              >
                <FileText size={14} />
                <span>All Candidates</span>
              </button>
            )}
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn-secondary"
              disabled={exportingExcel}
              onClick={() =>
                handleDownloadExcel({
                  source: activeSection,
                  scope: 'filtered',
                  jobId: selectedJobId || undefined,
                  search: search.trim() || undefined,
                  minScore: minScore > 0 ? minScore : undefined,
                  status: statusFilter !== 'all' ? statusFilter : undefined,
                })
              }
            >
              <Download size={14} />
              <span>Export Filtered (.xlsx)</span>
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={exportingExcel}
              onClick={() =>
                handleDownloadExcel({
                  source: activeSection,
                  scope: 'all',
                })
              }
            >
              <Download size={14} />
              <span>
                {activeSection === 'google_sheets'
                  ? 'Export Google Form (.xlsx)'
                  : activeSection === 'manual_pdf'
                    ? 'Export Manual (.xlsx)'
                    : activeSection === 'public_form'
                      ? 'Export Legacy Form (.xlsx)'
                      : 'Export All (.xlsx)'}
              </span>
            </button>
          </div>
        </div>

        {isProtectedOwner && activeSection === 'google_sheets' && (
          <div
            className="card"
            style={{
              padding: '12px 16px',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
              <strong>Main Admin:</strong> Manage the centralized Google Form integration and User/Admin accounts in the Admin Panel.
            </div>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => onOpenAdminPanel?.()}
            >
              <ExternalLink size={14} />
              <span>Manage in Admin Panel</span>
            </button>
          </div>
        )}

        {/* Main Workspace: Candidate Table + Quick Preview */}
        <div className="shortlister-main-grid">
          <section ref={tableCardRef} className="card shortlister-table-card" aria-label="Candidate List">
            {/* Filters */}
            <div ref={filtersRef} className="shortlister-filters">
              <div className="shortlister-search-wrap">
                <Search size={14} color="var(--text-muted)" />
                <input
                  type="text"
                  className="shortlister-search-input"
                  placeholder="Search candidates, skills..."
                  aria-label="Search candidates or skills"
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setPage(1);
                  }}
                />
              </div>

              <div className="shortlister-filter-group">
                <label className="shortlister-filter-label" htmlFor="sl-role-filter">
                  Role
                </label>
                <select
                  id="sl-role-filter"
                  className="form-input shortlister-select"
                  value={selectedJobId}
                  onChange={(e) => {
                    setSelectedJobId(e.target.value);
                    setPage(1);
                  }}
                >
                  <option value="">All Roles</option>
                  {jobs.map((j) => (
                    <option key={j.id} value={j.id}>
                      {j.title}
                    </option>
                  ))}
                </select>
              </div>

              <div className="shortlister-filter-group shortlister-slider-group">
                <label className="shortlister-filter-label" htmlFor="sl-min-score">
                  Min Score: {minScore}%+
                </label>
                <input
                  id="sl-min-score"
                  type="range"
                  min={0}
                  max={95}
                  step={5}
                  value={minScore}
                  onChange={(e) => {
                    setMinScore(Number(e.target.value));
                    setPage(1);
                  }}
                />
              </div>

              <div className="shortlister-filter-group">
                <label className="shortlister-filter-label" htmlFor="sl-status-filter">
                  Status
                </label>
                <select
                  id="sl-status-filter"
                  className="form-input shortlister-select"
                  value={statusFilter}
                  onChange={(e) => {
                    setStatusFilter(e.target.value);
                    setPage(1);
                  }}
                >
                  <option value="all">All</option>
                  <option value="shortlisted">Shortlisted</option>
                  <option value="in_review">In Review</option>
                  <option value="rejected">Not Shortlisted</option>
                  <option value="processing">Processing</option>
                  <option value="failed">Failed</option>
                </select>
              </div>
            </div>

            {/* Table / States */}
            {loading ? (
              <div className="shortlister-empty-state">
                <Loader2 size={22} className="spin" />
                <span>Loading candidate evaluations...</span>
              </div>
            ) : paginatedCandidates.length === 0 ? (
              <div className="shortlister-empty-state">
                <Upload size={26} color="var(--text-muted)" />
                <div style={{ fontWeight: 600, fontSize: 14.5, color: 'var(--text-primary)' }}>
                  No candidates evaluated yet
                </div>
                <p style={{ maxWidth: 420, margin: 0, fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  Click <strong>Run AI Shortlist</strong> to create a job role and upload one or more
                  PDF resumes for evidence-based rubric scoring.
                </p>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'center' }}>
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => setUploadModalOpen(true)}
                  >
                    <Plus size={14} />
                    <span>Upload Resumes &amp; Run AI Shortlist</span>
                  </button>
                  {import.meta.env.DEV && (
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => onOpenCandidate?.('dev-preview')}
                    >
                      <ExternalLink size={14} />
                      <span>Preview Match Details (Dev Fixture)</span>
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <>
                <div className="shortlister-table-scroll">
                  <table ref={tableRef} className="shortlister-table">
                    <thead>
                      <tr>
                        <th>Candidate Name</th>
                        <th>Role / Skills</th>
                        <th>Experience</th>
                        <th>AI Match Score</th>
                        <th>Resume</th>
                        <th>Source &amp; Sync</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {paginatedCandidates.map((c) => {
                        const isSelected = selectedCandidate?.id === c.id;
                        const tone = getScoreTone(c.matchScore);
                        const statusMeta = getStatusBadge(c.status, c.analysisError, isJobNotConfiguredCandidate(c));
                        const isBusy = actionBusyId === c.id;
                        return (
                          <tr
                            key={c.id}
                            className={isSelected ? 'selected' : ''}
                            onClick={() => setSelectedId(c.id)}
                          >
                            <td>
                              <div className="shortlister-cand-name">{c.fullName || 'Unnamed Candidate'}</div>
                              <span
                                className="shortlister-status-pill"
                                style={{ background: statusMeta.bg, color: statusMeta.color }}
                              >
                                {statusMeta.label}
                              </span>
                            </td>
                            <td>
                              <div className="shortlister-role-title">
                                {c.appliedPosition || c.jobTitle || 'Role N/A'}
                              </div>
                              <div className="shortlister-skills-line">
                                {(c.matchedSkills?.length ? c.matchedSkills : c.submittedSkills || c.skills || []).slice(0, 3).join(', ') || 'No skills extracted'}
                              </div>
                            </td>
                            <td>{c.experienceLabel || 'Not specified'}</td>
                            <td>
                              {c.status === 'processing' ? (
                                <span style={{ fontSize: 12, color: '#4F46E5', fontWeight: 600 }}>
                                  Processing...
                                </span>
                              ) : c.status === 'failed' ? (
                                isJobNotConfiguredCandidate(c) ? (
                                  <span
                                    title={c.analysisError}
                                    style={{ fontSize: 12, color: '#B45309', fontWeight: 600 }}
                                  >
                                    Role Req. Missing
                                  </span>
                                ) : isScannedPdfCandidate(c) ? (
                                  <span
                                    title={c.analysisError}
                                    style={{ fontSize: 12, color: '#B45309', fontWeight: 600 }}
                                  >
                                    Scanned PDF
                                  </span>
                                ) : isDriveAccessErrorCandidate(c) ? (
                                  <span
                                    title={
                                      c.analysisError ||
                                      'Share the Google Form file upload folder with the Service Account as Viewer, then click Retry.'
                                    }
                                    style={{
                                      display: 'inline-block',
                                      fontSize: 11.5,
                                      color: '#B45309',
                                      fontWeight: 600,
                                      background: 'rgba(245, 158, 11, 0.14)',
                                      padding: '2px 7px',
                                      borderRadius: 6,
                                    }}
                                  >
                                    Drive 404 / Share Needed
                                  </span>
                                ) : (
                                  <span style={{ fontSize: 12, color: '#DC2626', fontWeight: 600 }}>
                                    Failed
                                  </span>
                                )
                              ) : (
                                <div className="shortlister-score-cell">
                                  <span style={{ color: tone.color, fontWeight: 700, fontSize: 12.5 }}>
                                    {Math.round(Number(c.matchScore) || 0)}% Match
                                  </span>
                                  <div className="shortlister-score-track">
                                    <div
                                      className="shortlister-score-fill"
                                      style={{
                                        width: `${Math.min(100, Math.max(0, Number(c.matchScore) || 0))}%`,
                                        background: tone.color,
                                      }}
                                    />
                                  </div>
                                </div>
                              )}
                            </td>
                            <td onClick={(e) => e.stopPropagation()}>
                              {c.hasPdf !== false ? (
                                <button
                                  type="button"
                                  className="btn-ghost shortlister-pdf-btn"
                                  disabled={pdfBusyId === c.id}
                                  onClick={() => handleOpenPdf(c.id)}
                                >
                                  {pdfBusyId === c.id ? (
                                    <Loader2 size={13} className="spin" />
                                  ) : (
                                    <FileText size={13} />
                                  )}
                                  <span>View PDF</span>
                                </button>
                              ) : (
                                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>—</span>
                              )}
                            </td>
                            <td>
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
                                  <span
                                    className={`shortlister-sync-pill ${
                                      c.source === 'public_form' || String(c.source || '').startsWith('google_sheets')
                                        ? 'synced'
                                        : ''
                                    }`}
                                  >
                                    {String(c.source || '').startsWith('google_sheets')
                                      ? 'Google Form'
                                      : c.source === 'public_form'
                                        ? 'Legacy Form'
                                        : 'Manual PDF'}
                                  </span>
                                  {c.appliedAt && (
                                    <span style={{ fontSize: 11, color: 'var(--text-muted)', paddingLeft: 2, whiteSpace: 'nowrap' }}>
                                      {String(c.appliedAt).slice(0, 10)}
                                    </span>
                                  )}
                                </div>
                            </td>
                            <td onClick={(e) => e.stopPropagation()}>
                              <div className="shortlister-row-actions">
                                {isViewer ? (
                                  <button
                                    type="button"
                                    className="btn-secondary shortlister-act-btn"
                                    onClick={() => onOpenCandidate?.(c.id)}
                                  >
                                    <span>View Details</span>
                                  </button>
                                ) : c.status === 'failed' ? (
                                  isScannedPdfCandidate(c) ? (
                                    <span
                                      title={c.analysisError}
                                      style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        height: 29,
                                        fontSize: 11.5,
                                        color: '#B45309',
                                        fontWeight: 600,
                                        padding: '0 10px',
                                        borderRadius: 7,
                                        background: 'rgba(245, 158, 11, 0.12)',
                                        whiteSpace: 'nowrap',
                                      }}
                                    >
                                      Text PDF needed
                                    </span>
                                  ) : (
                                    <button
                                      type="button"
                                      className="btn-secondary shortlister-act-btn"
                                      disabled={isBusy}
                                      onClick={() => handleRetryAnalysis(c.id)}
                                    >
                                      <RefreshCw size={12} />
                                      <span>Retry</span>
                                    </button>
                                  )
                                ) : (
                                  <>
                                    <button
                                      type="button"
                                      className="shortlister-btn-shortlist"
                                      disabled={isBusy}
                                      onClick={() => handleDecision(c.id, 'shortlisted')}
                                    >
                                      <Star size={12} />
                                      <span>Shortlist</span>
                                    </button>
                                    <button
                                      type="button"
                                      className="shortlister-btn-review"
                                      disabled={isBusy}
                                      title="Move to Further Review"
                                      onClick={() => handleDecision(c.id, 'in_review')}
                                    >
                                      Review
                                    </button>
                                    <button
                                      type="button"
                                      className="shortlister-btn-reject"
                                      disabled={isBusy}
                                      onClick={() => handleDecision(c.id, 'rejected')}
                                    >
                                      Reject
                                    </button>
                                  </>
                                )}
                                {isProtectedOwner && (
                                  <button
                                    type="button"
                                    className="btn-ghost"
                                    disabled={isBusy || deletingCandidate}
                                    title="Delete Candidate"
                                    aria-label={`Delete ${c.fullName || 'candidate'}`}
                                    style={{
                                      padding: 5,
                                      color: '#DC2626',
                                      marginLeft: 2,
                                      flexShrink: 0,
                                    }}
                                    onClick={() => setDeleteTarget(c)}
                                  >
                                    <Trash2 size={14} />
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Pagination */}
                <div ref={paginationRef} className="shortlister-pagination">
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    Showing {(currentPage - 1) * pageSize + 1}–
                    {Math.min(currentPage * pageSize, filteredCandidates.length)} of{' '}
                    {filteredCandidates.length} candidates
                  </span>
                  <div className="shortlister-page-btns">
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={currentPage <= 1}
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                      aria-label="Previous page"
                    >
                      <ChevronLeft size={14} />
                    </button>
                    {Array.from({ length: totalPages }, (_, i) => i + 1)
                      .slice(Math.max(0, currentPage - 3), Math.max(0, currentPage - 3) + 5)
                      .map((pNum) => (
                        <button
                          key={pNum}
                          type="button"
                          className={`shortlister-page-num ${pNum === currentPage ? 'active' : ''}`}
                          onClick={() => setPage(pNum)}
                        >
                          {pNum}
                        </button>
                      ))}
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={currentPage >= totalPages}
                      onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                      aria-label="Next page"
                    >
                      <ChevronRight size={14} />
                    </button>
                  </div>
                </div>
              </>
            )}
          </section>

          {/* Right-side Candidate Quick Preview */}
          <aside className="card shortlister-preview-card" aria-label="Candidate Quick Preview">
            <div className="shortlister-preview-header">Candidate Quick Preview</div>
            {!selectedCandidate ? (
              <div className="shortlister-preview-empty">
                <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>
                  Select a candidate from the list to inspect their AI match summary, skills fit, and
                  key strengths.
                </p>
              </div>
            ) : (
              <>
              <div className="shortlister-preview-body">
                <div>
                  <h2 className="shortlister-preview-name">{selectedCandidate.fullName}</h2>
                  <div className="shortlister-preview-meta">
                    {getDisplayRole(selectedCandidate)}
                    {selectedCandidate.experienceLabel ? ` • ${selectedCandidate.experienceLabel}` : ''}
                  </div>
                </div>

                {selectedCandidate.status === 'failed' ? (
                  <div
                    className="alert alert-error"
                    style={{ margin: 0, padding: '8px 12px', fontSize: 12.5 }}
                  >
                    <AlertCircle size={15} />
                    <span>{selectedCandidate.analysisError || 'AI analysis failed.'}</span>
                  </div>
                ) : (
                  <div className="shortlister-preview-score-pill">
                    <CheckCircle2 size={15} color="#059669" />
                    <span>
                      {Math.round(Number(selectedCandidate.matchScore) || 0)}% Match Score (
                      {getScoreTone(selectedCandidate.matchScore).label})
                    </span>
                  </div>
                )}

                <div>
                  <div className="shortlister-preview-section-title">AI Summary</div>
                  <p className="shortlister-preview-summary">
                    {selectedCandidate.aiSummary || 'No AI summary generated yet.'}
                  </p>
                </div>

                <div>
                  <div className="shortlister-preview-section-title">Skills Match</div>
                  <div className="shortlister-chip-wrap">
                    {(selectedCandidate.matchedSkills || selectedCandidate.skills || [])
                      .slice(0, 8)
                      .map((skill) => (
                        <span key={skill} className="shortlister-skill-chip">
                          {skill}
                        </span>
                      ))}
                    {(selectedCandidate.matchedSkills || selectedCandidate.skills || []).length === 0 && (
                      <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                        No matched skills recorded
                      </span>
                    )}
                  </div>
                </div>

                <div>
                  <div className="shortlister-preview-section-title">Key Strengths</div>
                  <ul className="shortlister-strengths-list">
                    {(selectedCandidate.keyStrengths || []).slice(0, 4).map((item, idx) => (
                      <li key={idx}>
                        <Check size={14} color="#10B981" style={{ flexShrink: 0, marginTop: 3 }} />
                        <span>{item}</span>
                      </li>
                    ))}
                    {(!selectedCandidate.keyStrengths || selectedCandidate.keyStrengths.length === 0) && (
                      <li style={{ color: 'var(--text-muted)' }}>Open full profile for detailed breakdown</li>
                    )}
                  </ul>
                </div>

                {Array.isArray(selectedCandidate.missingSkills) && selectedCandidate.missingSkills.length > 0 && (
                  <div className="shortlister-preview-extra">
                    <div className="shortlister-preview-section-title">Missing Skills</div>
                    <div className="shortlister-chip-wrap">
                      {selectedCandidate.missingSkills.slice(0, 6).map((skill) => (
                        <span key={skill} className="shortlister-skill-chip missing">
                          {skill}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {selectedCandidate.educationSummary &&
                  !/^not specified/i.test(String(selectedCandidate.educationSummary).trim()) && (
                    <div className="shortlister-preview-extra">
                      <div className="shortlister-preview-section-title">Education</div>
                      <p className="shortlister-preview-edu">{selectedCandidate.educationSummary}</p>
                    </div>
                  )}
              </div>

              <div className="shortlister-preview-actions">
                  {!isViewer && (selectedCandidate.status === 'failed' ? (
                    isScannedPdfCandidate(selectedCandidate) ? (
                      <div
                        style={{
                          padding: '9px 12px',
                          borderRadius: 8,
                          background: 'rgba(245, 158, 11, 0.12)',
                          color: '#92400E',
                          fontSize: 12,
                          textAlign: 'center',
                          fontWeight: 500,
                        }}
                      >
                        Retry unavailable — ask the candidate to upload a text-based PDF.
                      </div>
                    ) : (
                      <>
                        {isDriveAccessErrorCandidate(selectedCandidate) && (
                          <div
                            style={{
                              padding: '8px 11px',
                              borderRadius: 8,
                              background: 'rgba(245, 158, 11, 0.12)',
                              color: '#92400E',
                              fontSize: 12,
                              lineHeight: 1.4,
                              marginBottom: 8,
                            }}
                          >
                            <strong>Google Drive access needed:</strong> Share the Google Form file upload folder with the configured Service Account as Viewer, then click Retry Analysis.
                          </div>
                        )}
                        <button
                          type="button"
                          className="btn-primary"
                          style={{ width: '100%', justifyContent: 'center' }}
                          disabled={actionBusyId === selectedCandidate.id}
                          onClick={() => handleRetryAnalysis(selectedCandidate.id)}
                        >
                          <RefreshCw size={14} />
                          <span>Retry Analysis</span>
                        </button>
                      </>
                    )
                  ) : (
                    <button
                      type="button"
                      className="btn-primary"
                      style={{ width: '100%', justifyContent: 'center' }}
                      disabled={actionBusyId === selectedCandidate.id}
                      onClick={() => handleDecision(selectedCandidate.id, 'shortlisted')}
                    >
                      <span>Move to Shortlist</span>
                    </button>
                  ))}
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ width: '100%', justifyContent: 'center' }}
                    onClick={() => onOpenCandidate?.(selectedCandidate.id)}
                  >
                    <span>View Full Profile</span>
                    <ExternalLink size={13} />
                  </button>
              </div>
              </>
            )}
          </aside>
        </div>
      </div>

      {/* Candidate Delete Confirmation Modal (Main Admin only) */}
      {deleteTarget && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Delete Candidate Confirmation"
          onClick={() => !deletingCandidate && setDeleteTarget(null)}
        >
          <div
            className="card shortlister-modal"
            style={{ maxWidth: 440 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="shortlister-modal-head">
              <h3 style={{ color: '#DC2626', display: 'flex', alignItems: 'center', gap: 8 }}>
                <Trash2 size={17} />
                <span>Delete Candidate</span>
              </h3>
              <button
                type="button"
                className="btn-ghost"
                disabled={deletingCandidate}
                onClick={() => setDeleteTarget(null)}
                aria-label="Close modal"
              >
                <X size={16} />
              </button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 13.5 }}>
              <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
                This action permanently deletes the selected candidate record from Gnanesh AI.
                Original Google Drive files and shared Google Form responses are <strong>not</strong> deleted.
              </p>
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: '1px solid var(--border-subtle)',
                  background: 'var(--bg-elevated)',
                }}
              >
                <div style={{ fontWeight: 700 }}>{deleteTarget.fullName || 'Unnamed Candidate'}</div>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  Applied Role: <strong>{getDisplayRole(deleteTarget)}</strong>
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={deletingCandidate}
                  onClick={() => setDeleteTarget(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={deletingCandidate}
                  onClick={handleConfirmDeleteCandidate}
                  style={{
                    background: '#DC2626',
                    color: '#fff',
                    border: 'none',
                    borderRadius: 8,
                    padding: '8px 14px',
                    fontSize: 13,
                    fontWeight: 600,
                    cursor: deletingCandidate ? 'not-allowed' : 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  {deletingCandidate ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}
                  <span>{deletingCandidate ? 'Deleting...' : 'Confirm Delete'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Run AI Shortlist / Bulk PDF Upload Modal */}
      {uploadModalOpen && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Run AI Shortlist">
          <div className="card shortlister-modal">
            <div className="shortlister-modal-head">
              <h3>Run AI Resume Shortlist</h3>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setUploadModalOpen(false)}
                aria-label="Close modal"
              >
                <X size={16} />
              </button>
            </div>

            <form onSubmit={handleRunShortlist} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              {jobs.length > 0 && (
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className={uploadJobMode === 'existing' ? 'btn-primary' : 'btn-secondary'}
                    onClick={() => setUploadJobMode('existing')}
                  >
                    Existing Job
                  </button>
                  <button
                    type="button"
                    className={uploadJobMode === 'new' ? 'btn-primary' : 'btn-secondary'}
                    onClick={() => setUploadJobMode('new')}
                  >
                    Create New Job
                  </button>
                </div>
              )}

              {uploadJobMode === 'existing' && jobs.length > 0 ? (
                <div className="form-field">
                  <label className="form-label" htmlFor="sl-upload-job">
                    Target Job Opening
                  </label>
                  <select
                    id="sl-upload-job"
                    className="form-input"
                    value={uploadJobId}
                    onChange={(e) => setUploadJobId(e.target.value)}
                  >
                    {jobs.map((j) => (
                      <option key={j.id} value={j.id}>
                        {j.title}
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <>
                  <div className="form-field">
                    <label className="form-label" htmlFor="sl-new-job-title">
                      Job Title
                    </label>
                    <input
                      id="sl-new-job-title"
                      type="text"
                      className="form-input"
                      placeholder="e.g. Senior React Engineer"
                      value={newJobTitle}
                      onChange={(e) => setNewJobTitle(e.target.value)}
                      required
                    />
                  </div>
                  <div className="form-field">
                    <label className="form-label" htmlFor="sl-new-job-desc">
                      Job Description &amp; Key Requirements
                    </label>
                    <textarea
                      id="sl-new-job-desc"
                      rows={3}
                      className="form-input"
                      placeholder="Paste role responsibilities, technical stack, and qualifications..."
                      value={newJobDesc}
                      onChange={(e) => setNewJobDesc(e.target.value)}
                      required
                    />
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                    <div className="form-field">
                      <label className="form-label" htmlFor="sl-new-job-skills">
                        Required Skills (comma-separated)
                      </label>
                      <input
                        id="sl-new-job-skills"
                        type="text"
                        className="form-input"
                        placeholder="React, TypeScript, Node.js"
                        value={newJobSkills}
                        onChange={(e) => setNewJobSkills(e.target.value)}
                      />
                    </div>
                    <div className="form-field">
                      <label className="form-label" htmlFor="sl-new-job-exp">
                        Experience Required
                      </label>
                      <input
                        id="sl-new-job-exp"
                        type="text"
                        className="form-input"
                        placeholder="3+ years"
                        value={newJobExp}
                        onChange={(e) => setNewJobExp(e.target.value)}
                      />
                    </div>
                  </div>
                </>
              )}

              <div className="form-field">
                <label className="form-label" htmlFor="sl-pdf-files">
                  Upload Resume PDFs (Single or Bulk, max 10 MB each)
                </label>
                <input
                  id="sl-pdf-files"
                  type="file"
                  accept="application/pdf,.pdf"
                  multiple
                  className="form-input"
                  onChange={(e) => handleFileSelection(e.target.files)}
                />
                {queuedFiles.length > 0 && (
                  <div className="shortlister-file-queue">
                    {queuedFiles.map((f) => (
                      <div key={`${f.name}-${f.size}`} className="shortlister-queued-file">
                        <span>
                          {f.name} ({Math.round(f.size / 1024)} KB)
                        </span>
                        <button
                          type="button"
                          className="btn-ghost"
                          onClick={() =>
                            setQueuedFiles((prev) => prev.filter((item) => item !== f))
                          }
                          aria-label={`Remove ${f.name}`}
                        >
                          <X size={13} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {uploadProgressText && (
                <div className="alert" role="status" style={{ fontSize: 12.5 }}>
                  <Loader2 size={14} className="spin" />
                  <span>{uploadProgressText}</span>
                </div>
              )}

              {uploadResults.length > 0 && (
                <div className="shortlister-upload-results">
                  {uploadResults.map((r, idx) => (
                    <div key={idx} className="shortlister-upload-result-row">
                      <span>{r.filename}</span>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontWeight: 600 }}>
                        {r.status === 'failed' ? (
                          <>
                            <span style={{ color: '#DC2626' }}>Failed: {r.error}</span>
                            {r.candidateId && (
                              <button
                                type="button"
                                className="btn-secondary"
                                style={{ padding: '2px 8px', fontSize: 11 }}
                                onClick={() => handleRetryAnalysis(r.candidateId)}
                              >
                                Retry
                              </button>
                            )}
                          </>
                        ) : r.duplicate ? (
                          <span style={{ color: '#D97706' }}>
                            Duplicate ({r.matchScore ?? 0}%)
                          </span>
                        ) : (
                          <span style={{ color: '#059669' }}>{r.matchScore ?? 0}%</span>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setUploadModalOpen(false)}
                >
                  Cancel
                </button>
                <button type="submit" className="btn-primary" disabled={uploading}>
                  {uploading ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
                  <span>{uploading ? 'Analyzing Resumes...' : 'Analyze & Shortlist'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
