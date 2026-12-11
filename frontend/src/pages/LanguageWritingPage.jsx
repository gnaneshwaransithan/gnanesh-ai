import React, { useState } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  Download,
  Languages,
  Loader2,
  Sparkles,
} from 'lucide-react';
import { api } from '../services/api.js';
import { downloadTextFile } from '../utils/languageUtils.js';

const TASKS = [
  { id: 'translate', label: 'Translate' },
  { id: 'grammar', label: 'Grammar & Spelling' },
  { id: 'email', label: 'Professional Email' },
  { id: 'letter', label: 'Message / Letter' },
  { id: 'rewrite', label: 'Rewrite Tone' },
  { id: 'summarize', label: 'Summarize' },
  { id: 'expand', label: 'Expand' },
  { id: 'shorten', label: 'Shorten' },
];

const TONES = [
  'professional',
  'formal',
  'friendly',
  'informal',
  'concise',
  'academic',
];

const LANGUAGES = [
  'English',
  'Tamil',
  'Tanglish (Tamil + English)',
  'Hindi',
  'Spanish',
  'French',
  'German',
  'Arabic',
  'Japanese',
];

export default function LanguageWritingPage() {
  const [task, setTask] = useState('grammar');
  const [tone, setTone] = useState('professional');
  const [targetLanguage, setTargetLanguage] = useState('English');
  const [inputText, setInputText] = useState('');
  const [outputText, setOutputText] = useState('');
  const [provider, setProvider] = useState('');
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');

  const handleRun = async (e) => {
    e.preventDefault();
    if (!inputText.trim() || loading) return;
    setLoading(true);
    setError('');
    try {
      const data = await api.tools.assistWriting({
        text: inputText,
        task,
        tone,
        targetLanguage,
      });
      setOutputText(data.result || '');
      setProvider(data.provider || '');
    } catch (err) {
      setError(err.message || 'Writing assistant failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleCopy = async () => {
    if (!outputText) return;
    await navigator.clipboard.writeText(outputText);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="page-scroll">
      <div className="page-container" style={{ maxWidth: 960 }}>
        <div>
          <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>Language &amp; Writing</h2>
          <p style={{ color: 'var(--text-secondary)', fontSize: 13.5 }}>
            Translate, fix grammar, draft emails or letters, rewrite tones, and summarize or
            expand content using your configured AI provider.
          </p>
        </div>

        <form className="card form-grid" onSubmit={handleRun}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {TASKS.map((t) => (
              <button
                key={t.id}
                type="button"
                className={task === t.id ? 'btn-primary' : 'btn-secondary'}
                style={{ padding: '6px 11px', fontSize: 12.5 }}
                onClick={() => setTask(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className="responsive-two-col">
            <div className="form-field">
              <label className="form-label" htmlFor="writing-tone">
                Tone / Style
              </label>
              <select
                id="writing-tone"
                className="form-input"
                value={tone}
                onChange={(e) => setTone(e.target.value)}
              >
                {TONES.map((t) => (
                  <option key={t} value={t} style={{ textTransform: 'capitalize' }}>
                    {t.charAt(0).toUpperCase() + t.slice(1)}
                  </option>
                ))}
              </select>
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="writing-lang">
                Output Language
              </label>
              <select
                id="writing-lang"
                className="form-input"
                value={targetLanguage}
                onChange={(e) => setTargetLanguage(e.target.value)}
              >
                {LANGUAGES.map((lang) => (
                  <option key={lang} value={lang}>
                    {lang}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {error && (
            <div className="alert alert-error">
              <AlertCircle size={15} />
              <span>{error}</span>
            </div>
          )}

          <div className="responsive-two-col">
            <div className="form-field">
              <label className="form-label" htmlFor="writing-input">
                Input Text / Instructions
              </label>
              <textarea
                id="writing-input"
                className="form-input"
                rows={10}
                placeholder="Paste text to translate, fix grammar, rewrite, summarize, or describe the email/letter you want to draft..."
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                required
              />
            </div>

            <div className="form-field">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <label className="form-label" htmlFor="writing-output">
                  Output {provider ? `(${provider})` : ''}
                </label>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={!outputText}
                    onClick={handleCopy}
                  >
                    {copied ? <Check size={13} color="var(--success)" /> : <Copy size={13} />}
                    <span>{copied ? 'Copied' : 'Copy'}</span>
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={!outputText}
                    onClick={() => downloadTextFile(`writing-${task}.txt`, outputText)}
                  >
                    <Download size={13} />
                    <span>Download</span>
                  </button>
                </div>
              </div>
              <textarea
                id="writing-output"
                className="form-input"
                rows={10}
                readOnly
                placeholder="Your generated or edited text will appear here..."
                value={outputText}
              />
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                setInputText('');
                setOutputText('');
                setError('');
              }}
            >
              Clear
            </button>
            <button type="submit" className="btn-primary" disabled={loading || !inputText.trim()}>
              {loading ? <Loader2 size={15} className="spin" /> : <Sparkles size={15} />}
              <span>{loading ? 'Processing...' : 'Generate'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
