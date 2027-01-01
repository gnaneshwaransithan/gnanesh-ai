import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Check,
  Code2,
  Download,
  FileCode2,
  Folder,
  FolderGit2,
  LayoutGrid,
  List,
  Pencil,
  Plus,
  Rocket,
  RotateCcw,
  Search,
  Star,
  Trash2,
} from 'lucide-react';

const PINNED_STORAGE_KEY = 'gnanesh_ai_pinned_projects_v1';
const DELETED_STORAGE_KEY = 'gnanesh_ai_deleted_projects_v1';

const SMART_WORKSPACES = [
  { id: 'code', label: 'Code Projects', icon: '💻' },
  { id: 'docs', label: 'Document Workspaces', icon: '📄' },
  { id: 'creative', label: 'Creative Studios', icon: '🎨' },
  { id: 'audits', label: 'Site Audits', icon: '🔍' },
  { id: 'writing', label: 'Language & Writing', icon: '✍️' },
  { id: 'deleted', label: 'Deleted', icon: '🗑️' },
];

function formatBytes(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getProjectBytes(proj) {
  const files = Array.isArray(proj?.files) ? proj.files : [];
  return files.reduce((sum, f) => sum + String(f?.content || '').length, 0);
}

function getProjectTags(proj) {
  const files = Array.isArray(proj?.files) ? proj.files : [];
  const exts = new Set();
  for (const f of files) {
    const name = String(f?.name || f?.path || '');
    const m = name.match(/\.([a-zA-Z0-9]+)$/);
    if (m) exts.add(m[1].toUpperCase());
  }
  return Array.from(exts).slice(0, 5);
}

function getProjectCategory(proj) {
  const type = String(proj?.type || proj?.category || '').toLowerCase();
  if (type.includes('doc')) return 'docs';
  if (type.includes('image') || type.includes('creative')) return 'creative';
  if (type.includes('audit')) return 'audits';
  if (type.includes('writ') || type.includes('lang')) return 'writing';
  if (proj?.deleted) return 'deleted';
  return 'code';
}

function loadPinnedIds() {
  try {
    const raw = localStorage.getItem(PINNED_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function loadDeletedIds() {
  try {
    const raw = localStorage.getItem(DELETED_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export default function ProjectsPage({ projects = [], onOpenProject, onDeleteProject, onImportProjects, health }) {
  const dbLabel =
    health?.database === 'postgresql'
      ? health?.dbTarget === 'local'
        ? 'Local PostgreSQL'
        : 'PostgreSQL'
      : health?.database === 'sqlite'
        ? 'Local SQLite'
        : 'Database';
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState('recent');
  const [viewMode, setViewMode] = useState('cards');
  const [smartFilter, setSmartFilter] = useState('code');
  const [pinnedIds, setPinnedIds] = useState(loadPinnedIds);
  const [deletedIds, setDeletedIds] = useState(loadDeletedIds);
  const [selectedId, setSelectedId] = useState('');
  const [importNotice, setImportNotice] = useState('');
  const [storageEstimate, setStorageEstimate] = useState({ usage: 0, quota: 0 });
  const importInputRef = useRef(null);

  useEffect(() => {
    let active = true;
    async function readStorage() {
      try {
        if (navigator?.storage?.estimate) {
          const est = await navigator.storage.estimate();
          if (active) {
            setStorageEstimate({
              usage: Number(est?.usage || 0),
              quota: Number(est?.quota || 0),
            });
          }
        }
      } catch {
        // ignore storage estimate errors
      }
    }
    readStorage();
    return () => {
      active = false;
    };
  }, [projects]);

  useEffect(() => {
    try {
      localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(pinnedIds));
    } catch {
      // ignore storage errors
    }
  }, [pinnedIds]);

  useEffect(() => {
    try {
      localStorage.setItem(DELETED_STORAGE_KEY, JSON.stringify(deletedIds));
    } catch {
      // ignore storage errors
    }
  }, [deletedIds]);

  const togglePin = (id) => {
    setPinnedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const moveProjectToDeleted = (id) => {
    setDeletedIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
    setPinnedIds((prev) => prev.filter((x) => x !== id));
    if (selectedId === id) setSelectedId('');
  };

  const restoreDeletedProject = (id) => {
    setDeletedIds((prev) => prev.filter((x) => x !== id));
    if (selectedId === id) setSelectedId('');
  };

  const permanentlyDeleteProject = (id) => {
    setDeletedIds((prev) => prev.filter((x) => x !== id));
    setPinnedIds((prev) => prev.filter((x) => x !== id));
    if (selectedId === id) setSelectedId('');
    onDeleteProject?.(id);
  };

  const stats = useMemo(() => {
    let totalBytes = 0;
    let totalFiles = 0;
    let activeProjects = 0;
    const categoryCounts = {
      code: 0,
      docs: 0,
      creative: 0,
      audits: 0,
      writing: 0,
      deleted: 0,
    };
    for (const p of projects) {
      const isDel = deletedIds.includes(p.id);
      if (isDel) {
        categoryCounts.deleted += 1;
        continue;
      }
      activeProjects += 1;
      totalBytes += getProjectBytes(p);
      totalFiles += Array.isArray(p.files) ? p.files.length : 0;
      const cat = getProjectCategory(p);
      categoryCounts[cat] = (categoryCounts[cat] || 0) + 1;
    }
    return {
      totalProjects: activeProjects,
      totalBytes,
      totalFiles,
      pinnedCount: projects.filter((p) => !deletedIds.includes(p.id) && pinnedIds.includes(p.id)).length,
      categoryCounts,
    };
  }, [projects, pinnedIds, deletedIds]);

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    let list = projects.filter((p) => {
      const isDel = deletedIds.includes(p.id);
      if (smartFilter === 'deleted') {
        if (!isDel) return false;
      } else {
        if (isDel) return false;
        if (smartFilter !== 'all' && getProjectCategory(p) !== smartFilter) return false;
      }
      if (!q) return true;
      const nameMatch = String(p.name || '').toLowerCase().includes(q);
      const descMatch = String(p.description || '').toLowerCase().includes(q);
      const fileMatch = (p.files || []).some((f) =>
        String(f?.name || f?.path || '').toLowerCase().includes(q)
      );
      return nameMatch || descMatch || fileMatch;
    });

    if (sortBy === 'name') {
      list = [...list].sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
    } else if (sortBy === 'files') {
      list = [...list].sort((a, b) => (b.files?.length || 0) - (a.files?.length || 0));
    }
    return list;
  }, [projects, searchQuery, sortBy, smartFilter, deletedIds]);

  const selectedProject =
    filteredProjects.find((p) => p.id === selectedId) || filteredProjects[0] || null;

  const storageCircumference = 2 * Math.PI * 17;
  const effectiveUsage = Math.max(storageEstimate.usage || 0, stats.totalBytes);
  const effectiveQuota = storageEstimate.quota > 0 ? storageEstimate.quota : 50 * 1024 * 1024;
  const rawStorageRatio = effectiveQuota > 0 ? effectiveUsage / effectiveQuota : 0;
  const visualStorageRatio =
    effectiveUsage <= 0 ? 0 : Math.max(0.04, Math.min(1, rawStorageRatio));
  const storageDashOffset = storageCircumference * (1 - visualStorageRatio);

  const handleExportJson = (targetProjects, suffix = 'json') => {
    const blob = new Blob([JSON.stringify(targetProjects, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = Array.isArray(targetProjects)
      ? `gnanesh-ai-projects-backup.${suffix}`
      : `${String(targetProjects?.name || 'project').replace(/[^a-z0-9-_]+/gi, '_')}.${suffix}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleImportFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const isArray = Array.isArray(parsed);
      const rawList = isArray ? parsed : [parsed];
      const validList = rawList
        .filter((item) => item && typeof item === 'object' && (item.name || Array.isArray(item.files)))
        .slice(0, 50)
        .map((item, idx) => ({
          name: String(item.name || (rawList.length === 1 ? file.name.replace(/\.json$/i, '') : `Imported Project ${idx + 1}`)).trim().slice(0, 120),
          files: Array.isArray(item.files) ? item.files : [],
          activeFile: typeof item.activeFile === 'string' ? item.activeFile : '',
        }));

      if (validList.length === 0) {
        setImportNotice('Selected file does not contain valid workspace JSON.');
        return;
      }

      if (isArray && validList.length > 1 && typeof onImportProjects === 'function') {
        const result = await onImportProjects(validList);
        const skipped = Math.max(0, rawList.length - validList.length);
        const imported = Number(result?.imported) || 0;
        const failed = Number(result?.failed) || 0;
        if (result?.persisted) {
          setImportNotice(
            `Imported ${imported} of ${rawList.length} project(s)` +
              (failed > 0 ? ` (${failed} failed)` : '') +
              (skipped > 0 ? ` (${skipped} invalid or over 50-project limit skipped)` : '') +
              '.'
          );
          return;
        }
        onOpenProject?.({
          id: null,
          name: validList[0].name,
          files: validList[0].files,
          activeFile: validList[0].activeFile,
        });
        setImportNotice(
          result?.message ||
            `Opened "${validList[0].name}" (1 of ${rawList.length}). Sign in to save all imported projects.`
        );
        return;
      }

      const candidate = validList[0];
      onOpenProject?.({
        id: null,
        name: candidate.name,
        files: candidate.files,
        activeFile: candidate.activeFile,
      });
      setImportNotice(
        isArray && rawList.length > 1
          ? `Opened "${candidate.name}" (1 of ${rawList.length} projects in backup).`
          : ''
      );
    } catch {
      setImportNotice('Could not parse selected file. Exported JSON backups can be imported directly.');
    }
  };

  return (
    <div className="page-scroll">
      <div className="projects-shell">
        {/* Header */}
        <header className="projects-header">
          <div className="projects-header-left">
            <div className="projects-header-badge">
              <Archive size={20} color="#6366F1" />
            </div>
            <div>
              <h1 className="projects-title">Saved Projects</h1>
              <p className="projects-subtitle">
                Multi-file workspaces saved in {dbLabel}. Open any project to resume editing,
                testing, and AI analysis.
              </p>
            </div>
          </div>

          <div className="projects-header-actions">
            <input
              ref={importInputRef}
              type="file"
              accept=".json,application/json"
              style={{ display: 'none' }}
              onChange={handleImportFile}
            />
            <button
              type="button"
              className="btn-secondary projects-import-btn"
              onClick={() => importInputRef.current?.click()}
            >
              <Download size={14} />
              <span>Import Project (.json)</span>
            </button>
            <button
              type="button"
              className="btn-primary projects-create-btn"
              onClick={() =>
                onOpenProject?.({
                  id: null,
                  name: 'New Workspace',
                  files: [],
                })
              }
            >
              <Plus size={14} />
              <span>Create New Project</span>
            </button>
          </div>
        </header>

        {importNotice && (
          <div className="projects-import-notice">
            <span>{importNotice}</span>
            <button type="button" onClick={() => setImportNotice('')}>
              Dismiss
            </button>
          </div>
        )}

        {/* Top 4 KPI Cards */}
        <div className="projects-kpi-grid">
          <div className="card projects-kpi-card">
            <div className="projects-kpi-top">
              <span>Total Projects</span>
              <Folder size={15} color="#64748B" />
            </div>
            <strong>{stats.totalProjects} Saved</strong>
          </div>

          <div className="card projects-kpi-card">
            <div className="projects-kpi-top">
              <span>Storage Used</span>
              <span className="projects-kpi-pill">{dbLabel}</span>
            </div>
            <strong>{formatBytes(stats.totalBytes)}</strong>
          </div>

          <div className="card projects-kpi-card">
            <div className="projects-kpi-top">
              <span>Workspace Types</span>
            </div>
            <strong>Code, Docs, Images, Audits</strong>
          </div>

          <div className="card projects-kpi-card">
            <div className="projects-kpi-top">
              <span>Storage Status</span>
            </div>
            <strong className="projects-kpi-status">
              <span>Saved to {dbLabel}</span>
              <Check size={16} color="#16A34A" strokeWidth={2.5} />
            </strong>
          </div>
        </div>

        {/* 3-Column Workspace */}
        <div className="projects-grid">
          {/* LEFT SIDEBAR */}
          <aside className="projects-sidebar">
            <section className="card projects-side-card projects-storage-card">
              <div className="projects-side-title">Storage &amp; Sync Status</div>
              <div className="projects-storage-hero" title={storageEstimate.quota > 0 ? `${formatBytes(effectiveUsage)} of ${formatBytes(storageEstimate.quota)} site storage` : undefined}>
                <svg className="projects-storage-ring" viewBox="0 0 44 44" aria-hidden="true">
                  <circle
                    cx="22"
                    cy="22"
                    r="17"
                    fill="none"
                    stroke="#E2E8F0"
                    strokeWidth="4.5"
                  />
                  <circle
                    cx="22"
                    cy="22"
                    r="17"
                    fill="none"
                    stroke="url(#projectsRingGrad)"
                    strokeWidth="4.5"
                    strokeLinecap="round"
                    strokeDasharray={storageCircumference}
                    strokeDashoffset={storageDashOffset}
                    transform="rotate(-90 22 22)"
                    style={{ transition: 'stroke-dashoffset 0.4s ease' }}
                  />
                  <defs>
                    <linearGradient id="projectsRingGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                      <stop offset="0%" stopColor="#6366F1" />
                      <stop offset="100%" stopColor="#8B5CF6" />
                    </linearGradient>
                  </defs>
                </svg>
                <div className="projects-storage-info">
                  <span className="projects-storage-label">Local Storage</span>
                  <strong className="projects-storage-value">
                    {formatBytes(stats.totalBytes)} Used
                  </strong>
                  <span className="projects-storage-sub">
                    {dbLabel} Database{storageEstimate.quota > 0 ? ` (${(rawStorageRatio * 100).toFixed(rawStorageRatio * 100 >= 0.1 ? 1 : 3)}%)` : ''}
                  </span>
                </div>
              </div>

              <div className="projects-sync-box">
                <div className="projects-sync-row">
                  <span className="projects-sync-dot" />
                  <span>Stored in {dbLabel}</span>
                </div>
                <div className="projects-sync-sub">Pins &amp; Deleted filter stored in browser</div>
              </div>

              <button
                type="button"
                className="btn-secondary projects-backup-btn"
                disabled={projects.length === 0}
                onClick={() => handleExportJson(projects, 'json')}
              >
                <Download size={13} />
                <span>Download Backup (.json)</span>
              </button>
            </section>

            <section className="card projects-side-card">
              <div className="projects-side-title">
                <span>Pinned &amp; Favorites</span>
                <Star size={14} color="#F59E0B" fill="#F59E0B" />
              </div>

              {stats.pinnedCount === 0 ? (
                <div className="projects-empty-hint">
                  Click the star icon on any project to pin it here.
                </div>
              ) : (
                <div className="projects-pin-list">
                  {projects
                    .filter((p) => !deletedIds.includes(p.id) && pinnedIds.includes(p.id))
                    .map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className={`projects-pin-row ${selectedProject?.id === p.id ? 'active' : ''}`}
                        onClick={() => setSelectedId(p.id)}
                      >
                        <Star size={12} color="#F59E0B" fill="#F59E0B" />
                        <span className="projects-pin-name">{p.name}</span>
                        <span className="projects-mini-tag">Code</span>
                      </button>
                    ))}
                </div>
              )}

              <button
                type="button"
                className="projects-pin-current"
                disabled={!selectedProject}
                onClick={() => selectedProject && togglePin(selectedProject.id)}
              >
                + {selectedProject && pinnedIds.includes(selectedProject.id) ? 'Unpin' : 'Pin'} current workspace
              </button>
            </section>

            <section className="card projects-side-card">
              <div className="projects-side-title">
                <span>Smart Workspaces</span>
                <span aria-hidden="true">📁</span>
              </div>
              <div className="projects-filter-list">
                {SMART_WORKSPACES.map((f) => {
                  const count = stats.categoryCounts[f.id] || 0;
                  const isActive = smartFilter === f.id;
                  return (
                    <button
                      key={f.id}
                      type="button"
                      className={`projects-filter-row ${isActive ? 'active' : ''}`}
                      onClick={() => setSmartFilter(isActive && f.id !== 'code' ? 'code' : f.id)}
                    >
                      <span className="projects-filter-label">
                        <span aria-hidden="true">{f.icon}</span>
                        <span>{f.label}</span>
                      </span>
                      <span className="projects-filter-count">{count}</span>
                    </button>
                  );
                })}
              </div>
            </section>

            <section className="card projects-side-card">
              <div className="projects-side-title">Storage &amp; Activity Quick Stats</div>
              <div className="projects-quick-stats">
                <strong>{stats.totalFiles} Files Saved</strong> &bull;{' '}
                <strong>{stats.totalProjects} Workspaces</strong>
              </div>
            </section>
          </aside>

          {/* CENTER COLUMN */}
          <main className="projects-center">
            <div className="projects-toolbar">
              <div className="projects-search-wrap">
                <Search size={14} color="#64748B" />
                <input
                  type="text"
                  className="projects-search-input"
                  placeholder="Filter projects, files, or tags..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>

              <select
                aria-label="Sort projects"
                className="projects-sort-select"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value)}
              >
                <option value="recent">Sort: Recently Active</option>
                <option value="name">Sort: Name (A–Z)</option>
                <option value="files">Sort: Most Files</option>
              </select>

              <div className="projects-view-toggle">
                <button
                  type="button"
                  className={viewMode === 'cards' ? 'active' : ''}
                  onClick={() => setViewMode('cards')}
                  title="Detail Cards"
                >
                  <LayoutGrid size={14} />
                  <span>Detail Cards</span>
                </button>
                <button
                  type="button"
                  className={viewMode === 'compact' ? 'active' : ''}
                  onClick={() => setViewMode('compact')}
                  title="Compact List"
                >
                  <List size={14} />
                </button>
              </div>
            </div>

            {filteredProjects.length === 0 ? (
              <div className="card projects-empty-state">
                <FolderGit2 size={32} color="var(--text-muted)" />
                <div className="projects-empty-title">
                  {projects.length === 0 ? 'No saved projects yet' : 'No matching projects'}
                </div>
                <div className="projects-empty-desc">
                  {projects.length === 0
                    ? 'Open the Coding Workspace, upload or write your files, and click "Save Project".'
                    : 'Try clearing your search or switching back to Code Projects.'}
                </div>
              </div>
            ) : (
              <div className="projects-card-list">
                {filteredProjects.map((proj) => {
                  const isSel = selectedProject?.id === proj.id;
                  const isPinned = pinnedIds.includes(proj.id);
                  const files = Array.isArray(proj.files) ? proj.files : [];
                  const tags = getProjectTags(proj);
                  const bytes = getProjectBytes(proj);
                  return (
                    <div
                      key={proj.id}
                      className={`card projects-item-card ${isSel ? 'selected' : ''}`}
                      onClick={() => setSelectedId(proj.id)}
                    >
                      <div className="projects-item-head">
                        <div className="projects-item-title-wrap">
                          <button
                            type="button"
                            className="projects-star-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              togglePin(proj.id);
                            }}
                            title={isPinned ? 'Unpin project' : 'Pin project'}
                          >
                            <Star
                              size={15}
                              color={isPinned ? '#F59E0B' : '#94A3B8'}
                              fill={isPinned ? '#F59E0B' : 'none'}
                            />
                          </button>
                          <strong className="projects-item-title">{proj.name}</strong>
                        </div>

                        <div className="projects-item-badges">
                          {deletedIds.includes(proj.id) ? (
                            <span className="projects-deleted-pill">Deleted</span>
                          ) : (
                            <span className="projects-status-pill">
                              <span className="projects-status-dot" />
                              <span>Active</span>
                            </span>
                          )}
                          <span className="projects-type-badge">
                            <Code2 size={12} />
                            <span>Code Workspace</span>
                          </span>
                        </div>
                      </div>

                      {viewMode === 'cards' && (
                        <>
                          <div className="projects-item-desc">
                            {proj.description ||
                              `Multi-file workspace with ${files.length} file(s) ready for editing & AI analysis.`}
                          </div>

                          {files.length > 0 && (
                            <div className="projects-files-bar">
                              <div className="projects-files-inline">
                                <Folder size={13} color="#64748B" />
                                <span className="projects-files-dir">src/</span>
                                {files.slice(0, 4).map((f, idx) => (
                                  <React.Fragment key={idx}>
                                    <span className="projects-files-sep">&bull;</span>
                                    <span className="projects-file-name">
                                      {f.name || f.path || `file-${idx + 1}`}
                                    </span>
                                  </React.Fragment>
                                ))}
                              </div>
                              {files.length > 4 && (
                                <span className="projects-more-files">
                                  +{files.length - 4} more files
                                </span>
                              )}
                            </div>
                          )}
                        </>
                      )}

                      <div className="projects-item-footer">
                        <div className="projects-item-meta-col">
                          {tags.length > 0 && (
                            <div className="projects-tags-row">
                              {tags.map((t) => (
                                <span key={t} className="projects-mini-tag">
                                  {t}
                                </span>
                              ))}
                            </div>
                          )}
                          <span className="projects-updated-text">
                            {proj.updatedAt
                              ? `Last updated: ${new Date(proj.updatedAt).toLocaleDateString()}`
                              : 'Saved locally'}{' '}
                            &bull; {formatBytes(bytes)}
                          </span>
                        </div>

                        {deletedIds.includes(proj.id) ? (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <button
                              type="button"
                              className="btn-secondary"
                              style={{ padding: '7px 12px', fontSize: 12.5 }}
                              onClick={(e) => {
                                e.stopPropagation();
                                restoreDeletedProject(proj.id);
                              }}
                            >
                              <RotateCcw size={13} />
                              <span>Restore</span>
                            </button>
                            <button
                              type="button"
                              className="btn-secondary projects-perm-delete-btn"
                              onClick={(e) => {
                                e.stopPropagation();
                                permanentlyDeleteProject(proj.id);
                              }}
                            >
                              <Trash2 size={13} />
                              <span>Permanent Delete</span>
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="btn-primary projects-resume-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpenProject(proj);
                            }}
                          >
                            <span>Resume Workspace &rarr;</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </main>

          {/* RIGHT COLUMN: Project Inspector */}
          <aside className="card projects-inspector">
            <div className="projects-inspector-header">
              Project Inspector &mdash; Active Selection
            </div>

            {!selectedProject ? (
              <div className="projects-inspector-empty">
                Select a project from the list to inspect its files and metadata.
              </div>
            ) : (
              <>
                <div className="projects-inspector-intro">
                  <div className="projects-inspector-name">{selectedProject.name}</div>
                  <div className="projects-inspector-desc">
                    {selectedProject.description || 'Multi-file workspace for coding & AI analysis.'}
                  </div>
                </div>

                <div className="projects-inspector-meta">
                  <div>
                    <span>Type</span>
                    <strong>Full-Stack Code Workspace</strong>
                  </div>
                  <div>
                    <span>Storage Size</span>
                    <strong>
                      {formatBytes(getProjectBytes(selectedProject))} (
                      {selectedProject.files?.length || 0} Files)
                    </strong>
                  </div>
                  <div>
                    <span>Active Session</span>
                    <strong>
                      {selectedProject.updatedAt
                        ? new Date(selectedProject.updatedAt).toLocaleDateString()
                        : 'Saved & Ready'}
                    </strong>
                  </div>
                  <div>
                    <span>Languages</span>
                    <strong>{getProjectTags(selectedProject).join(', ') || 'Text / Code'}</strong>
                  </div>
                </div>

                <div className="projects-explorer-section">
                  <div className="projects-section-heading">File Explorer &amp; Assets</div>
                  <div className="projects-explorer-list">
                    {(selectedProject.files || []).length === 0 ? (
                      <div className="projects-empty-hint">No files stored.</div>
                    ) : (
                      selectedProject.files.map((f, idx) => {
                        const lineCount = String(f?.content || '').split('\n').length;
                        return (
                          <div key={idx} className="projects-explorer-row">
                            <FileCode2 size={13} color="#6366F1" />
                            <span className="projects-explorer-filename">
                              {f.name || f.path} ({lineCount} lines)
                            </span>
                            <div className="projects-explorer-actions">
                              <button
                                type="button"
                                title="Open in Coding Workspace"
                                onClick={() => onOpenProject(selectedProject)}
                              >
                                <Code2 size={12} />
                              </button>
                              <button
                                type="button"
                                title="Edit file"
                                onClick={() => onOpenProject(selectedProject)}
                              >
                                <Pencil size={12} />
                              </button>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>

                <div className="projects-ai-summary">
                  <div className="projects-section-heading">AI Work Summary</div>
                  <div className="projects-summary-checks">
                    <div>
                      <Check size={13} color="#16A34A" />
                      <span>{selectedProject.files?.length || 0} workspace file(s) synced</span>
                    </div>
                    <div>
                      <Check size={13} color="#16A34A" />
                      <span>{dbLabel} storage verified</span>
                    </div>
                    <div>
                      <Check size={13} color="#16A34A" />
                      <span>Ready for instant AI code review &amp; editing</span>
                    </div>
                  </div>
                </div>

                <div className="projects-inspector-footer">
                  {deletedIds.includes(selectedProject.id) ? (
                    <>
                      <button
                        type="button"
                        className="btn-secondary"
                        style={{ width: '100%', justifyContent: 'center', padding: '10px 14px', fontSize: 13 }}
                        onClick={() => restoreDeletedProject(selectedProject.id)}
                      >
                        <RotateCcw size={14} />
                        <span>Restore Project</span>
                      </button>
                      <button
                        type="button"
                        className="btn-secondary projects-perm-delete-btn"
                        style={{ width: '100%', justifyContent: 'center', padding: '10px 14px', fontSize: 13 }}
                        onClick={() => permanentlyDeleteProject(selectedProject.id)}
                      >
                        <Trash2 size={14} />
                        <span>Permanent Delete</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn-primary projects-inspector-resume"
                        onClick={() => onOpenProject(selectedProject)}
                      >
                        <Rocket size={14} />
                        <span>Resume Workspace &rarr;</span>
                      </button>
                      <div className="projects-inspector-actions-row">
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => handleExportJson(selectedProject, 'json')}
                        >
                          <Download size={12} />
                          <span>Download JSON</span>
                        </button>
                        <button
                          type="button"
                          className="btn-secondary projects-delete-btn"
                          title="Moves project to the browser Deleted list. Use Permanent Delete inside Deleted to remove from the database."
                          onClick={() => moveProjectToDeleted(selectedProject.id)}
                        >
                          <Trash2 size={12} />
                          <span>Move to Deleted</span>
                        </button>
                      </div>
                    </>
                  )}
                </div>
              </>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}
