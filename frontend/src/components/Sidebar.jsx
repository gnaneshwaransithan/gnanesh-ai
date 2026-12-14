import React from 'react';
import {
  Bell,
  Code2,
  FileDiff,
  FileText,
  FolderGit2,
  Globe,
  Home,
  Image as ImageIcon,
  Languages,
  Lock,
  LogIn,
  LogOut,
  MessageSquare,
  Mic,
  Moon,
  Plus,
  RefreshCw,
  Settings,
  ShoppingBag,
  Sun,
  Trash2,
  User,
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
        <button
          type="button"
          className={`nav-item ${activePage === 'dashboard' ? 'active' : ''}`}
          onClick={() => handleNav('dashboard')}
        >
          <Home size={16} />
          <span>Dashboard</span>
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'chat' ? 'active' : ''}`}
          onClick={() => handleNav('chat')}
        >
          <MessageSquare size={16} />
          <span>AI Chat</span>
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'workspace' ? 'active' : ''}`}
          onClick={() => handleNav('workspace')}
          style={{ justifyContent: 'space-between' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Code2 size={16} />
            <span>Coding Workspace</span>
          </span>
          {!user && !hideLocks && <Lock size={13} color="var(--text-muted)" />}
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'documents' ? 'active' : ''}`}
          onClick={() => handleNav('documents')}
          style={{ justifyContent: 'space-between' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <FileText size={16} />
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
            <ImageIcon size={16} />
            <span>Image Studio</span>
          </span>
          {!user && !hideLocks && <Lock size={13} color="var(--text-muted)" />}
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'auditor' ? 'active' : ''}`}
          onClick={() => handleNav('auditor')}
          style={{ justifyContent: 'space-between' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Globe size={16} />
            <span>Website Auditor</span>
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
            <Languages size={16} />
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
            <ShoppingBag size={16} />
            <span>Product Price Comparison</span>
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
            <Mic size={16} />
            <span>Voice-to-Voice Chat</span>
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
            <ImageIcon size={16} />
            <span>Image Tools Studio</span>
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
            <Bell size={16} />
            <span>Smart Reminders</span>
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
            <FolderGit2 size={16} />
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
            <Settings size={16} />
            <span>Settings</span>
          </span>
          {!user && !hideLocks && <Lock size={13} color="var(--text-muted)" />}
        </button>
      </nav>

      <div className="sidebar-section-label">Recent Chats</div>
      <div className="conversation-list">
        {conversations.length === 0 ? (
          <div style={{ padding: '8px 10px', fontSize: 12, color: 'var(--text-muted)' }}>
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
                {conv.title}
              </button>
              {user && (
                <button
                  type="button"
                  className="conversation-delete"
                  title="Delete conversation"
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
          <div className="status-pill" style={{ justifyContent: 'space-between' }}>
            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {user.name}
              </div>
              <div
                style={{
                  fontSize: 11,
                  color: 'var(--text-muted)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {user.email}
              </div>
            </div>
            <button
              type="button"
              className="btn-ghost"
              onClick={onLogout}
              title="Sign out"
              style={{ padding: 5 }}
            >
              <LogOut size={14} />
            </button>
          </div>
        ) : (
          <div
            className="status-pill"
            style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 500 }}>
                <User size={14} color="var(--text-secondary)" />
                <span>Guest User</span>
              </span>
              {guestQuota && (
                <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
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
        <div className="status-pill">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span
              className={`status-dot ${
                health?.aiConnected ?? health?.ollama?.connected ? 'online' : 'offline'
              }`}
            />
            <span
              style={{
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                color:
                  health?.aiConnected ?? health?.ollama?.connected
                    ? 'var(--text-primary)'
                    : 'var(--error)',
              }}
            >
              {health?.aiConnected ?? health?.ollama?.connected
                ? health?.provider === 'gemini'
                  ? 'Gnanesh AI: Online'
                  : `Ollama: ${health.activeModel || 'Connected'}`
                : health?.provider === 'gemini'
                  ? 'Gnanesh AI Offline'
                  : 'Ollama Offline'}
            </span>
          </div>
          <button
            type="button"
            className="btn-ghost"
            onClick={onRefreshHealth}
            title="Refresh Ollama status"
            style={{ padding: 4 }}
          >
            <RefreshCw size={13} />
          </button>
        </div>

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
