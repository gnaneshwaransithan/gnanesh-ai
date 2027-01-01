import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  Bell,
  Brain,
  Check,
  Download,
  Globe,
  Lock,
  Monitor,
  Moon,
  Palette,
  RotateCcw,
  Save,
  Settings as SettingsIcon,
  Sliders,
  Sparkles,
  Sun,
  Trash2,
  Volume2,
  Zap,
} from 'lucide-react';
import { api } from '../services/api.js';

const PREFS_META_KEY = 'gnanesh_ai_settings_ui_prefs_v1';

const RESPONSE_PRESETS = [
  {
    id: 'fast',
    label: 'Fast & Direct',
    desc: 'Brief, high-speed responses',
    temp: 0.1,
    icon: Zap,
  },
  {
    id: 'balanced',
    label: 'Balanced (Default)',
    desc: 'Natural, conversational, helpful',
    temp: 0.2,
    icon: Sparkles,
  },
  {
    id: 'creative',
    label: 'Creative / Detailed',
    desc: 'Expansive brainstorming & coding',
    temp: 0.7,
    icon: Palette,
  },
];

const VOICE_OPTIONS = [
  { id: 'rahul-en-IN', label: 'Rahul (en-IN) • Male, Indian English', lang: 'en-IN' },
  { id: 'priya-en-IN', label: 'Priya (en-IN) • Female, Indian English', lang: 'en-IN' },
  { id: 'ananya-ta-IN', label: 'Ananya (ta-IN) • Tamil', lang: 'ta-IN' },
  { id: 'aarav-hi-IN', label: 'Aarav (hi-IN) • Hindi', lang: 'hi-IN' },
];

const QUICK_MENU = [
  { id: 'ai', label: 'AI Brain & Model', icon: Brain },
  { id: 'lang', label: 'Language & Voice', icon: Globe },
  { id: 'notifications', label: 'Notifications', icon: Bell },
  { id: 'appearance', label: 'Appearance & Themes', icon: Palette },
  { id: 'privacy', label: 'Privacy & Storage', icon: Lock },
];

function loadUiPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_META_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function getTempLabel(temp) {
  const n = Number(temp);
  if (n <= 0.15) return `Focused (${n})`;
  if (n <= 0.4) return `Balanced (${n})`;
  return `Creative (${n})`;
}

export default function SettingsPage({
  settings,
  availableModels,
  user,
  theme = 'light',
  onChangeTheme,
  projects = [],
  health,
  onSettingsUpdated,
  onOpenReminders,
}) {
  const savedUiPrefs = loadUiPrefs();

  const [form, setForm] = useState({
    ollamaUrl: settings?.ollamaUrl || 'http://127.0.0.1:11434',
    defaultModel: settings?.defaultModel || 'qwen2.5-coder:3b',
    responseLanguage: settings?.responseLanguage || 'auto',
    temperature: settings?.temperature ?? 0.2,
    streamResponses: settings?.streamResponses ?? true,
    imageProvider: settings?.imageProvider || 'auto',
    localSdUrl: settings?.localSdUrl || 'http://127.0.0.1:7860',
  });

  const [displayRole, setDisplayRole] = useState(
    savedUiPrefs.displayRole || 'AI Developer & Creator'
  );
  const [voicePerson, setVoicePerson] = useState(savedUiPrefs.voicePerson || 'rahul-en-IN');
  const [uiScale, setUiScale] = useState(savedUiPrefs.uiScale || 'normal');
  const [advancedMode, setAdvancedMode] = useState(Boolean(savedUiPrefs.advancedMode));
  const [activeCategory, setActiveCategory] = useState('ai');

  const [testing, setTesting] = useState(false);
  const [notifPermission, setNotifPermission] = useState(() =>
    typeof window !== 'undefined' && typeof window.Notification !== 'undefined'
      ? window.Notification.permission
      : 'unsupported'
  );
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [saveMsg, setSaveMsg] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (settings) {
      setForm({
        ollamaUrl: settings.ollamaUrl,
        defaultModel: settings.defaultModel,
        responseLanguage: settings.responseLanguage,
        temperature: settings.temperature,
        streamResponses: settings.streamResponses,
        imageProvider: settings.imageProvider || 'auto',
        localSdUrl: settings.localSdUrl || 'http://127.0.0.1:7860',
      });
    }
  }, [settings]);

  const skipPersistRef = React.useRef(false);

  useEffect(() => {
    if (skipPersistRef.current) {
      skipPersistRef.current = false;
      return;
    }
    try {
      localStorage.setItem(
        PREFS_META_KEY,
        JSON.stringify({ displayRole, voicePerson, uiScale, advancedMode })
      );
    } catch {
      // ignore storage errors
    }
  }, [displayRole, voicePerson, uiScale, advancedMode]);

  useEffect(() => {
    const size = uiScale === 'small' ? '13px' : uiScale === 'large' ? '15px' : '14px';
    document.documentElement.style.fontSize = size;
  }, [uiScale]);

  const handleTestConnection = async () => {
    setTesting(true);
    setTestResult(null);
    setError('');
    try {
      const result = await api.testConnection({
        ollamaUrl: form.ollamaUrl,
        defaultModel: form.defaultModel,
      });
      setTestResult(result);
    } catch (err) {
      setError(err.message);
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (e) => {
    e?.preventDefault?.();
    setSaving(true);
    setSaveMsg('');
    setError('');
    try {
      const data = await api.saveSettings({
        ...form,
        temperature: Number(form.temperature),
      });
      onSettingsUpdated?.(data.settings);
      setSaveMsg('Preferences saved successfully.');
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleResetDefaults = () => {
    setForm({
      ollamaUrl: 'http://127.0.0.1:11434',
      defaultModel: modelOptions[0] || 'qwen2.5-coder:3b',
      responseLanguage: 'auto',
      temperature: 0.2,
      streamResponses: true,
      imageProvider: 'auto',
      localSdUrl: 'http://127.0.0.1:7860',
    });
    setVoicePerson('rahul-en-IN');
    setUiScale('normal');
    setSaveMsg('Reset to default values. Click Save Preferences to apply.');
    setError('');
  };

  const handleListenSample = () => {
    if (typeof window === 'undefined' || !window.speechSynthesis) return;
    window.speechSynthesis.cancel();
    const chosen = VOICE_OPTIONS.find((v) => v.id === voicePerson) || VOICE_OPTIONS[0];
    const utter = new SpeechSynthesisUtterance(
      'Hello! I am your Gnanesh AI assistant, ready to help you build and analyze.'
    );
    utter.lang = chosen.lang;
    window.speechSynthesis.speak(utter);
  };

  const handleDownloadBackup = () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      settings: form,
      uiPreferences: { displayRole, voicePerson, uiScale, theme },
      projects,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'gnanesh-ai-backup.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleClearCache = () => {
    const differsFromDefaults =
      displayRole !== 'AI Developer & Creator' ||
      voicePerson !== 'rahul-en-IN' ||
      uiScale !== 'normal' ||
      advancedMode !== false;
    if (differsFromDefaults) {
      skipPersistRef.current = true;
    }
    try {
      const cacheKeys = [
        PREFS_META_KEY,
        'gnanesh_ai_pinned_projects_v1',
        'gnanesh_ai_deleted_projects_v1',
      ];
      for (const k of cacheKeys) {
        window.localStorage.removeItem(k);
      }
    } catch {
      // ignore storage errors
    }
    setDisplayRole('AI Developer & Creator');
    setVoicePerson('rahul-en-IN');
    setUiScale('normal');
    setAdvancedMode(false);
    setTestResult(null);
    setError('');
    setSaveMsg('Temporary UI cache and browser preferences cleared. Account data in database is unchanged.');
  };

  const jumpToCategory = (catId) => {
    setActiveCategory(catId);
    const el = document.getElementById(`settings-sec-${catId}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };

  const modelOptions =
    testResult?.models?.length > 0
      ? testResult.models.map((m) => m.name)
      : availableModels?.length > 0
        ? availableModels.map((m) => m.name)
        : [form.defaultModel];

  const activePreset =
    Number(form.temperature) <= 0.15
      ? 'fast'
      : Number(form.temperature) >= 0.55
        ? 'creative'
        : 'balanced';

  const engineConnected =
    testResult !== null
      ? Boolean(testResult.connected)
      : Boolean(health?.ollama?.connected === true);
  const cloudAiConnected = Boolean(health?.aiConnected && !engineConnected);
  const accountDbLabel = !user
    ? 'Guest Session'
    : health?.database === 'postgresql'
      ? health?.dbTarget === 'local'
        ? 'Local PostgreSQL Account'
        : 'PostgreSQL Account'
      : health?.database === 'sqlite'
        ? 'Local SQLite Account'
        : 'Authenticated Account';

  const userInitial = (user?.name?.[0] || 'G').toUpperCase();

  return (
    <div className="page-scroll">
      <div className="settings-shell">
        {/* Page Header */}
        <header className="settings-header">
          <div className="settings-header-left">
            <div className="settings-header-badge">
              <SettingsIcon size={20} color="#6366F1" />
            </div>
            <div>
              <h1 className="settings-title">Settings</h1>
              <p className="settings-subtitle">
                Manage your AI preferences, language, appearance, and local runtime easily.
              </p>
            </div>
          </div>

          <button
            type="button"
            className="settings-adv-pill"
            onClick={() => setAdvancedMode((v) => !v)}
            aria-pressed={advancedMode}
          >
            <Sliders size={15} color="#6366F1" />
            <div className="settings-adv-text">
              <strong>Advanced Developer Mode</strong>
              <span>{advancedMode ? 'Developer controls shown' : 'Casual, clean mode'}</span>
            </div>
            <span className={`settings-toggle-track ${advancedMode ? 'on' : ''}`}>
              <span className="settings-toggle-knob" />
              <span className="settings-toggle-label">{advancedMode ? 'On' : 'Off'}</span>
            </span>
          </button>
        </header>

        {/* Two-Column Settings Layout */}
        <form className="settings-grid" onSubmit={handleSave}>
          {/* LEFT COLUMN */}
          <aside className="settings-left">
            {/* Profile & Account */}
            <section className="card settings-card">
              <div className="settings-card-title">Profile &amp; Account</div>
              <div className="settings-profile-row">
                <div className="settings-avatar">{userInitial}</div>
                <div className="settings-profile-meta">
                  <strong>{user?.name || 'Guest User'}</strong>
                  <span>{user?.email || 'guest@gnanesh.ai'}</span>
                </div>
              </div>

              <div className="settings-field">
                <label htmlFor="displayRole">Display Name, role / title</label>
                <input
                  id="displayRole"
                  type="text"
                  className="settings-input"
                  value={displayRole}
                  onChange={(e) => setDisplayRole(e.target.value)}
                />
              </div>

              <span className="settings-account-pill">
                {accountDbLabel}
              </span>
            </section>

            {/* Local AI Engine Status */}
            <section className="card settings-card">
              <div className="settings-card-title">Local AI Engine Status</div>
              <div className={`settings-engine-status ${engineConnected ? 'online' : 'offline'}`}>
                <div className="settings-engine-head">
                  <span className={`settings-engine-dot ${engineConnected ? 'online' : 'offline'}`} />
                  <span>
                    {engineConnected
                      ? 'Connected to Local Ollama'
                      : cloudAiConnected
                        ? `Ollama Offline (Cloud AI Active: ${health?.activeModel || 'Gemini'})`
                        : 'Ollama Offline'}
                  </span>
                </div>
                <div className="settings-engine-sub">
                  {engineConnected
                    ? 'Running 100% privately on your Mac'
                    : cloudAiConnected
                      ? 'Local Ollama is not running; cloud AI handles requests.'
                      : 'Start Ollama locally for private fallback inference.'}
                </div>
                <div className="settings-engine-actions">
                  <button
                    type="button"
                    className="btn-secondary settings-test-btn"
                    onClick={handleTestConnection}
                    disabled={testing}
                  >
                    {testing ? 'Testing...' : 'Test Connection'}
                  </button>
                  <span className={`settings-ollama-pill ${engineConnected ? 'online' : 'offline'}`}>
                    Ollama Status: {engineConnected ? 'Running' : 'Offline'}
                  </span>
                </div>
              </div>

              {testResult && (
                <div className={`alert ${testResult.connected ? 'alert-success' : 'alert-error'}`}>
                  {testResult.connected ? <Check size={14} /> : <AlertCircle size={14} />}
                  <span style={{ fontSize: 12 }}>
                    {testResult.connected
                      ? `Connected! ${testResult.models.length} local model(s) found.`
                      : testResult.error}
                  </span>
                </div>
              )}
            </section>

            {/* Quick Preferences Menu */}
            <section className="card settings-card">
              <div className="settings-card-title">Quick Preferences Menu</div>
              <div className="settings-menu-sub">Interactive Categories</div>
              <div className="settings-menu-list">
                {QUICK_MENU.map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`settings-menu-row ${activeCategory === item.id ? 'active' : ''}`}
                      onClick={() => jumpToCategory(item.id)}
                    >
                      <Icon size={15} />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>
            </section>
          </aside>

          {/* RIGHT COLUMN */}
          <div className="settings-right">
            {/* AI Model & Response Style */}
            <section id="settings-sec-ai" className="card settings-card">
              <div className="settings-card-title">AI Model &amp; Response Style</div>

              <div className="settings-field">
                <label htmlFor="defaultModel">Default AI Model</label>
                <div className="settings-model-select-wrap">
                  <select
                    id="defaultModel"
                    className="settings-select"
                    value={form.defaultModel}
                    onChange={(e) => setForm({ ...form, defaultModel: e.target.value })}
                  >
                    {modelOptions.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                  <span className="settings-optimal-pill">Optimal</span>
                </div>
              </div>

              <div className="settings-field">
                <label>AI Response Preset</label>
                <div className="settings-preset-grid">
                  {RESPONSE_PRESETS.map((preset) => {
                    const Icon = preset.icon;
                    const isActive = activePreset === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className={`settings-preset-card ${isActive ? 'active' : ''}`}
                        onClick={() => setForm({ ...form, temperature: preset.temp })}
                      >
                        <div className="settings-preset-head">
                          <Icon size={14} color={isActive ? '#4F46E5' : 'var(--text-secondary)'} />
                          <strong>{preset.label}</strong>
                        </div>
                        <span>{preset.desc}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="settings-field">
                <div className="settings-slider-top">
                  <label htmlFor="temperature">Response Creativity (Temperature)</label>
                  <span>{getTempLabel(form.temperature)}</span>
                </div>
                <input
                  id="temperature"
                  type="range"
                  className="settings-range"
                  min="0"
                  max="1"
                  step="0.05"
                  value={form.temperature}
                  onChange={(e) => setForm({ ...form, temperature: Number(e.target.value) })}
                />
                <div className="settings-slider-labels">
                  <span>Focused &amp; Accurate</span>
                  <span>Creative &amp; Varied</span>
                </div>
              </div>

              <label className="settings-checkbox-row">
                <input
                  type="checkbox"
                  checked={form.streamResponses}
                  onChange={(e) => setForm({ ...form, streamResponses: e.target.checked })}
                />
                <span>Stream words as they generate (Real-time typing)</span>
              </label>

              {advancedMode && (
                <div className="settings-adv-fields">
                  <div className="settings-field">
                    <label htmlFor="ollamaUrl">Ollama API URL</label>
                    <input
                      id="ollamaUrl"
                      type="text"
                      className="settings-input"
                      value={form.ollamaUrl}
                      onChange={(e) => setForm({ ...form, ollamaUrl: e.target.value })}
                    />
                  </div>
                  <div className="settings-field">
                    <label htmlFor="imageProvider">Image Generation Engine</label>
                    <select
                      id="imageProvider"
                      className="settings-select"
                      value={form.imageProvider}
                      onChange={(e) => setForm({ ...form, imageProvider: e.target.value })}
                    >
                      <option value="auto">
                        Auto (Local Stable Diffusion if running, else Free Pollinations)
                      </option>
                      <option value="local-sd">
                        Local Stable Diffusion / Draw Things (127.0.0.1:7860)
                      </option>
                      <option value="pollinations">Pollinations AI (Free, Zero API Key)</option>
                    </select>
                  </div>
                  <div className="settings-field">
                    <label htmlFor="localSdUrl">Local Stable Diffusion / Draw Things API URL</label>
                    <input
                      id="localSdUrl"
                      type="text"
                      className="settings-input"
                      value={form.localSdUrl}
                      onChange={(e) => setForm({ ...form, localSdUrl: e.target.value })}
                    />
                  </div>
                </div>
              )}
            </section>

            {/* Language, Voice & Output */}
            <section id="settings-sec-lang" className="card settings-card">
              <div className="settings-card-title">Language, Voice &amp; Output</div>
              <div className="settings-lang-grid">
                <div className="settings-field">
                  <label htmlFor="responseLanguage">Primary Language</label>
                  <select
                    id="responseLanguage"
                    className="settings-select"
                    value={form.responseLanguage}
                    onChange={(e) => setForm({ ...form, responseLanguage: e.target.value })}
                  >
                    <option value="auto">Auto (English, Tamil, Multi-Language)</option>
                    <option value="english">English</option>
                    <option value="tamil">Tamil (தமிழ்)</option>
                    <option value="hindi">Hindi (हिन्दी)</option>
                    <option value="telugu">Telugu (తెలుగు)</option>
                    <option value="malayalam">Malayalam (മലയാളം)</option>
                  </select>
                  <span className="settings-field-hint">
                    Automatically understands and responds in your preferred language.
                  </span>
                </div>

                <div className="settings-field">
                  <label htmlFor="voicePerson">AI Voice Person</label>
                  <div className="settings-voice-row">
                    <select
                      id="voicePerson"
                      className="settings-select"
                      value={voicePerson}
                      onChange={(e) => setVoicePerson(e.target.value)}
                    >
                      {VOICE_OPTIONS.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="btn-secondary settings-sample-btn"
                      onClick={handleListenSample}
                    >
                      <Volume2 size={14} />
                      <span>Listen Sample</span>
                    </button>
                  </div>
                </div>
              </div>
            </section>

            {/* Bottom 2-Column Row */}
            <div className="settings-dual-grid">
              <section id="settings-sec-privacy" className="card settings-card">
                <div className="settings-card-title">Storage &amp; Data Privacy</div>
                <div className="settings-privacy-note">
                  <Check size={14} color="#16A34A" />
                  <span>Projects and settings are saved in {accountDbLabel.replace(' Account', '')}; UI preferences stay in your browser.</span>
                </div>
                <div className="settings-privacy-actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={handleDownloadBackup}
                  >
                    <Download size={13} />
                    <span>Download Backup (.json)</span>
                  </button>
                  <button
                    type="button"
                    className="settings-clear-btn"
                    onClick={handleClearCache}
                  >
                    <Trash2 size={13} />
                    <span>Clear Cache &amp; Temp Data</span>
                  </button>
                </div>
              </section>

              <section id="settings-sec-appearance" className="card settings-card">
                <div className="settings-card-title">Appearance &amp; UI Style</div>
                <div className="settings-seg-row">
                  <button
                    type="button"
                    className={`settings-seg-btn ${theme === 'light' ? 'active' : ''}`}
                    onClick={() => onChangeTheme?.('light')}
                  >
                    <Sun size={13} />
                    <span>Light Mode</span>
                  </button>
                  <button
                    type="button"
                    className={`settings-seg-btn ${theme === 'dark' ? 'active' : ''}`}
                    onClick={() => onChangeTheme?.('dark')}
                  >
                    <Moon size={13} />
                    <span>Dark Mode</span>
                  </button>
                  <button
                    type="button"
                    className="settings-seg-btn"
                    onClick={() => {
                      const prefersDark =
                        typeof window !== 'undefined' &&
                        window.matchMedia?.('(prefers-color-scheme: dark)').matches;
                      onChangeTheme?.(prefersDark ? 'dark' : 'light');
                    }}
                  >
                    <Monitor size={13} />
                    <span>System Sync</span>
                  </button>
                </div>

                <div className="settings-seg-row">
                  {[
                    { id: 'small', label: 'Small' },
                    { id: 'normal', label: 'Normal' },
                    { id: 'large', label: 'Large' },
                  ].map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      className={`settings-seg-btn ${uiScale === s.id ? 'active' : ''}`}
                      onClick={() => setUiScale(s.id)}
                    >
                      {uiScale === s.id && <span className="settings-scale-dot" />}
                      <span>{s.label}</span>
                    </button>
                  ))}
                </div>
              </section>
            </div>

            <section id="settings-sec-notifications" className="card settings-card">
              <div className="settings-card-title">Notifications</div>
              <div className="settings-privacy-note">
                <Bell size={14} color="#6366F1" />
                <span>
                  Browser notification status:{' '}
                  <strong>
                    {notifPermission === 'granted'
                      ? 'Enabled'
                      : notifPermission === 'denied'
                        ? 'Blocked in browser settings'
                        : notifPermission === 'unsupported'
                          ? 'Not supported in this browser'
                          : 'Not yet enabled'}
                  </strong>
                  . Email, WhatsApp, and Web Push reminder channels are managed in Smart Reminders.
                </span>
              </div>
              <div className="settings-privacy-actions">
                {notifPermission !== 'unsupported' && notifPermission !== 'granted' && (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={async () => {
                      try {
                        const result = await window.Notification.requestPermission();
                        setNotifPermission(result);
                      } catch {
                        // ignore permission errors
                      }
                    }}
                  >
                    <Bell size={13} />
                    <span>Enable Browser Notifications</span>
                  </button>
                )}
                {typeof onOpenReminders === 'function' && (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={onOpenReminders}
                  >
                    <span>Manage Reminder Channels</span>
                  </button>
                )}
              </div>
            </section>

            {error && (
              <div className="alert alert-error">
                <AlertCircle size={15} />
                <span>{error}</span>
              </div>
            )}

            {saveMsg && (
              <div className="alert alert-success">
                <Check size={15} />
                <span>{saveMsg}</span>
              </div>
            )}

            {/* Save / Reset Footer */}
            <div className="settings-footer-bar">
              <button
                type="submit"
                className="btn-primary settings-save-btn"
                disabled={saving}
              >
                <Save size={15} />
                <span>{saving ? 'Saving Preferences...' : 'Save Preferences'}</span>
              </button>
              <button
                type="button"
                className="btn-secondary settings-reset-btn"
                onClick={handleResetDefaults}
              >
                <RotateCcw size={14} />
                <span>Reset to Defaults</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
