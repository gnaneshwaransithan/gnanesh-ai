import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Bookmark,
  Check,
  Copy,
  Download,
  FileDiff,
  FileText,
  History,
  Languages,
  Loader2,
  Mail,
  Maximize2,
  PenLine,
  RefreshCw,
  Scissors,
  Sparkles,
  Trash2,
  Volume2,
  VolumeX,
  Wand2,
} from 'lucide-react';
import { api } from '../services/api.js';
import { downloadTextFile } from '../utils/languageUtils.js';

const DRAFTS_STORAGE_KEY = 'gnanesh_ai_writing_drafts_v1';

const TASKS = [
  { id: 'grammar', label: 'Grammar & Spelling', icon: Sparkles },
  { id: 'translate', label: 'Translate', icon: Languages },
  { id: 'email', label: 'Professional Email', icon: Mail },
  { id: 'letter', label: 'Message / Letter', icon: PenLine },
  { id: 'rewrite', label: 'Rewrite Tone', icon: RefreshCw },
  { id: 'summarize', label: 'Summarize', icon: Scissors },
  { id: 'expand', label: 'Expand & Shorten', icon: Maximize2 },
  { id: 'custom', label: 'Custom Prompt', icon: Wand2 },
];

const TONES = ['professional', 'formal', 'friendly', 'informal', 'concise', 'academic'];

const FORMALITY_LEVELS = [
  { id: 'informal', label: 'Casual' },
  { id: 'concise', label: 'Neutral' },
  { id: 'professional', label: 'Professional' },
  { id: 'formal', label: 'Formal' },
];

const LANGUAGES = [
  'English',
  'Tamil',
  'Hindi',
  'Malayalam',
  'Telugu',
  'Kannada',
  'Spanish',
  'French',
  'German',
  'Italian',
  'Portuguese',
  'Arabic',
  'Japanese',
  'Korean',
  'Chinese (Simplified)',
  'Russian',
];

function loadDrafts() {
  try {
    const raw = localStorage.getItem(DRAFTS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function computeReadability(text) {
  const clean = String(text || '').trim();
  if (!clean) return { score: 0, label: '—', words: 0, sentences: 0, avgWords: 0 };
  const words = clean.split(/\s+/).filter(Boolean);
  const sentences = clean.split(/[.!?]+/).filter((s) => s.trim().length > 0);
  const sentenceCount = Math.max(1, sentences.length);
  const avgWords = Math.round((words.length / sentenceCount) * 10) / 10;
  // Simple Flesch-like heuristic for display
  const rawScore = Math.max(45, Math.min(98, Math.round(100 - Math.max(0, avgWords - 12) * 2.1)));
  const label = rawScore >= 85 ? 'Excellent / Clear' : rawScore >= 70 ? 'Good / Readable' : 'Detailed / Dense';
  return { score: rawScore, label, words: words.length, sentences: sentenceCount, avgWords };
}

function computeSimpleWordDiff(beforeText, afterText) {
  const beforeWords = String(beforeText || '').trim().split(/\s+/).filter(Boolean);
  const afterWords = String(afterText || '').trim().split(/\s+/).filter(Boolean);
  const beforeSet = new Set(beforeWords);
  const afterSet = new Set(afterWords);
  const removed = beforeWords.filter((w) => !afterSet.has(w)).slice(0, 25);
  const added = afterWords.filter((w) => !beforeSet.has(w)).slice(0, 25);
  return { removed, added };
}

export default function LanguageWritingPage() {
  const [task, setTask] = useState('grammar');
  const [expandMode, setExpandMode] = useState('expand'); // 'expand' | 'shorten'
  const [tone, setTone] = useState('professional');
  const [targetLanguage, setTargetLanguage] = useState('English');
  const [inputText, setInputText] = useState('');
  const [outputText, setOutputText] = useState('');
  const [alternatives, setAlternatives] = useState([]);
  const [provider, setProvider] = useState('');
  const [loading, setLoading] = useState(false);
  const [altLoading, setAltLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [outputTab, setOutputTab] = useState('output'); // 'output' | 'diff' | 'alternatives' | 'readability'
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [drafts, setDrafts] = useState(loadDrafts);
  const [showDraftsDrawer, setShowDraftsDrawer] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(drafts.slice(0, 15)));
    } catch {
      // ignore storage errors
    }
  }, [drafts]);

  useEffect(() => {
    return () => {
      try {
        window.speechSynthesis?.cancel();
      } catch {
        // ignore
      }
    };
  }, []);

  const inputMetrics = useMemo(() => {
    const trimmed = inputText.trim();
    const words = trimmed ? trimmed.split(/\s+/).length : 0;
    return { words, chars: inputText.length };
  }, [inputText]);

  const outputReadability = useMemo(() => computeReadability(outputText), [outputText]);
  const wordDiff = useMemo(
    () => computeSimpleWordDiff(inputText, outputText),
    [inputText, outputText]
  );

  const runWriting = async (override = {}) => {
    const rawText = (override.text ?? inputText).trim();
    if (!rawText || loading) return;
    const activeTask = override.task ?? (task === 'expand' ? expandMode : task === 'custom' ? 'rewrite' : task);
    const activeTone = override.tone ?? tone;
    const activeLang = override.targetLanguage ?? targetLanguage;

    setLoading(true);
    setError('');
    setOutputTab('output');
    try {
      const data = await api.tools.assistWriting({
        text: rawText,
        task: activeTask,
        tone: activeTone,
        targetLanguage: activeLang,
      });
      setOutputText(data.result || '');
      setProvider(data.provider || '');
    } catch (err) {
      setError(err.message || 'Writing assistant failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleRun = async (e) => {
    e.preventDefault();
    await runWriting();
  };

  const handleGenerateAlternatives = async () => {
    if (!inputText.trim() || altLoading) return;
    setAltLoading(true);
    setOutputTab('alternatives');
    setError('');
    const altTones = ['concise', 'formal', 'friendly'];
    const collected = [];
    try {
      for (const altTone of altTones) {
        const data = await api.tools.assistWriting({
          text: inputText,
          task: task === 'expand' ? expandMode : task === 'custom' ? 'rewrite' : task,
          tone: altTone,
          targetLanguage,
        });
        if (data?.result) {
          collected.push({ tone: altTone, text: data.result });
          setAlternatives([...collected]);
        }
      }
    } catch (err) {
      setError(err.message || 'Failed to generate alternative suggestions.');
    } finally {
      setAltLoading(false);
    }
  };

  const handleCopy = async () => {
    if (!outputText) return;
    try {
      await navigator.clipboard.writeText(outputText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setError('Unable to copy text to clipboard.');
    }
  };

  const handleSpeak = () => {
    if (!outputText || typeof window === 'undefined' || !window.speechSynthesis) return;
    if (isSpeaking) {
      window.speechSynthesis.cancel();
      setIsSpeaking(false);
      return;
    }
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(outputText);
    utter.onend = () => setIsSpeaking(false);
    utter.onerror = () => setIsSpeaking(false);
    setIsSpeaking(true);
    window.speechSynthesis.speak(utter);
  };

  const handleSaveDraft = () => {
    if (!outputText.trim() && !inputText.trim()) return;
    const titleBase = (inputText || outputText).trim().slice(0, 36);
    const entry = {
      id: `draft-${Date.now()}`,
      title: titleBase + (titleBase.length >= 36 ? '...' : ''),
      task,
      tone,
      targetLanguage,
      inputText,
      outputText,
      savedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };
    setDrafts((prev) => [entry, ...prev].slice(0, 15));
  };

  return (
    <div className="page-scroll">
      <div className="lang-studio-shell">
        {/* Header */}
        <header className="lang-studio-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div
              className="feature-icon-badge"
              style={{ background: 'linear-gradient(135deg, #6366F1, #A855F7)' }}
            >
              <Wand2 size={20} color="#FFFFFF" />
            </div>
            <div>
              <h1 className="card-title" style={{ fontSize: 19, marginBottom: 2 }}>
                Language &amp; Writing Studio
              </h1>
              <p style={{ color: 'var(--text-secondary)', fontSize: 13, margin: 0 }}>
                Translate, fix grammar, draft emails or letters, rewrite tones, and summarize or
                expand content using your configured AI provider.
              </p>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn-secondary"
              style={{ padding: '7px 12px', fontSize: 12.5 }}
              onClick={() => setShowDraftsDrawer((v) => !v)}
            >
              <History size={14} />
              <span>Drafts History ({drafts.length})</span>
            </button>
            <span className="feature-pill">
              <Sparkles size={12} /> Writing Assistant AI v2.0
            </span>
          </div>
        </header>

        {/* Optional Drafts Drawer */}
        {showDraftsDrawer && (
          <div className="card" style={{ display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong style={{ fontSize: 13.5 }}>Saved Writing Drafts</strong>
              <button type="button" className="btn-ghost" style={{ fontSize: 12 }} onClick={() => setShowDraftsDrawer(false)}>
                Close
              </button>
            </div>
            {drafts.length === 0 ? (
              <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                No saved drafts yet. Click &ldquo;Save to Drafts&rdquo; after generating text.
              </div>
            ) : (
              <div style={{ display: 'grid', gap: 6 }}>
                {drafts.map((d) => (
                  <div key={d.id} className="audit-history-item">
                    <div style={{ minWidth: 0 }}>
                      <strong style={{ fontSize: 12.5 }}>{d.title}</strong>
                      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                        {d.task} • {d.tone} • {d.targetLanguage} • {d.savedAt}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn-secondary"
                        style={{ padding: '4px 10px', fontSize: 12 }}
                        onClick={() => {
                          setTask(d.task);
                          setTone(d.tone);
                          setTargetLanguage(d.targetLanguage);
                          setInputText(d.inputText);
                          setOutputText(d.outputText);
                          setShowDraftsDrawer(false);
                        }}
                      >
                        Load
                      </button>
                      <button
                        type="button"
                        className="btn-ghost"
                        style={{ padding: 4 }}
                        onClick={() => setDrafts((prev) => prev.filter((x) => x.id !== d.id))}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Top Task Tabs Bar */}
        <div className="card lang-studio-taskbar">
          {TASKS.map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                className={`lang-studio-task-tab ${task === t.id ? 'active' : ''}`}
                onClick={() => setTask(t.id)}
              >
                <Icon size={14} />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>

        {/* Two-Column Studio Workspace */}
        <div className="lang-studio-grid">
          {/* LEFT COLUMN: Input & Controls */}
          <form className="card lang-studio-left-card" onSubmit={handleRun}>
            <div className="lang-studio-controls-row">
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
                    <option key={t} value={t}>
                      {t.charAt(0).toUpperCase() + t.slice(1)}
                    </option>
                  ))}
                </select>
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  Casual, Academic, Concise, Friendly
                </span>
              </div>

              <div className="form-field">
                <label className="form-label" htmlFor="writing-lang">
                  Target Language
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
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  Select output language (16 languages)
                </span>
              </div>

              <div className="form-field">
                <span className="form-label">Formality Level</span>
                <div className="lang-studio-formality-group">
                  {FORMALITY_LEVELS.map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      className={`lang-studio-formality-btn ${tone === f.id ? 'active' : ''}`}
                      onClick={() => setTone(f.id)}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {task === 'expand' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Length Mode:</span>
                <button
                  type="button"
                  className={`img-studio-preset-pill ${expandMode === 'expand' ? 'active' : ''}`}
                  onClick={() => setExpandMode('expand')}
                >
                  Expand Text
                </button>
                <button
                  type="button"
                  className={`img-studio-preset-pill ${expandMode === 'shorten' ? 'active' : ''}`}
                  onClick={() => setExpandMode('shorten')}
                >
                  Shorten Text
                </button>
              </div>
            )}

            <div className="form-field" style={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <label className="form-label" htmlFor="writing-input">
                  Input Text / Instructions
                </label>
                <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  Word count: {inputMetrics.words} words &bull; {inputMetrics.chars} chars
                </span>
              </div>
              <textarea
                id="writing-input"
                className="form-input"
                rows={11}
                style={{ flex: 1, minHeight: 230, resize: 'vertical', lineHeight: 1.55 }}
                placeholder="Paste text to translate, fix grammar, rewrite, summarize, or describe the email/letter you want to draft..."
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                required
              />
            </div>

            {/* Quick Action Pills */}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              <button
                type="button"
                className="img-studio-preset-pill"
                disabled={!inputText.trim() || loading}
                onClick={() => {
                  setTask('grammar');
                  runWriting({ task: 'grammar' });
                }}
              >
                <Sparkles size={12} /> Fix Grammar &amp; Spelling
              </button>
              <button
                type="button"
                className="img-studio-preset-pill"
                disabled={!inputText.trim() || loading}
                onClick={() => {
                  setTask('rewrite');
                  setTone('professional');
                  runWriting({ task: 'rewrite', tone: 'professional' });
                }}
              >
                Make More Professional
              </button>
              <button
                type="button"
                className="img-studio-preset-pill"
                disabled={!inputText.trim() || loading}
                onClick={() => {
                  setTask('rewrite');
                  runWriting({ task: 'rewrite' });
                }}
              >
                Change Tone
              </button>
            </div>

            {error && (
              <div className="alert alert-error">
                <AlertCircle size={15} />
                <span>{error}</span>
              </div>
            )}

            <div style={{ display: 'flex', gap: 10 }}>
              <button
                type="submit"
                className="btn-primary"
                style={{ flex: 1, justifyContent: 'center' }}
                disabled={loading || !inputText.trim()}
              >
                {loading ? <Loader2 size={15} className="spin" /> : <Sparkles size={15} />}
                <span>{loading ? 'Processing...' : 'Process & Generate'}</span>
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={loading || (!inputText && !outputText)}
                onClick={() => {
                  setInputText('');
                  setOutputText('');
                  setAlternatives([]);
                  setError('');
                }}
              >
                <Trash2 size={14} />
                <span>Clear Input</span>
              </button>
            </div>
          </form>

          {/* RIGHT COLUMN: Output, Diff, Alternatives, Metrics */}
          <div className="card lang-studio-right-card">
            <nav className="doc-studio-tabs">
              {[
                { id: 'output', label: 'Generated Output', icon: FileText },
                { id: 'diff', label: 'Changes / Diff', icon: FileDiff },
                { id: 'alternatives', label: `Alternative Suggestions (${alternatives.length})`, icon: Sparkles },
                { id: 'readability', label: 'Readability Insights', icon: Wand2 },
              ].map((t) => {
                const Icon = t.icon;
                return (
                  <button
                    key={t.id}
                    type="button"
                    className={`doc-studio-tab ${outputTab === t.id ? 'active' : ''}`}
                    onClick={() => setOutputTab(t.id)}
                  >
                    <Icon size={13} />
                    <span>{t.label}</span>
                  </button>
                );
              })}
            </nav>

            {/* Action Toolbar */}
            <div className="lang-studio-toolbar">
              <button type="button" className="btn-secondary" disabled={!outputText} onClick={handleCopy}>
                {copied ? <Check size={13} color="#16A34A" /> : <Copy size={13} />}
                <span>{copied ? 'Copied' : 'Copy Text'}</span>
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={!outputText}
                onClick={() => downloadTextFile(`writing-${task}.txt`, outputText)}
              >
                <Download size={13} />
                <span>Download .txt</span>
              </button>
              <button type="button" className="btn-secondary" disabled={!outputText} onClick={handleSpeak}>
                {isSpeaking ? <VolumeX size={13} color="#EF4444" /> : <Volume2 size={13} />}
                <span>{isSpeaking ? 'Stop Audio' : 'Listen / Read Aloud'}</span>
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={!inputText.trim() || loading}
                onClick={() => runWriting()}
              >
                <RefreshCw size={13} />
                <span>Re-generate</span>
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={!outputText && !inputText.trim()}
                onClick={handleSaveDraft}
              >
                <Bookmark size={13} />
                <span>Save to Drafts</span>
              </button>
            </div>

            <div className="lang-studio-output-body">
              {outputTab === 'output' && (
                <div className="lang-studio-output-box">
                  {outputText && (
                    <div className="lang-studio-status-row">
                      <span className="feature-pill">
                        Polished &bull; {tone.charAt(0).toUpperCase() + tone.slice(1)} Tone &bull;{' '}
                        {targetLanguage}
                      </span>
                    </div>
                  )}
                  {loading ? (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--text-secondary)', padding: 12 }}>
                      <Loader2 size={16} className="spin" />
                      <span>Generating polished output...</span>
                    </div>
                  ) : outputText ? (
                    <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.65, fontSize: 13.5 }}>
                      {outputText}
                    </div>
                  ) : (
                    <div style={{ color: 'var(--text-muted)', fontSize: 13, padding: 12 }}>
                      Your AI-generated result will appear here after you click Process &amp;
                      Generate.
                    </div>
                  )}
                </div>
              )}

              {outputTab === 'diff' && (
                <div className="lang-studio-output-box">
                  {!outputText ? (
                    <div style={{ color: 'var(--text-muted)', fontSize: 13 }}>
                      Generate output first to compare word changes against your input.
                    </div>
                  ) : (
                    <div style={{ display: 'grid', gap: 12 }}>
                      <div>
                        <div style={{ fontSize: 12, fontWeight: 600, color: '#DC2626', marginBottom: 6 }}>
                          Removed / Replaced Words ({wordDiff.removed.length})
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                          {wordDiff.removed.length === 0 ? (
                            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>None</span>
                          ) : (
                            wordDiff.removed.map((w, idx) => (
                              <span key={idx} className="lang-studio-diff-del">
                                {w}
                              </span>
                            ))
                          )}
                        </div>
                      </div>
                      <div>
                        <div style={{ fontSize: 12, fontWeight: 600, color: '#16A34A', marginBottom: 6 }}>
                          Added / Refined Words ({wordDiff.added.length})
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                          {wordDiff.added.length === 0 ? (
                            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>None</span>
                          ) : (
                            wordDiff.added.map((w, idx) => (
                              <span key={idx} className="lang-studio-diff-add">
                                {w}
                              </span>
                            ))
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {outputTab === 'alternatives' && (
                <div className="lang-studio-output-box" style={{ display: 'grid', gap: 10 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      Compare concise, formal, and friendly variations.
                    </span>
                    <button
                      type="button"
                      className="btn-primary"
                      style={{ padding: '5px 12px', fontSize: 12 }}
                      disabled={!inputText.trim() || altLoading}
                      onClick={handleGenerateAlternatives}
                    >
                      {altLoading ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
                      <span>{altLoading ? 'Generating...' : 'Generate 3 Alternatives'}</span>
                    </button>
                  </div>
                  {alternatives.map((alt) => (
                    <div key={alt.tone} className="audit-issue-card">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <strong style={{ fontSize: 12.5, textTransform: 'capitalize' }}>
                          {alt.tone} Version
                        </strong>
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ padding: '3px 8px', fontSize: 11.5 }}
                          onClick={() => {
                            setOutputText(alt.text);
                            setTone(alt.tone);
                            setOutputTab('output');
                          }}
                        >
                          Use This
                        </button>
                      </div>
                      <div style={{ fontSize: 12.5, whiteSpace: 'pre-wrap' }}>{alt.text}</div>
                    </div>
                  ))}
                </div>
              )}

              {outputTab === 'readability' && (
                <div className="lang-studio-output-box" style={{ display: 'grid', gap: 10 }}>
                  <div className="audit-metrics-mini-grid">
                    <div>
                      <span>Output Words</span>
                      <strong>{outputReadability.words}</strong>
                    </div>
                    <div>
                      <span>Sentences</span>
                      <strong>{outputReadability.sentences}</strong>
                    </div>
                    <div>
                      <span>Avg Words / Sentence</span>
                      <strong>{outputReadability.avgWords}</strong>
                    </div>
                    <div>
                      <span>Readability Score</span>
                      <strong>
                        {outputReadability.score ? `${outputReadability.score} (${outputReadability.label})` : '—'}
                      </strong>
                    </div>
                  </div>
                </div>
              )}

              {/* AI Improvements & Metrics Card */}
              <div className="lang-studio-metrics-card">
                <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8 }}>
                  AI Improvements &amp; Metrics
                </div>
                <div className="lang-studio-metrics-row">
                  <div>
                    <span>Readability Score</span>
                    <strong>
                      {outputText ? `${outputReadability.score} (${outputReadability.label})` : '—'}
                    </strong>
                  </div>
                  <div>
                    <span>Style / Tone</span>
                    <strong style={{ textTransform: 'capitalize' }}>
                      {tone} • {targetLanguage}
                    </strong>
                  </div>
                  <div>
                    <span>AI Provider</span>
                    <strong>{provider || 'Configured Provider'}</strong>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Bottom Strip: Recent Writing Drafts */}
        <section className="card" style={{ padding: '10px 14px', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: 12.5 }}>Recent Writing Drafts</strong>
          {drafts.length === 0 ? (
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Saved drafts from this browser will appear here for quick access.
            </span>
          ) : (
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              {drafts.slice(0, 4).map((d) => (
                <button
                  key={d.id}
                  type="button"
                  className="btn-ghost"
                  style={{ fontSize: 12, color: 'var(--text-secondary)' }}
                  onClick={() => {
                    setTask(d.task);
                    setTone(d.tone);
                    setTargetLanguage(d.targetLanguage);
                    setInputText(d.inputText);
                    setOutputText(d.outputText);
                  }}
                >
                  {d.title} ({d.savedAt})
                </button>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
