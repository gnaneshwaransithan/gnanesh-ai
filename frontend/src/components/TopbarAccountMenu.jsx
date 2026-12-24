import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FolderOpen,
  Globe,
  HelpCircle,
  LogIn,
  LogOut,
  Moon,
  RefreshCw,
  Settings,
  Sun,
  User,
} from 'lucide-react';
import { api } from '../services/api.js';

function formatBytes(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export default function TopbarAccountMenu({
  user,
  projects = [],
  theme,
  onChangeTheme,
  responseLanguage = 'auto',
  onNavigate,
  onOpenAuth,
  onLogout,
  onRefreshHealth,
}) {
  const [open, setOpen] = useState(false);
  const [storageData, setStorageData] = useState(null);
  const [storageError, setStorageError] = useState('');
  const wrapRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const handleOutside = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    const handleKey = (e) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [open]);

  useEffect(() => {
    if (!user) {
      setStorageData(null);
      setStorageError('');
      return undefined;
    }
    if (!open) return undefined;

    let active = true;
    api.auth
      .storage()
      .then((data) => {
        if (active) {
          setStorageData(data);
          setStorageError('');
        }
      })
      .catch((err) => {
        if (active) {
          setStorageError(err?.message || 'Unable to load account storage');
        }
      });
    return () => {
      active = false;
    };
  }, [user, projects, open]);

  const totalProjectBytes = useMemo(() => {
    return projects.reduce((sum, p) => {
      const files = Array.isArray(p?.files) ? p.files : [];
      return sum + files.reduce((s, f) => s + String(f?.content || '').length, 0);
    }, 0);
  }, [projects]);

  const projectBytesDisplay =
    storageData?.breakdown?.projects?.databaseBytes ?? totalProjectBytes;
  const projectCountDisplay =
    storageData?.breakdown?.projects?.count ?? projects.length;
  const storageLocationLabel = storageData?.storageLocation || 'Account Database';

  const initial = (user?.name?.[0] || 'G').toUpperCase();
  const displayName = user?.name || 'Guest User';
  const displayEmail = user?.email || 'guest@gnanesh.ai';
  const roleLabel =
    user?.role === 'main_admin'
      ? 'MAIN ADMIN'
      : user?.role === 'admin'
        ? 'ADMIN'
        : user?.role === 'viewer'
          ? 'VIEWER (READ-ONLY)'
          : user
            ? 'AUTHENTICATED USER'
            : 'GUEST SESSION';

  const navigateAndClose = (page) => {
    setOpen(false);
    onNavigate?.(page);
  };

  return (
    <div className="topbar-account-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`topbar-account-trigger ${open ? 'open' : ''}`}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="menu"
        title={user ? `${displayName} (${displayEmail})` : 'Account & Preferences'}
      >
        <span className="topbar-avatar-wrap">
          <span className="topbar-avatar-circle">{initial}</span>
          <span className="topbar-avatar-dot" />
        </span>
        <span className="topbar-account-name">{displayName}</span>
        {open ? (
          <ChevronUp size={14} color="var(--text-muted)" />
        ) : (
          <ChevronDown size={14} color="var(--text-muted)" />
        )}
      </button>

      {open && (
        <div className="topbar-dropdown" role="menu">
          {/* Profile Header */}
          <div className="topbar-dd-profile">
            <span className="topbar-avatar-wrap lg">
              <span className="topbar-avatar-circle lg">{initial}</span>
              <span className="topbar-avatar-dot lg" />
            </span>
            <div className="topbar-dd-profile-info">
              <div className="topbar-dd-name">{displayName}</div>
              <div className="topbar-dd-email">{displayEmail}</div>
              <span className="topbar-dd-role">{roleLabel}</span>
            </div>
          </div>

          {/* Usage & Storage Card */}
          <div className="topbar-dd-storage-wrap">
            <div className="topbar-dd-storage-card">
              <div className="topbar-dd-storage-block">
                <div className="topbar-dd-storage-title">Usage &amp; Storage</div>
                {user ? (
                  storageData ? (
                    <>
                      <div className="topbar-dd-storage-sub">
                        {formatBytes(storageData.totalBytes)} used &bull; No account quota enforced
                      </div>
                      <div className="topbar-dd-storage-sub">
                        DB: {formatBytes(storageData.databaseBytes)} ({storageLocationLabel}) &bull; Files:{' '}
                        {formatBytes(storageData.fileBytes)}
                      </div>
                    </>
                  ) : storageError ? (
                    <div className="topbar-dd-storage-sub">
                      {formatBytes(totalProjectBytes)} projects &bull; {storageError}
                    </div>
                  ) : (
                    <div className="topbar-dd-storage-sub">
                      {formatBytes(totalProjectBytes)} projects &bull; Loading usage...
                    </div>
                  )
                ) : (
                  <div className="topbar-dd-storage-sub">
                    0 B stored &bull; Guest session (ephemeral)
                  </div>
                )}
              </div>

              <div className="topbar-dd-storage-divider" />

              <div className="topbar-dd-storage-block">
                <div className="topbar-dd-storage-title">Saved Projects</div>
                <div className="topbar-dd-storage-sub">
                  {projectCountDisplay} project(s) &bull; {formatBytes(projectBytesDisplay)} ({storageLocationLabel})
                </div>
              </div>
            </div>
          </div>

          <div className="topbar-dd-divider" />

          {/* Main 2-line Navigation Items */}
          <div className="topbar-dd-section">
            <button
              type="button"
              className="topbar-dd-rich-item"
              onClick={() => navigateAndClose('settings')}
            >
              <User size={16} className="topbar-dd-rich-icon" />
              <div className="topbar-dd-rich-text">
                <strong>View Profile</strong>
                <span>Profile settings, avatar, display name</span>
              </div>
              <ChevronRight size={14} color="var(--text-muted)" />
            </button>

            <button
              type="button"
              className="topbar-dd-rich-item"
              onClick={() => navigateAndClose('settings')}
            >
              <Settings size={16} className="topbar-dd-rich-icon" />
              <div className="topbar-dd-rich-text">
                <strong>Account Settings</strong>
                <span>AI model, preferences, notifications</span>
              </div>
              <ChevronRight size={14} color="var(--text-muted)" />
            </button>

            <button
              type="button"
              className="topbar-dd-rich-item"
              onClick={() => navigateAndClose('projects')}
            >
              <FolderOpen size={16} className="topbar-dd-rich-icon" />
              <div className="topbar-dd-rich-text">
                <strong>My Saved Projects</strong>
                <span>
                  {projectCountDisplay} workspace(s) in {storageLocationLabel}
                </span>
              </div>
              <ChevronRight size={14} color="var(--text-muted)" />
            </button>

            <button
              type="button"
              className="topbar-dd-rich-item"
              onClick={() => navigateAndClose('dashboard')}
            >
              <BarChart3 size={16} className="topbar-dd-rich-icon" />
              <div className="topbar-dd-rich-text">
                <strong>Usage &amp; Analytics</strong>
                <span>Dashboard activity &amp; quick stats</span>
              </div>
              <ChevronRight size={14} color="var(--text-muted)" />
            </button>
          </div>

          <div className="topbar-dd-divider" />

          {/* Compact Preference Rows */}
          <div className="topbar-dd-section">
            <button
              type="button"
              className="topbar-dd-item"
              onClick={() => navigateAndClose('workspace')}
            >
              <FolderOpen size={15} />
              <span>Personal Workspace</span>
              <span className="topbar-dd-meta">Active</span>
            </button>

            <div className="topbar-dd-item static">
              {theme === 'dark' ? <Moon size={15} /> : <Sun size={15} />}
              <span>Theme: {theme === 'dark' ? 'Dark' : 'Light'}</span>
              <div className="topbar-dd-theme-icons">
                <button
                  type="button"
                  className={theme === 'light' ? 'active' : ''}
                  onClick={() => onChangeTheme?.('light')}
                  title="Light mode"
                  aria-label="Light mode"
                >
                  <Sun size={13} />
                </button>
                <span className="topbar-dd-theme-sep">/</span>
                <button
                  type="button"
                  className={theme === 'dark' ? 'active' : ''}
                  onClick={() => onChangeTheme?.('dark')}
                  title="Dark mode"
                  aria-label="Dark mode"
                >
                  <Moon size={13} />
                </button>
              </div>
            </div>

            <button
              type="button"
              className="topbar-dd-item"
              onClick={() => navigateAndClose('settings')}
            >
              <Globe size={15} />
              <span>
                Language: {responseLanguage === 'auto' ? 'Auto' : responseLanguage}
              </span>
            </button>
          </div>

          <div className="topbar-dd-divider" />

          {/* Support / System Links */}
          <div className="topbar-dd-section">
            <button
              type="button"
              className="topbar-dd-item"
              onClick={() => navigateAndClose('settings')}
            >
              <HelpCircle size={15} />
              <span>Help Center &amp; Docs</span>
            </button>
            <button
              type="button"
              className="topbar-dd-item"
              onClick={() => {
                onRefreshHealth?.();
                setOpen(false);
              }}
            >
              <RefreshCw size={15} />
              <span>Check for Updates</span>
              <span className="topbar-dd-meta">v2.0</span>
            </button>
          </div>

          <div className="topbar-dd-divider" />

          {/* Footer Sign Out / Sign In */}
          <div className="topbar-dd-footer">
            {user ? (
              <button
                type="button"
                className="topbar-dd-signout"
                onClick={() => {
                  setOpen(false);
                  onLogout?.();
                }}
              >
                <LogOut size={15} />
                <span>Sign Out</span>
              </button>
            ) : (
              <button
                type="button"
                className="topbar-dd-signin"
                onClick={() => {
                  setOpen(false);
                  onOpenAuth?.();
                }}
              >
                <LogIn size={15} />
                <span>Sign In</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
