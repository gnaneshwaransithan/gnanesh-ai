import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { Bell, HelpCircle, Loader2, Menu, Moon, Search, Sun } from 'lucide-react';
import Sidebar from './components/Sidebar.jsx';
import TopbarAccountMenu from './components/TopbarAccountMenu.jsx';
import DashboardPage from './pages/DashboardPage.jsx';
import AuthModal from './components/AuthModal.jsx';
import { api } from './services/api.js';
import {
  normalizePageId,
  persistPage,
  readPersistedPage,
  resolveAccessiblePage,
} from './utils/navigationUtils.js';

const ChatPage = lazy(() => import('./pages/ChatPage.jsx'));
const WorkspacePage = lazy(() => import('./pages/WorkspacePage.jsx'));
const ProjectsPage = lazy(() => import('./pages/ProjectsPage.jsx'));
const SettingsPage = lazy(() => import('./pages/SettingsPage.jsx'));
const DocumentStudioPage = lazy(() => import('./pages/DocumentStudioPage.jsx'));
const ImageStudioPage = lazy(() => import('./pages/ImageStudioPage.jsx'));
const WebsiteAuditorPage = lazy(() => import('./pages/WebsiteAuditorPage.jsx'));
const LanguageWritingPage = lazy(() => import('./pages/LanguageWritingPage.jsx'));
const ProductComparisonPage = lazy(() => import('./pages/ProductComparisonPage.jsx'));
const VoiceChatPage = lazy(() => import('./pages/VoiceChatPage.jsx'));
const ImageToolsStudioPage = lazy(() => import('./pages/ImageToolsStudioPage.jsx'));
const RemindersPage = lazy(() => import('./pages/RemindersPage.jsx'));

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
  const [localDevUnlocked, setLocalDevUnlocked] = useState(false);
  const [guestQuota, setGuestQuota] = useState(null);
  const [googleEnabled, setGoogleEnabled] = useState(false);
  const [authChecking, setAuthChecking] = useState(true);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authModalReason, setAuthModalReason] = useState('');
  const [authBannerError, setAuthBannerError] = useState('');
  const [activePage, setActivePage] = useState(() =>
    readPersistedPage(typeof window !== 'undefined' ? window.localStorage : null)
  );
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
  const [dueReminders, setDueReminders] = useState([]);
  const [reminderScheduleTick, setReminderScheduleTick] = useState(0);
  const nextReminderTimerRef = useRef(null);
  const oauthExchangeStartedRef = useRef(false);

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
      const list = data.conversations || [];
      setConversations(list);
      return list;
    } catch {
      return [];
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

  const allowLocalUnauthed = false;

  const refreshSession = useCallback(async () => {
    try {
      const data = await api.auth.session();
      setGoogleEnabled(Boolean(data?.googleEnabled));
      setLocalDevUnlocked(Boolean(data?.localDevUnlocked));
      if (data?.authenticated && data?.user) {
        setUser(data.user);
        setGuestQuota(null);
      } else {
        setUser(null);
        setGuestQuota(data?.guest || null);
      }
    } catch {
      setUser(null);
      setLocalDevUnlocked(false);
    } finally {
      setAuthChecking(false);
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const authParam = params.get('auth');
    const authErr = params.get('auth_error');
    const handoffCode = params.get('code');

    if (authErr) {
      setAuthBannerError(authErr);
    }
    if (params.has('auth') || params.has('auth_error') || params.has('code')) {
      window.history.replaceState({}, '', window.location.pathname);
    }

    if (authParam === 'google_handoff' && handoffCode) {
      if (oauthExchangeStartedRef.current) return;
      oauthExchangeStartedRef.current = true;
      (async () => {
        try {
          const data = await api.auth.exchangeGoogleHandoff(handoffCode);
          if (data?.authenticated && data?.user) {
            setUser(data.user);
            setGuestQuota(null);
            setAuthBannerError('');
            setActivePage('dashboard');
          }
          await refreshSession();
        } catch (err) {
          setAuthBannerError(err.message || 'Google sign-in failed. Please try again.');
          await refreshSession();
        }
      })();
      return;
    }

    if (!oauthExchangeStartedRef.current) {
      refreshSession();
    }
  }, [refreshSession]);

  useEffect(() => {
    loadHealth();
  }, [loadHealth]);

  useEffect(() => {
    if (authChecking) return;
    const accessible = resolveAccessiblePage(activePage, {
      isAuthenticated: Boolean(user),
      allowLocalUnauthed,
    });
    if (accessible !== activePage) {
      setActivePage(accessible);
      return;
    }
    persistPage(typeof window !== 'undefined' ? window.localStorage : null, accessible);
  }, [authChecking, user, allowLocalUnauthed, activePage]);

  useEffect(() => {
    if (authChecking) return;
    if (user) {
      loadConversations();
      loadSettings();
      loadProjects();
    } else {
      (async () => {
        const guestConvs = await loadConversations();
        if (guestConvs.length > 0 && !activeConversationId) {
          try {
            const data = await api.getConversation(guestConvs[0].id);
            setActiveConversationId(guestConvs[0].id);
            setMessages(data.messages || []);
          } catch {
            // ignore
          }
        }
      })();
    }
  }, [authChecking, user, loadSettings, loadConversations, loadProjects]);

  useEffect(() => {
    if (!authChecking && !user && allowLocalUnauthed && activePage === 'projects') {
      loadProjects();
    }
  }, [authChecking, user, allowLocalUnauthed, activePage, loadProjects]);

  useEffect(() => {
    if (authChecking || (!user && !allowLocalUnauthed)) return undefined;
    let cancelled = false;

    const playReminderChime = () => {
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(660, ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.14);
        gain.gain.setValueAtTime(0.08, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.36);
        setTimeout(() => ctx.close().catch(() => {}), 500);
      } catch {
        // ignore audio context restrictions
      }
    };

    const triggerNotifications = (dueList) => {
      if (!dueList.length) return;
      playReminderChime();
      setDueReminders((prev) => {
        const seen = new Set(prev.map((x) => x.id));
        return [...prev, ...dueList.filter((d) => !seen.has(d.id))];
      });

      if (typeof Notification === 'undefined') return;
      if (Notification.permission === 'granted') {
        for (const d of dueList) {
          try {
            const timeLabel = d.due_at ? new Date(d.due_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
            const notif = new Notification('Gnanesh AI Reminder', {
              body: timeLabel ? `${d.title} (Scheduled: ${timeLabel})` : d.title,
              tag: `gnanesh-reminder-${d.id}-${d.due_at}`,
              requireInteraction: true,
            });
            notif.onclick = () => {
              try {
                window.focus();
                setActivePage('reminders');
                notif.close();
              } catch {
                // ignore focus error
              }
            };
          } catch (err) {
            console.error('[Reminder Notification Error]', err);
          }
        }
      }
    };

    const scheduleNextTimer = async () => {
      if (nextReminderTimerRef.current) {
        clearTimeout(nextReminderTimerRef.current);
        nextReminderTimerRef.current = null;
      }
      try {
        const listRes = await api.reminders.list();
        if (cancelled) return;
        const pending = (listRes?.reminders || []).filter((r) => r.status === 'pending');
        if (pending.length === 0) return;

        const nowMs = Date.now();
        const nextDueMs = Math.min(...pending.map((r) => new Date(r.due_at).getTime()).filter(Number.isFinite));
        const delayMs = Math.max(250, Math.min(2147483647, nextDueMs - nowMs));
        nextReminderTimerRef.current = setTimeout(() => {
          pollDue();
        }, delayMs);
      } catch (err) {
        console.error('[Reminder Schedule Error]', err);
      }
    };

    const pollDue = async () => {
      try {
        let targets = null;
        try {
          const rawMeta = localStorage.getItem('gnanesh_ai_reminder_meta_v1');
          const parsedMeta = rawMeta ? JSON.parse(rawMeta) : null;
          if (parsedMeta && typeof parsedMeta === 'object') {
            targets = {};
            for (const [id, m] of Object.entries(parsedMeta)) {
              if (m?.phone || m?.email) {
                targets[id] = { phone: m.phone || '', email: m.email || '' };
              }
            }
          }
        } catch {
          targets = null;
        }
        const res = await api.reminders.checkDue(targets);
        if (cancelled) return;
        const due = Array.isArray(res?.due) ? res.due : [];
        if (due.length > 0) {
          triggerNotifications(due);
        }
        await scheduleNextTimer();
      } catch (err) {
        console.error('[Reminder Poll Error]', err);
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' || document.visibilityState === 'hidden') {
        pollDue();
      }
    };

    pollDue();
    const intervalId = setInterval(pollDue, 15000);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      cancelled = true;
      clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (nextReminderTimerRef.current) {
        clearTimeout(nextReminderTimerRef.current);
        nextReminderTimerRef.current = null;
      }
    };
  }, [authChecking, user, allowLocalUnauthed, reminderScheduleTick]);

  const handleLogout = async () => {
    try {
      await api.auth.logout();
    } catch {
      // ignore
    } finally {
      setUser(null);
      setConversations([]);
      setProjects([]);
      setMessages([]);
      setActiveConversationId(null);
      setActivePage('chat');
      await refreshSession();
    }
  };

  const handleAuthenticated = async (authedUser) => {
    setUser(authedUser);
    setGuestQuota(null);
    setAuthBannerError('');
    await loadConversations();
  };

  const handleNavigate = (page) => {
    const target = normalizePageId(page);
    if (!user && !allowLocalUnauthed && target !== 'chat' && target !== 'dashboard') {
      setAuthModalReason(
        'Sign in or create a free account to unlock Coding Workspace, Document Studio, Image Studio, Voice AI, Saved Projects, and Settings.'
      );
      setAuthModalOpen(true);
      return;
    }
    setActivePage(target);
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
      ['images', 'image', 'photo', 'picture', 'draw', 'studio'],
      ['auditor', 'auditor', 'audit', 'seo'],
      ['writing', 'writing', 'translate', 'grammar', 'email'],
      ['prices', 'price', 'product', 'compare'],
      ['voice', 'voice', 'speak', 'mic'],
      ['compare', 'image-tools', 'compress', 'resize', 'watermark', 'background', 'crop'],
      ['documents', 'document', 'pdf', 'docx', 'zip', 'merge', 'split'],
      ['reminders', 'reminder', 'alarm', 'schedule'],
      ['projects', 'project', 'saved'],
      ['settings', 'setting', 'ollama', 'config'],
    ];
    const match = routes.find((keys) => keys.some((k) => q.includes(k)));
    handleNavigate(match ? match[0] : 'chat');
    setQuickSearch('');
  };

  const handleNewChat = () => {
    if (!user && !allowLocalUnauthed && conversations.length > 0) {
      setAuthModalReason(
        'Guest users are limited to one chat conversation. Sign in with Google or email to start a new chat.'
      );
      setAuthModalOpen(true);
      return;
    }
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
    if (!newId) return;
    setActiveConversationId(newId);
    if (user) {
      loadConversations();
    }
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
    dashboard: 'Dashboard',
    chat: 'AI Chat Assistant',
    workspace: 'Advanced Coding Workspace',
    documents: 'Document Studio',
    images: 'Image Studio',
    auditor: 'Website Auditor',
    writing: 'Language & Writing',
    prices: 'Product Price Comparison',
    voice: 'Voice-to-Voice Chat',
    compare: 'Image Tools Studio',
    reminders: 'Smart Reminders',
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
        hideLocks={allowLocalUnauthed}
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

            <button
              type="button"
              className="topbar-icon-btn"
              aria-label="Notifications"
              onClick={() => handleNavigate('reminders')}
              title={dueReminders.length > 0 ? `${dueReminders.length} due reminder(s)` : 'Smart Reminders'}
            >
              <Bell size={17} />
              {dueReminders.length > 0 && (
                <span className="topbar-bell-badge">{dueReminders.length}</span>
              )}
            </button>

            <button
              type="button"
              className="topbar-icon-btn"
              aria-label="Help & Guides"
              onClick={() => handleNavigate('settings')}
              title="Help & Settings"
            >
              <HelpCircle size={17} />
            </button>

            <button
              type="button"
              className="topbar-icon-btn"
              aria-label="Toggle theme"
              onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
              title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
            >
              {theme === 'dark' ? <Moon size={17} /> : <Sun size={17} />}
            </button>

            <TopbarAccountMenu
              user={user}
              projects={projects}
              theme={theme}
              onChangeTheme={setTheme}
              responseLanguage={responseLanguage}
              onNavigate={handleNavigate}
              onOpenAuth={() => {
                setAuthModalReason('');
                setAuthModalOpen(true);
              }}
              onLogout={handleLogout}
              onRefreshHealth={loadHealth}
            />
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

        {dueReminders.length > 0 && activePage !== 'reminders' && (
          <div style={{ padding: '8px 18px 0' }}>
            <div
              className="alert"
              style={{
                justifyContent: 'space-between',
                background: 'rgba(245, 158, 11, 0.12)',
                border: '1px solid rgba(217, 119, 6, 0.35)',
                color: 'var(--text-primary)',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <Bell size={15} color="#D97706" />
                <span>
                  <strong>Reminder Due:</strong> {dueReminders[0].title}
                  {dueReminders.length > 1 ? ` (+${dueReminders.length - 1} more)` : ''}
                </span>
              </span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="btn-primary"
                  style={{ padding: '4px 10px', fontSize: 12 }}
                  onClick={() => handleNavigate('reminders')}
                >
                  Open Reminders
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  style={{ padding: '4px 8px', fontSize: 12 }}
                  onClick={() => setDueReminders([])}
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
            isLocalGuest={!user && allowLocalUnauthed}
          />
        )}

        <Suspense
          fallback={
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 10,
                minHeight: 260,
                color: 'var(--text-secondary)',
                fontSize: 13.5,
              }}
            >
              <Loader2 size={18} className="spin" />
              <span>Loading section...</span>
            </div>
          }
        >
          {activePage === 'chat' && (
            <ChatPage
              isGuest={!user}
              allowLocalUnauthed={allowLocalUnauthed}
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

          {activePage === 'images' && <ImageStudioPage />}

          {activePage === 'auditor' && <WebsiteAuditorPage />}

          {activePage === 'writing' && <LanguageWritingPage />}

          {activePage === 'prices' && <ProductComparisonPage />}

          {activePage === 'voice' && (
            <VoiceChatPage
              selectedModel={selectedModel}
              responseLanguage={responseLanguage}
            />
          )}

          {activePage === 'compare' && <ImageToolsStudioPage />}

          {activePage === 'reminders' && (
            <RemindersPage
              dueAlerts={dueReminders}
              onRemindersChanged={() => setReminderScheduleTick((t) => t + 1)}
              onCompleteDueAlert={(id) =>
                setDueReminders((prev) => prev.filter((x) => x.id !== id))
              }
            />
          )}

          {activePage === 'settings' && (
            <SettingsPage
              settings={settings}
              availableModels={availableModels}
              user={user}
              theme={theme}
              onChangeTheme={setTheme}
              projects={projects}
              health={health}
              onSettingsUpdated={(updated) => {
                setSettings(updated);
                setSelectedModel(updated.defaultModel);
                setResponseLanguage(updated.responseLanguage);
                loadHealth();
              }}
            />
          )}
        </Suspense>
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
