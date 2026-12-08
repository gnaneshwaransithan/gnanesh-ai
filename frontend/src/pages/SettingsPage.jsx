import React, { useEffect, useState } from 'react';
import { AlertCircle, Check, RefreshCw, Save } from 'lucide-react';
import { api } from '../services/api.js';

export default function SettingsPage({ settings, availableModels, onSettingsUpdated }) {
  const [form, setForm] = useState({
    ollamaUrl: settings?.ollamaUrl || 'http://127.0.0.1:11434',
    defaultModel: settings?.defaultModel || 'qwen2.5-coder:3b',
    responseLanguage: settings?.responseLanguage || 'auto',
    temperature: settings?.temperature ?? 0.2,
    streamResponses: settings?.streamResponses ?? true,
    imageProvider: settings?.imageProvider || 'auto',
    localSdUrl: settings?.localSdUrl || 'http://127.0.0.1:7860',
  });

  const [testing, setTesting] = useState(false);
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
    e.preventDefault();
    setSaving(true);
    setSaveMsg('');
    setError('');
    try {
      const data = await api.saveSettings({
        ...form,
        temperature: Number(form.temperature),
      });
      onSettingsUpdated(data.settings);
      setSaveMsg('Settings saved successfully.');
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const modelOptions =
    testResult?.models?.length > 0
      ? testResult.models.map((m) => m.name)
      : availableModels?.length > 0
        ? availableModels.map((m) => m.name)
        : [form.defaultModel];

  return (
    <div className="page-scroll">
      <div className="page-container">
        <div>
          <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>Settings</h2>
          <p style={{ color: 'var(--text-secondary)', fontSize: 13.5 }}>
            Configure your local Ollama runtime, model selection, and language behavior.
          </p>
        </div>

        <form className="card form-grid" onSubmit={handleSave}>
          <div>
            <div className="card-title">Local AI Runtime (Ollama)</div>
            <div className="card-desc">
              Runs 100% locally on your Mac with zero cloud API keys or subscriptions.
            </div>
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor="ollamaUrl">
              Ollama API URL
            </label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                id="ollamaUrl"
                type="text"
                className="form-input"
                style={{ flex: 1 }}
                value={form.ollamaUrl}
                onChange={(e) => setForm({ ...form, ollamaUrl: e.target.value })}
              />
              <button
                type="button"
                className="btn-secondary"
                onClick={handleTestConnection}
                disabled={testing}
              >
                <RefreshCw size={14} />
                <span>{testing ? 'Testing...' : 'Test Connection'}</span>
              </button>
            </div>
          </div>

          {testResult && (
            <div className={`alert ${testResult.connected ? 'alert-success' : 'alert-error'}`}>
              {testResult.connected ? <Check size={15} /> : <AlertCircle size={15} />}
              <span>
                {testResult.connected
                  ? `Connected! Found ${testResult.models.length} local model(s).${
                      testResult.defaultModelAvailable
                        ? ` "${form.defaultModel}" is ready.`
                        : ` "${form.defaultModel}" not found — run: ollama pull ${form.defaultModel}`
                    }`
                  : testResult.error}
              </span>
            </div>
          )}

          <div className="form-field">
            <label className="form-label" htmlFor="defaultModel">
              Default AI Model
            </label>
            <select
              id="defaultModel"
              className="form-input"
              value={form.defaultModel}
              onChange={(e) => setForm({ ...form, defaultModel: e.target.value })}
            >
              {modelOptions.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor="responseLanguage">
              Default Response Language
            </label>
            <select
              id="responseLanguage"
              className="form-input"
              value={form.responseLanguage}
              onChange={(e) => setForm({ ...form, responseLanguage: e.target.value })}
            >
              <option value="auto">Auto (Match User: English / Tamil / Tanglish)</option>
              <option value="english">English</option>
              <option value="tanglish">Tanglish (Tamil + English)</option>
              <option value="tamil">Tamil (தமிழ்)</option>
            </select>
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor="temperature">
              Temperature ({form.temperature})
            </label>
            <input
              id="temperature"
              type="range"
              min="0"
              max="1"
              step="0.05"
              value={form.temperature}
              onChange={(e) => setForm({ ...form, temperature: Number(e.target.value) })}
            />
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={form.streamResponses}
              onChange={(e) => setForm({ ...form, streamResponses: e.target.checked })}
            />
            <span style={{ fontSize: 13 }}>Stream AI responses token-by-token</span>
          </label>

          <div className="form-field">
            <label className="form-label" htmlFor="imageProvider">
              Image Generation Engine
            </label>
            <select
              id="imageProvider"
              className="form-input"
              value={form.imageProvider}
              onChange={(e) => setForm({ ...form, imageProvider: e.target.value })}
            >
              <option value="auto">Auto (Local Stable Diffusion if running, else Free Pollinations)</option>
              <option value="local-sd">Local Stable Diffusion / Draw Things (127.0.0.1:7860)</option>
              <option value="pollinations">Pollinations AI (Free, Zero API Key)</option>
            </select>
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor="localSdUrl">
              Local Stable Diffusion / Draw Things API URL
            </label>
            <input
              id="localSdUrl"
              type="text"
              className="form-input"
              value={form.localSdUrl}
              onChange={(e) => setForm({ ...form, localSdUrl: e.target.value })}
            />
          </div>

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

          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button type="submit" className="btn-primary" disabled={saving}>
              <Save size={14} />
              <span>{saving ? 'Saving...' : 'Save Settings'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
