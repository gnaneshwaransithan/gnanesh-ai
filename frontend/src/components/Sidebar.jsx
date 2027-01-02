import React from 'react';
import {
  Bell,
  Code2,
  FileText,
  FolderGit2,
  Globe,
  Home,
  Image as ImageIcon,
  Languages,
  LayoutGrid,
  Lock,
  LogIn,
  LogOut,
  MessageSquare,
  Mic,
  Moon,
  Plus,
  Settings,
  ShieldCheck,
  ShoppingBag,
  SlidersHorizontal,
  StickyNote,
  Sun,
  Trash2,
  User,
  UserCheck,
  X,
} from 'lucide-react';
import { GnaneshLogo } from './BrandLogo.jsx';

export default function Sidebar({
  user,
  hideLocks = false,
  guestQuota,
  onOpenAuth,
  onLogout,
  activePage,
  onNavigate,
  onNewChat,
  conversations,
  activeConversationId,
  onSelectConversation,
  onDeleteConversation,
  health,
  onRefreshHealth,
  theme = 'light',
  onToggleTheme,
  isOpenMobile,
  onCloseMobile,
}) {
  const handleNav = (page) => {
    onNavigate(page);
    onCloseMobile?.();
  };

  return (
    <>
      <div
        className={`sidebar-backdrop ${isOpenMobile ? 'open' : ''}`}
        onClick={() => onCloseMobile?.()}
        aria-hidden="true"
      />
      <aside className={`sidebar ${isOpenMobile ? 'open' : ''}`}>
        <div className="sidebar-header">
          <div className="brand">
            <GnaneshLogo size={38} />
            <div>
              <div className="brand-title">
                Gnanesh <span className="brand-title-ai">AI</span>
              </div>
              <div className="brand-tagline">Think &bull; Create &bull; Achieve</div>
            </div>
          </div>
          <button
            type="button"
            className="btn-ghost sidebar-close-btn"
            onClick={() => onCloseMobile?.()}
            aria-label="Close navigation menu"
          >
            <X size={18} />
          </button>
        </div>

      <div className="sidebar-actions">
        <button
          type="button"
          className="btn-primary"
          style={{ width: '100%' }}
          onClick={() => {
            onNewChat();
            onCloseMobile?.();
          }}
        >
          {!user && !hideLocks && conversations.length > 0 ? <Lock size={14} /> : <Plus size={15} />}
          <span>{!user && !hideLocks && conversations.length > 0 ? 'Sign in for New Chat' : 'New Chat'}</span>
        </button>
      </div>

      <nav className="sidebar-nav" aria-label="Primary Navigation">
        <div className="sidebar-nav-group-label">Core</div>
        <button
          type="button"
          className={`nav-item ${activePage === 'dashboard' ? 'active' : ''}`}
          onClick={() => handleNav('dashboard')}
        >
          <Home size={15} />
          <span>Dashboard</span>
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'chat' ? 'active' : ''}`}
          onClick={() => handleNav('chat')}
        >
          <MessageSquare size={15} />
          <span>AI Chat</span>
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'workspace' ? 'active' : ''}`}
          onClick={() => handleNav('workspace')}
          style={{ justifyContent: 'space-between' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Code2 size={15} />
            <span>Coding Workspace</span>
          </span>
          {!user && !hideLocks && <Lock size={13} color="var(--text-muted)" />}
        </button>

        <div className="sidebar-nav-group-label">AI Studios</div>
        <button
          type="button"
          className={`nav-item ${activePage === 'documents' ? 'active' : ''}`}
          onClick={() => handleNav('documents')}
          style={{ justifyContent: 'space-between' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <FileText size={15} />
            <span>Document Studio</span>
          </span>
          {!user && !hideLocks && <Lock size={13} color="var(--text-muted)" />}
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'images' ? 'active' : ''}`}
          onClick={() => handleNav('images')}
          style={{ justifyContent: 'space-between' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <ImageIcon size={15} />
            <span>Image Studio</span>
          </span>
          {!user && !hideLocks && <Lock size={13} color="var(--text-muted)" />}
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'compare' ? 'active' : ''}`}
          onClick={() => handleNav('compare')}
          style={{ justifyContent: 'space-between' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <SlidersHorizontal size={15} />
            <span>Image Tools Studio</span>
          </span>
          {!user && !hideLocks && <Lock size={13} color="var(--text-muted)" />}
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'voice' ? 'active' : ''}`}
          onClick={() => handleNav('voice')}
          style={{ justifyContent: 'space-between' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Mic size={15} />
            <span>Voice-to-Voice Chat</span>
          </span>
          {!user && !hideLocks && <Lock size={13} color="var(--text-muted)" />}
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'shortlister' || activePage === 'shortlister-detail' ? 'active' : ''}`}
          onClick={() => handleNav('shortlister')}
          style={{ justifyContent: 'space-between' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <UserCheck size={15} />
            <span>Resume Shortlister</span>
          </span>
          {!user && !hideLocks && <Lock size={13} color="var(--text-muted)" />}
        </button>

        <div className="sidebar-nav-group-label">Tools &amp; Workspace</div>
        <button
          type="button"
          className={`nav-item ${activePage === 'auditor' ? 'active' : ''}`}
          onClick={() => handleNav('auditor')}
          style={{ justifyContent: 'space-between' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Globe size={15} />
            <span>Website SEO Auditor</span>
          </span>
          {!user && !hideLocks && <Lock size={13} color="var(--text-muted)" />}
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'design-inspector' ? 'active' : ''}`}
          onClick={() => handleNav('design-inspector')}
          style={{ justifyContent: 'space-between' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <LayoutGrid size={15} />
            <span>Website Design Auditor</span>
          </span>
          {!user && !hideLocks && <Lock size={13} color="var(--text-muted)" />}
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'security' ? 'active' : ''}`}
          onClick={() => handleNav('security')}
          style={{ justifyContent: 'space-between' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <ShieldCheck size={15} />
            <span>AI Security Auditor</span>
          </span>
          {!user && !hideLocks && <Lock size={13} color="var(--text-muted)" />}
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'writing' ? 'active' : ''}`}
          onClick={() => handleNav('writing')}
          style={{ justifyContent: 'space-between' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Languages size={15} />
            <span>Language &amp; Writing</span>
          </span>
          {!user && !hideLocks && <Lock size={13} color="var(--text-muted)" />}
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'prices' ? 'active' : ''}`}
          onClick={() => handleNav('prices')}
          style={{ justifyContent: 'space-between' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <ShoppingBag size={15} />
            <span>Product Price Comparison</span>
          </span>
          {!user && !hideLocks && <Lock size={13} color="var(--text-muted)" />}
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'reminders' ? 'active' : ''}`}
          onClick={() => handleNav('reminders')}
          style={{ justifyContent: 'space-between' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Bell size={15} />
            <span>Smart Reminders</span>
          </span>
          {!user && !hideLocks && <Lock size={13} color="var(--text-muted)" />}
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'notes' ? 'active' : ''}`}
          onClick={() => handleNav('notes')}
          style={{ justifyContent: 'space-between' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <StickyNote size={15} />
            <span>Notes</span>
          </span>
          {!user && !hideLocks && <Lock size={13} color="var(--text-muted)" />}
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'projects' ? 'active' : ''}`}
          onClick={() => handleNav('projects')}
          style={{ justifyContent: 'space-between' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <FolderGit2 size={15} />
            <span>Saved Projects</span>
          </span>
          {!user && !hideLocks && <Lock size={13} color="var(--text-muted)" />}
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'settings' ? 'active' : ''}`}
          onClick={() => handleNav('settings')}
          style={{ justifyContent: 'space-between' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Settings size={15} />
            <span>Settings</span>
          </span>
          {!user && !hideLocks && <Lock size={13} color="var(--text-muted)" />}
        </button>
        {user?.role === 'main_admin' &&
          String(user?.email || '').trim().toLowerCase() === 'thalagnanesh101@gmail.com' && (
          <button
            type="button"
            className={`nav-item ${activePage === 'admin' ? 'active' : ''}`}
            onClick={() => handleNav('admin')}
            style={{ justifyContent: 'space-between' }}
          >
            <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <ShieldCheck size={15} color="var(--accent-primary)" />
              <span>Admin Panel</span>
            </span>
          </button>
        )}
      </nav>

      <div className="sidebar-section-label">Recent Chats</div>
      <div className="conversation-list">
        {conversations.length === 0 ? (
          <div style={{ padding: '6px 10px', fontSize: 12, color: 'var(--text-muted)' }}>
            No conversations yet.
          </div>
        ) : (
          conversations.map((conv) => (
            <div
              key={conv.id}
              className={`conversation-item ${
                activePage === 'chat' && activeConversationId === conv.id ? 'active' : ''
              }`}
            >
              <button
                type="button"
                className="conversation-title"
                onClick={() => {
                  onSelectConversation(conv.id);
                  onCloseMobile?.();
                }}
                title={conv.title}
              >
                <MessageSquare size={12} style={{ marginRight: 6, flexShrink: 0, opacity: 0.7 }} />
                <span>{conv.title}</span>
              </button>
              {user && (
                <button
                  type="button"
                  className="conversation-delete"
                  title="Delete conversation"
                  aria-label="Delete conversation"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteConversation(conv.id);
                  }}
                >
                  <Trash2 size={13} />
                </button>
              )}
            </div>
          ))
        )}
      </div>

      <div className="sidebar-footer">
        {user ? (
          <div className="sidebar-user-card">
            <span className="sidebar-user-avatar">
              {(user.name?.[0] || 'G').toUpperCase()}
              <span className="sidebar-user-dot" />
            </span>
            <div className="sidebar-user-meta">
              <strong>{user.name}</strong>
              <span>{user.email}</span>
            </div>
            <button
              type="button"
              className="btn-ghost"
              onClick={onLogout}
              title="Sign out"
              aria-label="Sign out"
              style={{ padding: 5, flexShrink: 0 }}
            >
              <LogOut size={14} />
            </button>
          </div>
        ) : (
          <div className="sidebar-guest-card">
            <div className="sidebar-guest-top">
              <span className="sidebar-guest-name">
                <User size={14} color="var(--text-secondary)" />
                <span>Guest User</span>
              </span>
              {guestQuota && (
                <span className="sidebar-guest-quota">
                  {guestQuota.remainingToday}/{guestQuota.dailyLimit} free
                </span>
              )}
            </div>
            <button
              type="button"
              className="btn-primary"
              style={{ width: '100%', padding: '6px 10px', fontSize: 12.5 }}
              onClick={() => {
                onOpenAuth?.();
                onCloseMobile?.();
              }}
            >
              <LogIn size={13} />
              <span>Log in / Sign up</span>
            </button>
          </div>
        )}

        <div className="theme-toggle-pill" role="group" aria-label="Theme mode">
          <button
            type="button"
            className={`theme-toggle-btn ${theme === 'light' ? 'active' : ''}`}
            onClick={() => onToggleTheme?.('light')}
          >
            <Sun size={13} />
            <span>Light</span>
          </button>
          <button
            type="button"
            className={`theme-toggle-btn ${theme === 'dark' ? 'active' : ''}`}
            onClick={() => onToggleTheme?.('dark')}
          >
            <Moon size={13} />
            <span>Dark</span>
          </button>
        </div>
      </div>
    </aside>
    </>
  );
}
