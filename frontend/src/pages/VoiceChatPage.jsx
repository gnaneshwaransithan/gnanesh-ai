import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  Loader2,
  Mic,
  MicOff,
  Pause,
  Play,
  RotateCcw,
  Send,
  SlidersHorizontal,
  Sparkles,
  Square,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { streamPost } from '../services/api.js';
import { downloadTextFile } from '../utils/languageUtils.js';
import {
  getSpeechRecognitionClass,
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  listSpeechVoices,
  mapSpeechRecognitionError,
  speakText,
  stopSpeech,
} from '../utils/voiceUtils.js';

const VOICE_LANGUAGES = [
  { id: 'auto', label: 'Auto-Detect (Match Spoken/Typed)', sttLang: 'en-IN', apiLang: 'auto' },
  { id: 'en-IN', label: 'English (India)', sttLang: 'en-IN', apiLang: 'english' },
  { id: 'en-US', label: 'English (US)', sttLang: 'en-US', apiLang: 'english' },
  { id: 'ta-IN', label: 'Tamil (தமிழ்)', sttLang: 'ta-IN', apiLang: 'tamil' },
  { id: 'hi-IN', label: 'Hindi (हिन्दी)', sttLang: 'hi-IN', apiLang: 'hindi' },
  { id: 'ml-IN', label: 'Malayalam (മലയാളം)', sttLang: 'ml-IN', apiLang: 'malayalam' },
  { id: 'te-IN', label: 'Telugu (తెలుగు)', sttLang: 'te-IN', apiLang: 'telugu' },
  { id: 'kn-IN', label: 'Kannada (ಕನ್ನಡ)', sttLang: 'kn-IN', apiLang: 'kannada' },
  { id: 'es-ES', label: 'Spanish (Español)', sttLang: 'es-ES', apiLang: 'spanish' },
  { id: 'fr-FR', label: 'French (Français)', sttLang: 'fr-FR', apiLang: 'french' },
  { id: 'de-DE', label: 'German (Deutsch)', sttLang: 'de-DE', apiLang: 'german' },
  { id: 'ar-SA', label: 'Arabic (العربية)', sttLang: 'ar-SA', apiLang: 'arabic' },
  { id: 'ja-JP', label: 'Japanese (日本語)', sttLang: 'ja-JP', apiLang: 'japanese' },
];

const VOICE_PERSONAS = [
  { id: 'male', name: 'Male (Rahul)', sub: 'Warm • Natural', pitch: 0.9, rateMult: 1.0, hint: 'male', lang: 'en-IN', icon: '👨' },
  { id: 'female', name: 'Female (Priya)', sub: 'Clear • Natural', pitch: 1.16, rateMult: 1.0, hint: 'female', lang: 'en-US', icon: '👩' },
  { id: 'mentor', name: 'Calm Mentor', sub: 'Steady & Soft', pitch: 0.82, rateMult: 0.92, hint: 'male', lang: 'en-GB', icon: '🎧' },
  { id: 'bright', name: 'Bright Host', sub: 'Upbeat & Crisp', pitch: 1.26, rateMult: 1.07, hint: 'female', lang: 'en-US', icon: '🌟' },
  { id: 'narrator', name: 'Deep Narrator', sub: 'Rich & Deep', pitch: 0.72, rateMult: 0.9, hint: 'male', lang: 'auto', icon: '🎙️' },
  { id: 'custom', name: 'Custom Pitch', sub: 'Adjustable Pitch', pitch: 1.0, rateMult: 1.0, hint: 'auto', lang: 'auto', icon: '🎚️' },
];

const CONVERSATION_MODES = [
  { id: 'interview', label: 'Mock Interview Practice', prefix: '[Role: Supportive technical interviewer] ' },
  { id: 'casual', label: 'Casual Chat', prefix: '[Role: Friendly conversational partner] ' },
  { id: 'tech', label: 'Tech Explanation', prefix: '[Role: Clear software architecture tutor] ' },
  { id: 'tutor', label: 'Language Tutor', prefix: '[Role: Patient language tutor] ' },
  { id: 'story', label: 'Storytelling', prefix: '[Role: Engaging storyteller] ' },
];

const TOPIC_STARTERS = [
  'Practice "Tell me about yourself"',
  'Explain System Design basics',
  'Practice Speaking Tamil / English',
  'Ask a quick technical question',
];

const WAVE_HEIGHTS = [35, 65, 90, 50, 80, 45, 95, 70, 55, 85, 40, 75, 60, 90, 50, 70, 85, 45, 65, 35, 55, 80, 40, 60];

function estimateDurationLabel(text = '') {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean).length;
  const secs = Math.max(2, Math.round(words / 2.4));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function detectLanguageCodeFromText(text = '') {
  const s = String(text || '');
  if (/[\u0B80-\u0BFF]/.test(s)) return 'ta-IN';
  if (/[\u0900-\u097F]/.test(s)) return 'hi-IN';
  if (/[\u0D00-\u0D7F]/.test(s)) return 'ml-IN';
  if (/[\u0C00-\u0C7F]/.test(s)) return 'te-IN';
  if (/[\u0C80-\u0CFF]/.test(s)) return 'kn-IN';
  if (/[\u0600-\u06FF]/.test(s)) return 'ar-SA';
  if (/[\u3040-\u30FF\u4E00-\u9FFF]/.test(s)) return 'ja-JP';
  return '';
}

function findMatchingVoiceURI(voices, targetLangCode, fallbackURI = '') {
  if (!Array.isArray(voices) || voices.length === 0) return fallbackURI;
  if (!targetLangCode || targetLangCode === 'auto') return fallbackURI || voices[0]?.voiceURI || '';
  const exact = voices.find((v) => v.lang?.toLowerCase() === targetLangCode.toLowerCase());
  if (exact) return exact.voiceURI;
  const prefix = targetLangCode.split('-')[0].toLowerCase();
  const partial = voices.find((v) => v.lang?.toLowerCase().startsWith(prefix));
  return partial?.voiceURI || fallbackURI || voices[0]?.voiceURI || '';
}

export default function VoiceChatPage({ selectedModel, responseLanguage }) {
  const [sessionActive, setSessionActive] = useState(false);
  const [continuous, setContinuous] = useState(true);
  const [autoScroll, setAutoScroll] = useState(true);
  const [noiseReduction, setNoiseReduction] = useState(true);
  const [phase, setPhase] = useState('idle'); // idle | listening | processing | speaking
  const [speakingMsgId, setSpeakingMsgId] = useState('');
  const [muted, setMuted] = useState(false);
  const [speechRate, setSpeechRate] = useState(1);
  const [customPitch, setCustomPitch] = useState(1.0);
  const [voices, setVoices] = useState([]);
  const [selectedPersonaId, setSelectedPersonaId] = useState('male');
  const [selectedVoiceURI, setSelectedVoiceURI] = useState('');
  const [selectedLang, setSelectedLang] = useState('auto');
  const [detectedLang, setDetectedLang] = useState('');
  const [conversationMode, setConversationMode] = useState('interview');
  const [interimText, setInterimText] = useState('');
  const [manualInput, setManualInput] = useState('');
  const [transcript, setTranscript] = useState([]);
  const [error, setError] = useState('');
  const [micLevel, setMicLevel] = useState(0);
  const [showAudioNote, setShowAudioNote] = useState(false);

  const recognitionRef = useRef(null);
  const abortRef = useRef(null);
  const sessionActiveRef = useRef(false);
  const continuousRef = useRef(true);
  const mutedRef = useRef(false);
  const rateRef = useRef(1);
  const customPitchRef = useRef(1);
  const personaRef = useRef('male');
  const voiceRef = useRef('');
  const selectedLangRef = useRef('auto');
  const voicesRef = useRef([]);
  const transcriptRef = useRef([]);
  const transcriptEndRef = useRef(null);
  const micStreamRef = useRef(null);
  const audioCtxRef = useRef(null);
  const rafRef = useRef(null);

  sessionActiveRef.current = sessionActive;
  continuousRef.current = continuous;
  mutedRef.current = muted;
  rateRef.current = speechRate;
  customPitchRef.current = customPitch;
  personaRef.current = selectedPersonaId;
  voiceRef.current = selectedVoiceURI;
  selectedLangRef.current = selectedLang;
  voicesRef.current = voices;
  transcriptRef.current = transcript;

  const sttSupported = isSpeechRecognitionSupported();
  const ttsSupported = isSpeechSynthesisSupported();

  useEffect(() => {
    const loadVoices = () => {
      const list = listSpeechVoices();
      setVoices(list);
      if (list.length > 0 && !voiceRef.current) {
        const preferred =
          list.find((v) => v.lang?.toLowerCase() === 'en-in') ||
          list.find((v) => v.default) ||
          list[0];
        setSelectedVoiceURI(preferred?.voiceURI || '');
      }
    };
    loadVoices();
    if (ttsSupported && typeof window.speechSynthesis.addEventListener === 'function') {
      window.speechSynthesis.addEventListener('voiceschanged', loadVoices);
      return () => window.speechSynthesis.removeEventListener('voiceschanged', loadVoices);
    }
    return undefined;
  }, [ttsSupported]);

  useEffect(() => {
    if (selectedLang !== 'auto' && voices.length > 0) {
      const matchedURI = findMatchingVoiceURI(voices, selectedLang, selectedVoiceURI);
      if (matchedURI && matchedURI !== selectedVoiceURI) {
        setSelectedVoiceURI(matchedURI);
      }
    }
  }, [selectedLang, voices]);

  useEffect(() => {
    if (autoScroll && transcriptEndRef.current) {
      transcriptEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [transcript, interimText, autoScroll]);

  useEffect(() => {
    const stopMeter = () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      if (micStreamRef.current) {
        micStreamRef.current.getTracks().forEach((t) => t.stop());
        micStreamRef.current = null;
      }
      if (audioCtxRef.current) {
        audioCtxRef.current.close().catch(() => {});
        audioCtxRef.current = null;
      }
      setMicLevel(0);
    };

    if (!sessionActive || muted || typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      stopMeter();
      return undefined;
    }

    let cancelled = false;
    navigator.mediaDevices
      .getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: noiseReduction,
          autoGainControl: true,
        },
      })
      .then((stream) => {
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        micStreamRef.current = stream;
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        audioCtxRef.current = ctx;
        const src = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 64;
        src.connect(analyser);
        const data = new Uint8Array(analyser.frequencyBinCount);

        const tick = () => {
          if (cancelled) return;
          analyser.getByteFrequencyData(data);
          let sum = 0;
          for (let i = 0; i < data.length; i += 1) sum += data[i];
          const avg = sum / data.length;
          setMicLevel(Math.min(100, Math.round((avg / 140) * 100)));
          rafRef.current = requestAnimationFrame(tick);
        };
        tick();
      })
      .catch(() => {
        setMicLevel(0);
      });

    return () => {
      cancelled = true;
      stopMeter();
    };
  }, [sessionActive, muted, noiseReduction]);

  useEffect(() => {
    return () => {
      sessionActiveRef.current = false;
      abortRef.current?.abort();
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
      stopSpeech();
    };
  }, []);

  const currentLangMeta = useMemo(
    () => VOICE_LANGUAGES.find((l) => l.id === selectedLang) || VOICE_LANGUAGES[0],
    [selectedLang]
  );

  const activePersona = useMemo(
    () => VOICE_PERSONAS.find((p) => p.id === selectedPersonaId) || VOICE_PERSONAS[0],
    [selectedPersonaId]
  );

  const startListening = () => {
    const Recognition = getSpeechRecognitionClass();
    if (!Recognition) {
      setError(
        'Speech recognition is not supported in this browser. You can still type below and listen to voice replies.'
      );
      setPhase('idle');
      return;
    }

    setError('');
    setInterimText('');
    try {
      const rec = new Recognition();
      const langChoice =
        selectedLangRef.current !== 'auto'
          ? selectedLangRef.current
          : detectedLang || (responseLanguage === 'tamil' ? 'ta-IN' : 'en-IN');
      rec.lang = langChoice;
      rec.interimResults = true;
      rec.continuous = false;

      let finalSpeech = '';

      rec.onresult = (event) => {
        let interim = '';
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const text = event.results[i][0]?.transcript || '';
          if (event.results[i].isFinal) {
            finalSpeech += `${text} `;
          } else {
            interim += text;
          }
        }
        setInterimText((finalSpeech + interim).trim());
      };

      rec.onerror = (event) => {
        setError(mapSpeechRecognitionError(event.error));
        setPhase('idle');
        if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
          setSessionActive(false);
        }
      };

      rec.onend = () => {
        const spoken = finalSpeech.trim();
        setInterimText('');
        if (spoken) {
          sendVoiceTurn(spoken);
        } else if (sessionActiveRef.current) {
          setPhase('idle');
        }
      };

      recognitionRef.current = rec;
      rec.start();
      setPhase('listening');
    } catch (err) {
      setError(err.message || 'Could not start voice recognition.');
      setPhase('idle');
    }
  };

  const speakWithMatchedLanguage = (text, spokenUserText = '', msgId = '') => {
    const replyLang = detectLanguageCodeFromText(text) || detectLanguageCodeFromText(spokenUserText);
    if (replyLang) setDetectedLang(replyLang);

    const personaMeta = VOICE_PERSONAS.find((p) => p.id === personaRef.current) || VOICE_PERSONAS[0];
    const effectiveLang =
      selectedLangRef.current !== 'auto' ? selectedLangRef.current : replyLang;

    let chosenVoiceURI = voiceRef.current;
    if (effectiveLang) {
      chosenVoiceURI = findMatchingVoiceURI(voicesRef.current, effectiveLang, chosenVoiceURI);
    } else if (personaMeta.hint !== 'auto' && voicesRef.current.length > 0) {
      const genderHints =
        personaMeta.hint === 'female'
          ? /female|samantha|victoria|karen|lekha|veena|zira|heera|priya|aditi|tessa/i
          : /male|rishi|daniel|alex|david|ravi|mark|aaron|fred/i;
      const hintedVoice = voicesRef.current.find((v) => genderHints.test(v.name));
      if (hintedVoice) chosenVoiceURI = hintedVoice.voiceURI;
    }

    const effectivePitch =
      personaMeta.id === 'custom' ? customPitchRef.current : personaMeta.pitch;
    const effectiveRate = rateRef.current * personaMeta.rateMult;

    speakText({
      text,
      voiceURI: chosenVoiceURI,
      rate: effectiveRate,
      pitch: effectivePitch,
      muted: mutedRef.current,
      onStart: () => {
        setPhase('speaking');
        setSpeakingMsgId(msgId);
      },
      onEnd: () => {
        setPhase('idle');
        setSpeakingMsgId('');
        if (sessionActiveRef.current && continuousRef.current) {
          startListening();
        }
      },
      onError: () => {
        setPhase('idle');
        setSpeakingMsgId('');
      },
    });
  };

  const sendVoiceTurn = async (userText) => {
    const clean = String(userText || '').trim();
    if (!clean) return;

    const userDetected = detectLanguageCodeFromText(clean);
    if (userDetected) setDetectedLang(userDetected);

    const timeLabel = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const userMsg = { id: `u-${Date.now()}`, role: 'user', content: clean, time: timeLabel };
    const assistantId = `a-${Date.now() + 1}`;
    const historySnapshot = transcriptRef.current.slice(-10).map((m) => ({
      role: m.role,
      content: m.content,
    }));

    setTranscript((prev) => [
      ...prev,
      userMsg,
      { id: assistantId, role: 'assistant', content: '', time: timeLabel },
    ]);
    setPhase('processing');
    setError('');

    const controller = new AbortController();
    abortRef.current = controller;
    let fullResponse = '';

    const modeMeta = CONVERSATION_MODES.find((m) => m.id === conversationMode);
    const langInstruction =
      selectedLangRef.current !== 'auto'
        ? `[Respond naturally in ${currentLangMeta.label}] `
        : '[Respond in the exact same language the user used] ';
    const outgoingMessage = `${langInstruction}${modeMeta?.prefix || ''}${clean}`;

    try {
      await streamPost(
        '/chat',
        {
          message: outgoingMessage,
          history: historySnapshot,
          model: selectedModel,
          responseLanguage:
            selectedLangRef.current !== 'auto' ? currentLangMeta.apiLang : responseLanguage,
          stream: true,
        },
        {
          signal: controller.signal,
          onToken: (tok) => {
            fullResponse += tok;
            setTranscript((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, content: fullResponse } : m))
            );
          },
          onError: (err) => {
            setError(err?.message || 'AI voice response failed.');
          },
        }
      );

      if (fullResponse.trim()) {
        speakWithMatchedLanguage(fullResponse, clean, assistantId);
      } else {
        setPhase('idle');
      }
    } catch (err) {
      if (err.name !== 'AbortError') {
        setError(err.message || 'Voice chat request failed.');
      }
      setPhase('idle');
    }
  };

  const handleToggleSession = () => {
    if (sessionActive) {
      setSessionActive(false);
      abortRef.current?.abort();
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
      stopSpeech();
      setSpeakingMsgId('');
      setPhase('idle');
    } else {
      setSessionActive(true);
      startListening();
    }
  };

  const handleManualSubmit = (e) => {
    e.preventDefault();
    if (!manualInput.trim() || phase === 'processing') return;
    const text = manualInput.trim();
    setManualInput('');
    sendVoiceTurn(text);
  };

  const handleExportTranscript = () => {
    if (transcript.length === 0) return;
    const lines = transcript.map(
      (m) => `[${m.time || ''}] ${m.role === 'user' ? 'You' : 'Gnanesh AI'}: ${m.content}`
    );
    downloadTextFile('voice-chat-transcript.txt', lines.join('\n\n'));
  };

  const activeBars = Math.round((micLevel / 100) * 28);

  return (
    <div className="page-scroll">
      <div className="voice-chat-shell">
        {/* Header */}
        <header className="voice-chat-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="voice-chat-header-logo">
              <img src="/gnanesh-icon.jpg" alt="Gnanesh AI" />
            </div>
            <div>
              <h1 className="card-title" style={{ fontSize: 19, marginBottom: 2 }}>
                Voice-to-Voice AI Chat
              </h1>
              <p style={{ color: 'var(--text-secondary)', fontSize: 13, margin: 0 }}>
                Speak naturally, get streaming AI answers, and hear responses read aloud
                automatically in your selected voice &amp; language.
              </p>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span className={`voice-chat-status-pill ${phase}`}>
              ●{' '}
              {phase === 'listening'
                ? 'Active & Listening'
                : phase === 'speaking'
                ? 'AI Speaking'
                : phase === 'processing'
                ? 'Thinking...'
                : sessionActive
                ? 'Session Active'
                : 'Ready'}
            </span>
            <button
              type="button"
              className="btn-secondary"
              style={{ padding: '6px 11px', fontSize: 12.5 }}
              onClick={() => {
                const next = !muted;
                setMuted(next);
                if (next) {
                  stopSpeech();
                  setSpeakingMsgId('');
                }
              }}
            >
              {muted ? <VolumeX size={14} /> : <Volume2 size={14} />}
              <span>{muted ? 'Unmute Mic' : 'Mute Mic'}</span>
            </button>
            <button
              type="button"
              className="btn-secondary"
              style={{ padding: '6px 11px', fontSize: 12.5 }}
              onClick={() => {
                abortRef.current?.abort();
                try {
                  recognitionRef.current?.stop();
                } catch {
                  // ignore
                }
                stopSpeech();
                setSpeakingMsgId('');
                setPhase('idle');
                setTranscript([]);
                setError('');
              }}
            >
              <RotateCcw size={14} />
              <span>New Session</span>
            </button>
          </div>
        </header>

        {/* Two-Column Workspace */}
        <div className="voice-chat-grid">
          {/* LEFT COLUMN */}
          <div className="voice-chat-left">
            <section className="card voice-chat-agent-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong style={{ fontSize: 15 }}>
                  {sessionActive ? 'Voice Agent Active' : 'Voice Agent Ready'}
                </strong>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  {detectedLang && selectedLang === 'auto' && (
                    <span className="feature-pill" style={{ fontSize: 11 }}>
                      {detectedLang}
                    </span>
                  )}
                  <select
                    aria-label="Voice Language"
                    className="select-compact"
                    style={{ fontSize: 11.5, padding: '3px 7px' }}
                    value={selectedLang}
                    onChange={(e) => setSelectedLang(e.target.value)}
                  >
                    {VOICE_LANGUAGES.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Multi-Layered Organic Glowing Voice Orb */}
              <div className="voice-chat-orb-stage">
                <div className={`voice-chat-orb ${phase}`}>
                  <div className="voice-chat-blob blob-1" />
                  <div className="voice-chat-blob blob-2" />
                  <div className="voice-chat-blob blob-3" />
                  <div className="voice-chat-orb-core">
                    {phase === 'processing' ? (
                      <Loader2 size={24} className="spin" color="#FFFFFF" />
                    ) : phase === 'speaking' ? (
                      <Volume2 size={24} color="#FFFFFF" />
                    ) : (
                      <Mic size={24} color="#FFFFFF" />
                    )}
                    <div className="voice-chat-orb-label">
                      {phase === 'listening'
                        ? 'LISTENING...'
                        : phase === 'speaking'
                        ? 'SPEAKING...'
                        : phase === 'processing'
                        ? 'THINKING...'
                        : 'LISTENING...'}
                    </div>
                    <div className="voice-chat-orb-sub">
                      {phase === 'speaking' ? activePersona.name : 'Speak naturally'}
                    </div>
                  </div>
                </div>
              </div>

              {interimText && (
                <div className="voice-chat-interim">
                  Heard: &ldquo;{interimText}&rdquo;
                </div>
              )}

              {/* Select Voice Persona (3x2 Grid matching reference) */}
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <span style={{ fontSize: 12.5, fontWeight: 700 }}>Select Voice Persona</span>
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ fontSize: 11.5, color: 'var(--accent-primary)', padding: '2px 6px' }}
                    onClick={() =>
                      speakWithMatchedLanguage(
                        'Hello! This is Gnanesh AI speaking in your chosen voice persona.'
                      )
                    }
                  >
                    <Volume2 size={12} /> Test Voice
                  </button>
                </div>
                <div className="voice-chat-persona-grid">
                  {VOICE_PERSONAS.map((p) => {
                    const isActive = selectedPersonaId === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        className={`voice-chat-persona-card ${isActive ? 'active' : ''}`}
                        onClick={() => {
                          setSelectedPersonaId(p.id);
                          if (p.lang && p.lang !== 'auto') {
                            setSelectedLang(p.lang);
                          }
                        }}
                      >
                        <div className="voice-chat-persona-avatar">{p.icon}</div>
                        <div style={{ minWidth: 0, flex: 1, textAlign: 'left' }}>
                          <div className="voice-chat-persona-name">{p.name}</div>
                          <div className="voice-chat-persona-sub">
                            {isActive ? 'Active' : p.sub}
                          </div>
                        </div>
                        {isActive && <CheckCircle2 size={13} color="var(--accent-primary)" />}
                      </button>
                    );
                  })}
                </div>
              </div>

              {selectedPersonaId === 'custom' && (
                <div className="voice-chat-speed-row" style={{ padding: '6px 10px', background: 'var(--bg-surface-elevated)', borderRadius: 8 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    Pitch: <strong>{customPitch.toFixed(2)}x</strong>
                  </span>
                  <input
                    type="range"
                    min={0.6}
                    max={1.7}
                    step={0.05}
                    value={customPitch}
                    onChange={(e) => setCustomPitch(Number(e.target.value))}
                    style={{ flex: 1 }}
                  />
                </div>
              )}

              {/* Speed, Toggles & Mic Meter Box */}
              <div className="voice-chat-character-box">
                <div className="voice-chat-speed-row">
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    Speed: <strong>{speechRate.toFixed(2).replace(/\.00$/, '.0')}x</strong>
                  </span>
                  <input
                    type="range"
                    min={0.75}
                    max={1.5}
                    step={0.05}
                    value={speechRate}
                    onChange={(e) => setSpeechRate(Number(e.target.value))}
                    style={{ flex: 1 }}
                  />
                  <div style={{ display: 'flex', gap: 4 }}>
                    {[0.8, 1, 1.25, 1.5].map((r) => (
                      <button
                        key={r}
                        type="button"
                        className={`img-studio-preset-pill ${Math.abs(speechRate - r) < 0.03 ? 'active' : ''}`}
                        style={{ padding: '2px 7px', fontSize: 11 }}
                        onClick={() => setSpeechRate(r)}
                      >
                        {r}x
                      </button>
                    ))}
                  </div>
                </div>

                <div className="voice-chat-toggles">
                  <label className="audit-checkbox-row" style={{ fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={continuous}
                      onChange={(e) => setContinuous(e.target.checked)}
                    />
                    <span>Continuous hands-free conversation</span>
                  </label>
                  <label className="audit-checkbox-row" style={{ fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={autoScroll}
                      onChange={(e) => setAutoScroll(e.target.checked)}
                    />
                    <span>Auto-scroll transcript</span>
                  </label>
                  <label className="audit-checkbox-row" style={{ fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={noiseReduction}
                      onChange={(e) => setNoiseReduction(e.target.checked)}
                    />
                    <span>Enhance audio noise reduction</span>
                  </label>
                </div>

                <div className="voice-chat-meter-row">
                  <span style={{ fontSize: 11.5, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                    Microphone input meter
                  </span>
                  <div className="voice-chat-meter-bars" aria-label="Microphone input level">
                    {Array.from({ length: 28 }).map((_, idx) => (
                      <span
                        key={idx}
                        className={`voice-chat-meter-bar ${idx < activeBars ? 'on' : ''}`}
                      />
                    ))}
                  </div>
                </div>
              </div>

              {error && (
                <div className="alert alert-error">
                  <AlertCircle size={15} />
                  <span>{error}</span>
                </div>
              )}

              <div style={{ display: 'flex', gap: 10 }}>
                <button
                  type="button"
                  className="btn-primary"
                  style={{ flex: 1, justifyContent: 'center' }}
                  onClick={handleToggleSession}
                  disabled={!sttSupported && !sessionActive}
                >
                  {sessionActive ? <Pause size={15} /> : <Mic size={15} />}
                  <span>
                    {sessionActive ? 'Pause Voice Conversation' : 'Start Voice Conversation'}
                  </span>
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => {
                    const next = !muted;
                    setMuted(next);
                    if (next) {
                      stopSpeech();
                      setSpeakingMsgId('');
                    }
                  }}
                >
                  {muted ? <MicOff size={14} /> : <Volume2 size={14} />}
                  <span>{muted ? 'Unmute' : 'Mute Microphone'}</span>
                </button>
              </div>
            </section>

            {/* Bottom Left: Conversation Mode & Quick Topic Starters */}
            <section className="card voice-chat-presets-card">
              <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                Conversation Mode / Prompt Preset
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {CONVERSATION_MODES.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`img-studio-preset-pill ${conversationMode === m.id ? 'active' : ''}`}
                    onClick={() => setConversationMode(m.id)}
                  >
                    {m.label}
                  </button>
                ))}
              </div>

              <div style={{ fontSize: 12.5, fontWeight: 600, marginTop: 4 }}>
                Quick Topic Starters
              </div>
              <div className="voice-chat-starters-grid">
                {TOPIC_STARTERS.map((starter) => (
                  <button
                    key={starter}
                    type="button"
                    className="voice-chat-starter-btn"
                    onClick={() => sendVoiceTurn(starter)}
                    disabled={phase === 'processing'}
                  >
                    {starter}
                  </button>
                ))}
              </div>
            </section>
          </div>

          {/* RIGHT COLUMN: Conversation Transcript */}
          <section className="card voice-chat-right-card">
            <div className="voice-chat-transcript-header">
              <div>
                <h2 style={{ fontSize: 15.5, fontWeight: 700, margin: 0 }}>
                  Conversation Transcript
                </h2>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  {sessionActive ? 'Active Session' : 'Ready'} &bull; {transcript.length} Turns
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '6px 10px', fontSize: 12 }}
                  disabled={transcript.length === 0}
                  onClick={handleExportTranscript}
                >
                  <Download size={13} />
                  <span>Export Audio &amp; Transcript</span>
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '6px 10px', fontSize: 12 }}
                  onClick={() => setShowAudioNote((v) => !v)}
                >
                  <SlidersHorizontal size={13} />
                  <span>Audio Settings</span>
                </button>
              </div>
            </div>

            {showAudioNote && (
              <div className="voice-chat-audio-banner">
                <span>
                  Persona: <strong>{activePersona.name}</strong> &bull; Language:{' '}
                  <strong>{currentLangMeta.label}</strong> &bull; Speed:{' '}
                  <strong>{speechRate}x</strong>
                </span>
              </div>
            )}

            <div className="voice-chat-transcript-body">
              {transcript.length === 0 ? (
                <div className="voice-chat-empty">
                  <Sparkles size={28} color="var(--accent-primary)" />
                  <strong style={{ fontSize: 14.5, color: 'var(--text-primary)' }}>
                    Start speaking or pick a topic starter
                  </strong>
                  <span style={{ fontSize: 12.5, maxWidth: 400 }}>
                    Choose a Voice Persona on the left and speak in any language — Gnanesh AI
                    automatically predicts the language and responds aloud.
                  </span>
                </div>
              ) : (
                transcript.map((m) => {
                  const isPlayingThis = speakingMsgId === m.id && phase === 'speaking';
                  const durLabel = estimateDurationLabel(m.content);
                  return (
                    <div key={m.id} className="voice-chat-turn">
                      <div className={`voice-chat-turn-icon ${m.role}`}>
                        {m.role === 'user' ? <Mic size={14} /> : <Play size={14} />}
                      </div>
                      <div className="voice-chat-turn-card">
                        <div className="voice-chat-turn-meta">
                          <strong>{m.role === 'user' ? 'You' : 'Gnanesh AI'}</strong>
                          {m.time && <span>({m.time})</span>}
                          <span>&bull;</span>
                          <span>
                            {m.role === 'user'
                              ? 'Audio Input'
                              : isPlayingThis
                              ? 'Speaking...'
                              : 'Speaking'}
                          </span>
                        </div>

                        <div style={{ fontSize: 13.5, lineHeight: 1.55, whiteSpace: 'pre-wrap' }}>
                          {m.content || '...'}
                        </div>

                        {m.role === 'user' && m.content && (
                          <div className="voice-chat-wave-pill">
                            <Play size={11} color="var(--text-secondary)" />
                            <div className="voice-chat-wave-bars">
                              {WAVE_HEIGHTS.map((h, i) => (
                                <span
                                  key={i}
                                  className={i < 11 ? 'filled' : ''}
                                  style={{ height: `${Math.round((h / 100) * 16)}px` }}
                                />
                              ))}
                            </div>
                            <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                              {durLabel}
                            </span>
                          </div>
                        )}

                        {m.role === 'assistant' && m.content && (
                          <div className="voice-chat-ai-footer">
                            <div className={`voice-chat-play-pill ${isPlayingThis ? 'playing' : ''}`}>
                              <button
                                type="button"
                                className="btn-ghost"
                                style={{ padding: 2 }}
                                onClick={() => {
                                  if (isPlayingThis) {
                                    stopSpeech();
                                    setSpeakingMsgId('');
                                    setPhase('idle');
                                  } else {
                                    speakWithMatchedLanguage(m.content, '', m.id);
                                  }
                                }}
                                aria-label={isPlayingThis ? 'Stop playback' : 'Play response'}
                              >
                                {isPlayingThis ? <Square size={11} /> : <Play size={11} />}
                              </button>
                              <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                                {isPlayingThis ? 'Playing...' : `${durLabel} / ${durLabel}`} &bull;{' '}
                                {speechRate}x
                              </span>
                              <button
                                type="button"
                                className="btn-secondary"
                                style={{ padding: '2px 8px', fontSize: 11 }}
                                onClick={() => speakWithMatchedLanguage(m.content, '', m.id)}
                              >
                                <RotateCcw size={10} />
                                <span>Play again</span>
                              </button>
                            </div>

                            <span className="voice-chat-feedback-note">
                              <Sparkles size={11} color="var(--accent-primary)" />
                              <span>
                                {activePersona.name} &bull; {currentLangMeta.id === 'auto' ? detectedLang || 'Auto' : currentLangMeta.id}
                              </span>
                            </span>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
              <div ref={transcriptEndRef} />
            </div>

            {/* Bottom Composer */}
            <form className="doc-studio-composer" onSubmit={handleManualSubmit}>
              <input
                type="text"
                className="form-input"
                style={{ flex: 1 }}
                placeholder="Or type a message to test voice reply..."
                value={manualInput}
                onChange={(e) => setManualInput(e.target.value)}
              />
              <button
                type="button"
                className="btn-ghost"
                style={{ padding: 7 }}
                onClick={handleToggleSession}
                title={sessionActive ? 'Pause listening' : 'Start listening'}
              >
                {sessionActive ? <MicOff size={15} color="#EF4444" /> : <Mic size={15} />}
              </button>
              <button
                type="submit"
                className="btn-primary"
                disabled={!manualInput.trim() || phase === 'processing'}
              >
                <span>Send</span>
                <Send size={13} />
              </button>
            </form>
          </section>
        </div>
      </div>
    </div>
  );
}
