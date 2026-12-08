import React, { useCallback, useEffect, useState } from 'react';
import { Menu } from 'lucide-react';
import Sidebar from './components/Sidebar.jsx';
import ChatPage from './pages/ChatPage.jsx';
import WorkspacePage from './pages/WorkspacePage.jsx';
import ProjectsPage from './pages/ProjectsPage.jsx';
import SettingsPage from './pages/SettingsPage.jsx';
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
  const [activePage, setActivePage] = useState('chat');
  const [sidebarOpen, setSidebarOpen] = useState(false);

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

  useEffect(() => {
    loadHealth();
    loadSettings();
    loadConversations();
    loadProjects();
  }, [loadHealth, loadSettings, loadConversations, loadProjects]);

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
    projects: 'Saved Projects',
    settings: 'Settings',
  };

  return (
    <div className="app-shell">
      <Sidebar
        activePage={activePage}
        onNavigate={setActivePage}
        onNewChat={handleNewChat}
        conversations={conversations}
        activeConversationId={activeConversationId}
        onSelectConversation={handleSelectConversation}
        onDeleteConversation={handleDeleteConversation}
        health={health}
        onRefreshHealth={loadHealth}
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
            <span style={{ fontWeight: 600, fontSize: 14 }}>{pageTitles[activePage]}</span>
          </div>

          <div className="topbar-right">
            <select
              className="select-compact"
              value={selectedModel}
              onChange={(e) => setSelectedModel(e.target.value)}
              aria-label="Active AI model"
              title="Select local Ollama model"
            >
              {modelChoices.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </div>
        </header>

        {activePage === 'chat' && (
          <ChatPage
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
    </div>
  );
}
