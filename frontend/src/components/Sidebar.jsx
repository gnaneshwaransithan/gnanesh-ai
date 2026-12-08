import React from 'react';
import {
  Code2,
  FolderGit2,
  MessageSquare,
  Plus,
  RefreshCw,
  Settings,
  Trash2,
} from 'lucide-react';
import { GnaneshLogo } from './BrandLogo.jsx';

export default function Sidebar({
  activePage,
  onNavigate,
  onNewChat,
  conversations,
  activeConversationId,
  onSelectConversation,
  onDeleteConversation,
  health,
  onRefreshHealth,
  isOpenMobile,
  onCloseMobile,
}) {
  const handleNav = (page) => {
    onNavigate(page);
    onCloseMobile?.();
  };

  return (
    <aside className={`sidebar ${isOpenMobile ? 'open' : ''}`}>
      <div className="sidebar-header">
        <div className="brand">
          <GnaneshLogo size={32} />
          <div>
            <div className="brand-title">Gnanesh AI</div>
            <div className="brand-tagline">Your Personal AI Assistant</div>
          </div>
        </div>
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
          <Plus size={15} />
          <span>New Chat</span>
        </button>
      </div>

      <nav className="sidebar-nav" aria-label="Primary Navigation">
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
        >
          <Code2 size={16} />
          <span>Coding Workspace</span>
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'projects' ? 'active' : ''}`}
          onClick={() => handleNav('projects')}
        >
          <FolderGit2 size={16} />
          <span>Saved Projects</span>
        </button>
        <button
          type="button"
          className={`nav-item ${activePage === 'settings' ? 'active' : ''}`}
          onClick={() => handleNav('settings')}
        >
          <Settings size={16} />
          <span>Settings</span>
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
            </div>
          ))
        )}
      </div>

      <div className="sidebar-footer">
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
                    : '#FCA5A5',
              }}
            >
              {health?.aiConnected ?? health?.ollama?.connected
                ? `${health?.provider === 'gemini' ? 'Gemini' : 'Ollama'}: ${
                    health.activeModel || 'Connected'
                  }`
                : `${health?.provider === 'gemini' ? 'Gemini' : 'Ollama'} Offline`}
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
      </div>
    </aside>
  );
}
