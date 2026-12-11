import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, Loader2, Menu, Search } from 'lucide-react';
import Sidebar from './components/Sidebar.jsx';
import DashboardPage from './pages/DashboardPage.jsx';
import ChatPage from './pages/ChatPage.jsx';
import WorkspacePage from './pages/WorkspacePage.jsx';
import ProjectsPage from './pages/ProjectsPage.jsx';
import SettingsPage from './pages/SettingsPage.jsx';
import DocumentStudioPage from './pages/DocumentStudioPage.jsx';
import WebsiteAuditorPage from './pages/WebsiteAuditorPage.jsx';
import LanguageWritingPage from './pages/LanguageWritingPage.jsx';
import ProductComparisonPage from './pages/ProductComparisonPage.jsx';
import AuthModal from './components/AuthModal.jsx';
import { api } from './services/api.js';

const INITIAL_WORKSPACE_FILES = [
  {
    id: 'starter-1',
    name: 'index.js',
    language: 'javascript',
    content: `// Paste your code or upload files to analyze, debug, or modify with Gnanesh AI
function calculateTotal(items) {
  let total = 0;
  for (let i = 0; i <= items.length; i++) {
    total += items[i].price;
  }
  return total;
}
`,
  },
];

export default function App() {
  const [user, setUser] = useState(null);
  const [guestQuota, setGuestQuota] = useState(null);
  const [googleEnabled, setGoogleEnabled] = useState(false);
  const [authChecking, setAuthChecking] = useState(true);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authModalReason, setAuthModalReason] = useState('');
  const [pendingGuestClaim, setPendingGuestClaim] = useState(0);
  const [authBannerError, setAuthBannerError] = useState('');
  const [activePage, setActivePage] = useState('dashboard');
  const [theme, setTheme] = useState('light');
  const [quickSearch, setQuickSearch] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const searchInputRef = useRef(null);

  const [health, setHealth] = useState(null);
  const [settings, setSettings] = useState(null);
  const [selectedModel, setSelectedModel] = useState('qwen2.5-coder:3b');
  const [responseLanguage, setResponseLanguage] = useState('auto');

  const [conversations, setConversations] = useState([]);
  const [activeConversationId, setActiveConversationId] = useState(null);
  const [messages, setMessages] = useState([]);

  const [workspaceFiles, setWorkspaceFiles] = useState(INITIAL_WORKSPACE_FILES);
  const [activeFileId, setActiveFileId] = useState('starter-1');
  const [projects, setProjects] = useState([]);

  const loadHealth = useCallback(async () => {
    try {
      const data = await api.getHealth();
      setHealth(data);
    } catch {
      setHealth({ backend: false, ollama: { connected: false, models: [] } });
    }
  }, []);

  const loadConversations = useCallback(async () => {
    try {
      const data = await api.listConversations();
      setConversations(data.conversations || []);
    } catch {
      // ignore initial load failure
    }
  }, []);

  const loadProjects = useCallback(async () => {
    try {
      const data = await api.listProjects();
      setProjects(data.projects || []);
    } catch {
      // ignore
    }
  }, []);

  const loadSettings = useCallback(async () => {
    try {
      const data = await api.getSettings();
      if (data.settings) {
        setSettings(data.settings);
        setSelectedModel(data.settings.defaultModel);
        setResponseLanguage(data.settings.responseLanguage);
      }
    } catch {
      // ignore
    }
  }, []);

  const refreshSession = useCallback(async () => {
    try {
      const data = await api.auth.session();
      setGoogleEnabled(Boolean(data?.googleEnabled));
      if (data?.authenticated && data?.user) {
        setUser(data.user);
        setGuestQuota(null);
        setPendingGuestClaim(data.guestChatCount || 0);
      } else {
        setUser(null);
        setGuestQuota(data?.guest || null);
      }
    } catch {
      setUser(null);
    } finally {
      setAuthChecking(false);
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const authErr = params.get('auth_error');
    if (authErr) {
      setAuthBannerError(authErr);
    }
    if (params.has('auth') || params.has('auth_error')) {
      window.history.replaceState({}, '', window.location.pathname);
    }
    refreshSession();
  }, [refreshSession]);

  useEffect(() => {
    loadHealth();
    loadConversations();
    if (user) {
      loadSettings();
      loadProjects();
    }
  }, [user, loadHealth, loadSettings, loadConversations, loadProjects]);

  const handleLogout = async () => {
    try {
      await api.auth.logout();
    } catch {
      // ignore
    } finally {
      setUser(null);
      setProjects([]);
      setMessages([]);
      setActiveConversationId(null);
      setPendingGuestClaim(0);
      setActivePage('chat');
      refreshSession();
    }
  };

  const handleAuthenticated = (authedUser, guestChatCount = 0) => {
    setUser(authedUser);
    setGuestQuota(null);
    setPendingGuestClaim(guestChatCount);
    setAuthBannerError('');
  };

  const handleClaimGuestChats = async () => {
    try {
      await api.auth.claimGuest();
      setPendingGuestClaim(0);
      loadConversations();
    } catch (err) {
      setAuthBannerError(err.message);
    }
  };

  const handleNavigate = (page) => {
    if (!user && page !== 'chat' && page !== 'dashboard') {
      setAuthModalReason(
        'Sign in or create a free account to unlock Coding Workspace, Document Studio, Saved Projects, and Settings.'
      );
      setAuthModalOpen(true);
      return;
    }
    setActivePage(page);
  };

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const handleQuickSearchSubmit = (e) => {
    e.preventDefault();
    const q = quickSearch.trim().toLowerCase();
    if (!q) return;
    const routes = [
      ['dashboard', 'dashboard', 'home'],
      ['chat', 'chat', 'ai chat'],
      ['workspace', 'workspace', 'coding', 'code'],
      ['documents', 'document', 'pdf', 'docx'],
      ['auditor', 'auditor', 'audit', 'seo'],
      ['writing', 'writing', 'translate', 'grammar', 'email'],
      ['prices', 'price', 'product', 'compare'],
      ['projects', 'project', 'saved'],
      ['settings', 'setting', 'ollama', 'config'],
    ];
    const match = routes.find((keys) => keys.some((k) => q.includes(k)));
    handleNavigate(match ? match[0] : 'chat');
    setQuickSearch('');
  };

  const handleNewChat = () => {
    setActiveConversationId(null);
    setMessages([]);
    setActivePage('chat');
  };

  const handleSelectConversation = async (id) => {
    try {
      const data = await api.getConversation(id);
      setActiveConversationId(id);
      setMessages(data.messages || []);
      setActivePage('chat');
    } catch {
      // ignore
    }
  };

  const handleDeleteConversation = async (id) => {
    try {
      await api.deleteConversation(id);
      setConversations((prev) => prev.filter((c) => c.id !== id));
      if (activeConversationId === id) {
        setActiveConversationId(null);
        setMessages([]);
      }
    } catch {
      // ignore
    }
  };

  const handleConversationCreated = (newId) => {
    setActiveConversationId(newId);
    loadConversations();
  };

  const handleOpenProject = (proj) => {
    if (Array.isArray(proj.files) && proj.files.length > 0) {
      setWorkspaceFiles(proj.files);
      const match = proj.files.find((f) => f.name === proj.activeFile) || proj.files[0];
      setActiveFileId(match.id);
      setActivePage('workspace');
    }
  };

  const handleDeleteProject = async (id) => {
    try {
      await api.deleteProject(id);
      setProjects((prev) => prev.filter((p) => p.id !== id));
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    if (health?.provider === 'gemini' && health?.activeModel) {
      setSelectedModel(health.activeModel);
    }
  }, [health?.provider, health?.activeModel]);

  const availableModels = health?.ollama?.models || [];
  const modelChoices =
    availableModels.length > 0
      ? availableModels.map((m) => m.name)
      : [selectedModel || 'qwen2.5-coder:3b'];

  const pageTitles = {
    chat: 'AI Chat Assistant',
    workspace: 'Advanced Coding Workspace',
    documents: 'Document Studio',
    auditor: 'Website Auditor',
    writing: 'Language & Writing',
    prices: 'Product Price Comparison',
    projects: 'Saved Projects',
    settings: 'Settings',
  };

  if (authChecking) {
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 10,
          color: 'var(--text-secondary)',
          background: 'var(--bg-root)',
        }}
      >
        <Loader2 size={18} className="spin" />
        <span>Loading Gnanesh AI...</span>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <Sidebar
        user={user}
        guestQuota={guestQuota}
        onOpenAuth={() => {
          setAuthModalReason('');
          setAuthModalOpen(true);
        }}
        onLogout={handleLogout}
        activePage={activePage}
        onNavigate={handleNavigate}
        onNewChat={handleNewChat}
        conversations={conversations}
        activeConversationId={activeConversationId}
        onSelectConversation={handleSelectConversation}
        onDeleteConversation={handleDeleteConversation}
        health={health}
        onRefreshHealth={loadHealth}
        theme={theme}
        onToggleTheme={setTheme}
        isOpenMobile={sidebarOpen}
        onCloseMobile={() => setSidebarOpen(false)}
      />

      <main className="main-content">
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="mobile-menu-btn"
              onClick={() => setSidebarOpen((v) => !v)}
              aria-label="Toggle sidebar"
            >
              <Menu size={18} />
            </button>
            <form className="topbar-search-wrap" onSubmit={handleQuickSearchSubmit}>
              <Search size={15} color="var(--text-muted)" style={{ flexShrink: 0 }} />
              <input
                ref={searchInputRef}
                type="search"
                className="topbar-search-input"
                placeholder="Search tools, projects, or ask anything..."
                value={quickSearch}
                onChange={(e) => setQuickSearch(e.target.value)}
                aria-label="Search tools or projects"
              />
              <span className="topbar-kbd">&#8984;K &nbsp; Ctrl+K</span>
            </form>
          </div>

          <div className="topbar-right">
            <span
              className={`status-badge-pill ${
                health?.aiConnected ?? health?.ollama?.connected ? '' : 'offline'
              }`}
            >
              <span
                className={`status-dot ${
                  health?.aiConnected ?? health?.ollama?.connected ? 'online' : 'offline'
                }`}
              />
              <span>
                {health?.aiConnected ?? health?.ollama?.connected ? 'Connected' : 'Offline'}
              </span>
            </span>

            <select
              className="select-compact"
              value={selectedModel}
              onChange={(e) => setSelectedModel(e.target.value)}
              aria-label="Active AI model"
              title="Select local Ollama model"
            >
              {modelChoices.map((m) => (
                <option key={m} value={m}>
                  {m.startsWith('gemini') ? 'Gnanesh AI' : m}
                </option>
              ))}
            </select>

            <button
              type="button"
              className="btn-ghost"
              aria-label="Notifications"
              onClick={() => handleNavigate('dashboard')}
              style={{ padding: 6 }}
            >
              <Bell size={16} />
            </button>

            <button
              type="button"
              onClick={() => {
                if (!user) {
                  setAuthModalReason('');
                  setAuthModalOpen(true);
                } else {
                  handleNavigate('settings');
                }
              }}
              title={user ? `${user.name} (${user.email})` : 'Guest User — Sign in'}
              style={{
                width: 32,
                height: 32,
                borderRadius: '50%',
                background: 'var(--accent-gradient)',
                color: '#FFFFFF',
                fontWeight: 700,
                fontSize: 13,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              {(user?.name?.[0] || 'G').toUpperCase()}
            </button>
          </div>
        </header>

        {authBannerError && (
          <div style={{ padding: '8px 18px 0' }}>
            <div className="alert alert-error" style={{ justifyContent: 'space-between' }}>
              <span>{authBannerError}</span>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setAuthBannerError('')}
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {user && pendingGuestClaim > 0 && (
          <div style={{ padding: '8px 18px 0' }}>
            <div className="alert alert-success" style={{ justifyContent: 'space-between' }}>
              <span>
                You have {pendingGuestClaim} guest conversation(s) from before signing in. Transfer
                them to your account?
              </span>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="btn-primary" onClick={handleClaimGuestChats}>
                  Transfer Chats
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => setPendingGuestClaim(0)}
                >
                  Dismiss
                </button>
              </div>
            </div>
          </div>
        )}

        {activePage === 'dashboard' && (
          <DashboardPage
            onNavigate={handleNavigate}
            projectsCount={projects.length}
            conversationsCount={conversations.length}
            isLocalGuest={false}
          />
        )}

        {activePage === 'chat' && (
          <ChatPage
            isGuest={!user}
            guestQuota={guestQuota}
            onGuestQuotaUpdate={(q) => setGuestQuota(q)}
            onRequireAuth={(reason) => {
              setAuthModalReason(reason || '');
              setAuthModalOpen(true);
            }}
            conversationId={activeConversationId}
            messages={messages}
            setMessages={setMessages}
            selectedModel={selectedModel}
            responseLanguage={responseLanguage}
            onConversationCreated={handleConversationCreated}
            ollamaConnected={health?.aiConnected ?? health?.ollama?.connected ?? true}
          />
        )}

        {activePage === 'workspace' && (
          <WorkspacePage
            files={workspaceFiles}
            setFiles={setWorkspaceFiles}
            activeFileId={activeFileId}
            setActiveFileId={setActiveFileId}
            selectedModel={selectedModel}
            responseLanguage={responseLanguage}
            onProjectSaved={loadProjects}
          />
        )}

        {activePage === 'projects' && (
          <ProjectsPage
            projects={projects}
            onOpenProject={handleOpenProject}
            onDeleteProject={handleDeleteProject}
          />
        )}

        {activePage === 'documents' && (
          <DocumentStudioPage selectedModel={selectedModel} />
        )}

        {activePage === 'auditor' && <WebsiteAuditorPage />}

        {activePage === 'writing' && <LanguageWritingPage />}

        {activePage === 'prices' && <ProductComparisonPage />}

        {activePage === 'settings' && (
          <SettingsPage
            settings={settings}
            availableModels={availableModels}
            onSettingsUpdated={(updated) => {
              setSettings(updated);
              setSelectedModel(updated.defaultModel);
              setResponseLanguage(updated.responseLanguage);
              loadHealth();
            }}
          />
        )}
      </main>

      <AuthModal
        isOpen={authModalOpen}
        onClose={() => setAuthModalOpen(false)}
        onAuthenticated={handleAuthenticated}
        googleEnabled={googleEnabled}
        reason={authModalReason}
      />
    </div>
  );
}
