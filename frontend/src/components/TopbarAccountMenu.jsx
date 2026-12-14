import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  ChevronDown,
  Database,
  FolderOpen,
  HelpCircle,
  LogIn,
  LogOut,
  Mic,
  Monitor,
  Moon,
  RefreshCw,
  Settings,
  Sun,
  User,
} from 'lucide-react';

function formatBytes(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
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

  const totalBytes = useMemo(() => {
    return projects.reduce((sum, p) => {
      const files = Array.isArray(p?.files) ? p.files : [];
      return sum + files.reduce((s, f) => s + String(f?.content || '').length, 0);
    }, 0);
  }, [projects]);

  const initial = (user?.name?.[0] || 'G').toUpperCase();
  const displayName = user?.name || 'Guest User';
  const displayEmail = user?.email || 'guest@gnanesh.ai';
  const roleLabel =
    user?.role === 'admin'
      ? 'Local Admin / Creator'
      : user
        ? 'Authenticated User'
        : 'Guest Session';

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
        <ChevronDown size={14} color="var(--text-muted)" />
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

          {/* 3-Column Stats Strip */}
          <div className="topbar-dd-stats">
            <button
              type="button"
              className="topbar-dd-stat"
              onClick={() => navigateAndClose('projects')}
            >
              <FolderOpen size={13} color="var(--text-secondary)" />
              <span>{projects.length} Projects</span>
            </button>
            <div className="topbar-dd-stat">
              <span aria-hidden="true">⚡</span>
              <span>Local</span>
            </div>
            <div className="topbar-dd-stat">
              <span className="topbar-dd-active-dot" />
              <span>Active</span>
            </div>
          </div>

          {/* ACCOUNT & WORKSPACE */}
          <div className="topbar-dd-section">
            <div className="topbar-dd-heading">ACCOUNT &amp; WORKSPACE</div>
            <button
              type="button"
              className="topbar-dd-item"
              onClick={() => navigateAndClose('settings')}
            >
              <User size={15} />
              <span>View Profile</span>
            </button>
            <button
              type="button"
              className="topbar-dd-item"
              onClick={() => navigateAndClose('projects')}
            >
              <FolderOpen size={15} />
              <span>My Saved Projects</span>
              <span className="topbar-dd-count">{projects.length}</span>
            </button>
            <button
              type="button"
              className="topbar-dd-item"
              onClick={() => navigateAndClose('dashboard')}
            >
              <BarChart3 size={15} />
              <span>Usage &amp; Analytics</span>
            </button>
          </div>

          <div className="topbar-dd-divider" />

          {/* APP PREFERENCES */}
          <div className="topbar-dd-section">
            <div className="topbar-dd-heading">APP PREFERENCES</div>
            <button
              type="button"
              className="topbar-dd-item"
              onClick={() => navigateAndClose('settings')}
            >
              <Settings size={15} />
              <span>Settings</span>
              <span className="topbar-dd-meta">&#8984; ,</span>
            </button>
            <button
              type="button"
              className="topbar-dd-item"
              onClick={() => navigateAndClose('voice-chat')}
            >
              <Mic size={15} />
              <span>Voice &amp; Language</span>
              <span className="topbar-dd-meta">
                {responseLanguage === 'auto' ? 'Auto • en-IN' : responseLanguage}
              </span>
            </button>
            <div className="topbar-dd-item static">
              <Sun size={15} />
              <span>Theme Style</span>
              <div className="topbar-dd-theme-seg">
                <button
                  type="button"
                  className={theme === 'light' ? 'active' : ''}
                  onClick={() => onChangeTheme?.('light')}
                >
                  <Sun size={11} />
                  <span>Light</span>
                </button>
                <button
                  type="button"
                  className={theme === 'dark' ? 'active' : ''}
                  onClick={() => onChangeTheme?.('dark')}
                >
                  <Moon size={11} />
                  <span>Dark</span>
                </button>
                <button
                  type="button"
                  className={theme === 'auto' ? 'active' : ''}
                  onClick={() => {
                    const prefersDark =
                      typeof window !== 'undefined' &&
                      window.matchMedia?.('(prefers-color-scheme: dark)').matches;
                    onChangeTheme?.(prefersDark ? 'dark' : 'light');
                  }}
                  title="Match system theme"
                >
                  <Monitor size={11} />
                  <span>Auto</span>
                </button>
              </div>
            </div>
          </div>

          <div className="topbar-dd-divider" />

          {/* RESOURCES & SYSTEM */}
          <div className="topbar-dd-section">
            <div className="topbar-dd-heading">RESOURCES &amp; SYSTEM</div>
            <button
              type="button"
              className="topbar-dd-item"
              onClick={() => navigateAndClose('settings')}
            >
              <HelpCircle size={15} />
              <span>Help Center &amp; Guides</span>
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
              <span className="topbar-dd-badge">v2.0 Latest</span>
            </button>
            <button
              type="button"
              className="topbar-dd-item"
              onClick={() => navigateAndClose('projects')}
            >
              <Database size={15} />
              <span>Local Database (.sqlite)</span>
              <span className="topbar-dd-badge">{formatBytes(totalBytes)}</span>
            </button>
          </div>

          <div className="topbar-dd-divider" />

          {/* Footer Sign Out / Switch User */}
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
                <span>Sign Out / Switch User</span>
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
                <span>Sign In / Switch User</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
