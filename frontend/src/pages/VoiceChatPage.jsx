import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Loader2,
  Mic,
  MicOff,
  PhoneOff,
  Play,
  RotateCcw,
  Send,
  Square,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { streamPost } from '../services/api.js';
import {
  getSpeechRecognitionClass,
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  listSpeechVoices,
  mapSpeechRecognitionError,
  speakText,
  stopSpeech,
} from '../utils/voiceUtils.js';

export default function VoiceChatPage({ selectedModel, responseLanguage }) {
  const [sessionActive, setSessionActive] = useState(false);
  const [continuous, setContinuous] = useState(true);
  const [phase, setPhase] = useState('idle'); // idle | listening | processing | speaking
  const [muted, setMuted] = useState(false);
  const [speechRate, setSpeechRate] = useState(1);
  const [voices, setVoices] = useState([]);
  const [selectedVoiceURI, setSelectedVoiceURI] = useState('');
  const [interimText, setInterimText] = useState('');
  const [manualInput, setManualInput] = useState('');
  const [transcript, setTranscript] = useState([]);
  const [error, setError] = useState('');

  const recognitionRef = useRef(null);
  const abortRef = useRef(null);
  const sessionActiveRef = useRef(false);
  const continuousRef = useRef(true);
  const mutedRef = useRef(false);
  const rateRef = useRef(1);
  const voiceRef = useRef('');
  const transcriptRef = useRef([]);

  sessionActiveRef.current = sessionActive;
  continuousRef.current = continuous;
  mutedRef.current = muted;
  rateRef.current = speechRate;
  voiceRef.current = selectedVoiceURI;
  transcriptRef.current = transcript;

  const sttSupported = isSpeechRecognitionSupported();
  const ttsSupported = isSpeechSynthesisSupported();

  useEffect(() => {
    const loadVoices = () => {
      const list = listSpeechVoices();
      setVoices(list);
      if (list.length > 0 && !voiceRef.current) {
        const preferred = list.find((v) => v.default) || list[0];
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

  const startListening = () => {
    const Recognition = getSpeechRecognitionClass();
    if (!Recognition) {
      setError('Speech recognition is not supported in this browser. You can still type below and listen to voice replies.');
      setPhase('idle');
      return;
    }

    setError('');
    setInterimText('');
    try {
      const rec = new Recognition();
      rec.lang = responseLanguage === 'tamil' ? 'ta-IN' : 'en-US';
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

  const sendVoiceTurn = async (userText) => {
    const clean = String(userText || '').trim();
    if (!clean) return;

    const userMsg = { id: `u-${Date.now()}`, role: 'user', content: clean };
    const assistantId = `a-${Date.now() + 1}`;
    const historySnapshot = transcriptRef.current.slice(-10).map((m) => ({
      role: m.role,
      content: m.content,
    }));

    setTranscript((prev) => [...prev, userMsg, { id: assistantId, role: 'assistant', content: '' }]);
    setPhase('processing');
    setError('');

    const controller = new AbortController();
    abortRef.current = controller;
    let fullResponse = '';

    try {
      await streamPost(
        '/chat',
        {
          message: clean,
          history: historySnapshot,
          model: selectedModel,
          responseLanguage,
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
          onDone: ({ content }) => {
            const finalText = content || fullResponse;
            setTranscript((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, content: finalText } : m))
            );
            if (!mutedRef.current && ttsSupported && finalText) {
              setPhase('speaking');
              speakText({
                text: finalText,
                voiceURI: voiceRef.current,
                rate: rateRef.current,
                muted: mutedRef.current,
                onStart: () => setPhase('speaking'),
                onEnd: () => {
                  if (sessionActiveRef.current && continuousRef.current) {
                    startListening();
                  } else {
                    setPhase('idle');
                  }
                },
                onError: () => setPhase('idle'),
              });
            } else {
              setPhase('idle');
            }
          },
          onError: (errMsg) => {
            setError(errMsg || 'Voice AI request failed.');
            setPhase('idle');
          },
        }
      );
    } catch (err) {
      if (err.name !== 'AbortError') {
        setError(err.message || 'Voice AI request failed.');
      }
      setPhase('idle');
    } finally {
      abortRef.current = null;
    }
  };

  const handleStartSession = () => {
    setSessionActive(true);
    sessionActiveRef.current = true;
    startListening();
  };

  const handleStopAll = () => {
    setSessionActive(false);
    sessionActiveRef.current = false;
    abortRef.current?.abort();
    try {
      recognitionRef.current?.stop();
    } catch {
      // ignore
    }
    stopSpeech();
    setInterimText('');
    setPhase('idle');
  };

  const handleNewSession = () => {
    handleStopAll();
    setTranscript([]);
    setError('');
  };

  const handleToggleMute = () => {
    const next = !muted;
    setMuted(next);
    if (next) {
      stopSpeech();
      if (phase === 'speaking') setPhase('idle');
    }
  };

  return (
    <div className="page-scroll">
      <div className="page-container" style={{ maxWidth: 920 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 10 }}>
          <div>
            <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>Voice-to-Voice AI Chat</h2>
            <p style={{ color: 'var(--text-secondary)', fontSize: 13.5 }}>
              Speak naturally, get streaming AI answers, and hear responses read aloud automatically.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <span className="feature-pill">
              Status:{' '}
              <strong style={{ marginLeft: 4 }}>
                {phase === 'listening'
                  ? 'Listening...'
                  : phase === 'processing'
                    ? 'Thinking...'
                    : phase === 'speaking'
                      ? 'Speaking...'
                      : 'Idle'}
              </strong>
            </span>
          </div>
        </div>

        {!sttSupported && (
          <div className="alert alert-error">
            <AlertCircle size={15} />
            <span>
              Browser SpeechRecognition is not available in this browser. Use Chrome/Edge for live
              microphone dictation, or type a message below to hear spoken AI replies.
            </span>
          </div>
        )}

        {error && (
          <div className="alert alert-error">
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        )}

        <div className="card" style={{ display: 'grid', gap: 14 }}>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            {!sessionActive && phase === 'idle' ? (
              <button
                type="button"
                className="btn-primary"
                onClick={handleStartSession}
                disabled={!sttSupported}
              >
                <Mic size={15} />
                <span>Start Voice Conversation</span>
              </button>
            ) : (
              <button type="button" className="btn-secondary" onClick={handleStopAll}>
                <PhoneOff size={15} />
                <span>Stop Voice Session</span>
              </button>
            )}

            {phase === 'listening' && (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  try {
                    recognitionRef.current?.stop();
                  } catch {
                    // ignore
                  }
                }}
              >
                <MicOff size={14} />
                <span>Finish Speaking</span>
              </button>
            )}

            {phase === 'speaking' && (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  stopSpeech();
                  setPhase('idle');
                }}
              >
                <Square size={13} />
                <span>Stop Audio</span>
              </button>
            )}

            <button type="button" className="btn-secondary" onClick={handleToggleMute}>
              {muted ? <VolumeX size={14} /> : <Volume2 size={14} />}
              <span>{muted ? 'Unmute Voice' : 'Mute Voice'}</span>
            </button>

            <button type="button" className="btn-ghost" onClick={handleNewSession}>
              <RotateCcw size={14} />
              <span>New Session</span>
            </button>
          </div>

          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', fontSize: 12.5 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={continuous}
                onChange={(e) => setContinuous(e.target.checked)}
              />
              <span>Continuous hands-free conversation</span>
            </label>

            {ttsSupported && voices.length > 0 && (
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <span>Voice:</span>
                <select
                  className="form-input"
                  style={{ width: 'auto', maxWidth: 220, padding: '4px 8px', fontSize: 12 }}
                  value={selectedVoiceURI}
                  onChange={(e) => setSelectedVoiceURI(e.target.value)}
                >
                  {voices.map((v) => (
                    <option key={v.voiceURI} value={v.voiceURI}>
                      {v.name} ({v.lang})
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span>Speed:</span>
              <select
                className="form-input"
                style={{ width: 'auto', padding: '4px 8px', fontSize: 12 }}
                value={speechRate}
                onChange={(e) => setSpeechRate(Number(e.target.value))}
              >
                <option value={0.85}>0.85x</option>
                <option value={1}>1.0x</option>
                <option value={1.15}>1.15x</option>
                <option value={1.3}>1.3x</option>
              </select>
            </label>
          </div>

          {interimText && (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: 'var(--radius-sm)',
                background: 'var(--bg-root)',
                border: '1px solid var(--accent-primary)',
                fontSize: 13,
              }}
            >
              <strong>Listening:</strong> {interimText}
            </div>
          )}
        </div>

        {/* Transcript */}
        <div className="card" style={{ display: 'grid', gap: 10 }}>
          <div className="card-title" style={{ marginBottom: 0 }}>
            Conversation Transcript ({transcript.length})
          </div>
          {transcript.length === 0 ? (
            <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: 0 }}>
              Start a voice conversation above or type a prompt below to hear Gnanesh AI respond.
            </p>
          ) : (
            <div style={{ display: 'grid', gap: 10 }}>
              {transcript.map((item) => (
                <div
                  key={item.id}
                  style={{
                    padding: '10px 12px',
                    borderRadius: 'var(--radius-sm)',
                    border: '1px solid var(--border-subtle)',
                    background: item.role === 'user' ? 'var(--bg-surface-elevated)' : 'var(--bg-root)',
                    display: 'grid',
                    gap: 6,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong style={{ fontSize: 12, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                      {item.role === 'user' ? 'You' : 'Gnanesh AI'}
                    </strong>
                    {item.role === 'assistant' && item.content && ttsSupported && (
                      <button
                        type="button"
                        className="btn-ghost"
                        style={{ padding: '2px 8px', fontSize: 11.5 }}
                        onClick={() =>
                          speakText({
                            text: item.content,
                            voiceURI: voiceRef.current,
                            rate: rateRef.current,
                            muted: false,
                            onStart: () => setPhase('speaking'),
                            onEnd: () => setPhase('idle'),
                          })
                        }
                      >
                        <Play size={12} />
                        <span>Replay</span>
                      </button>
                    )}
                  </div>
                  <div style={{ fontSize: 13.5, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
                    {item.content || (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--text-muted)' }}>
                        <Loader2 size={13} className="spin" /> Thinking...
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Fallback text turn */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!manualInput.trim() || phase === 'processing') return;
              const txt = manualInput.trim();
              setManualInput('');
              sendVoiceTurn(txt);
            }}
            style={{ display: 'flex', gap: 8, marginTop: 6 }}
          >
            <input
              type="text"
              className="form-input"
              style={{ flex: 1 }}
              placeholder="Or type a message to test voice reply..."
              value={manualInput}
              onChange={(e) => setManualInput(e.target.value)}
            />
            <button
              type="submit"
              className="btn-primary"
              disabled={!manualInput.trim() || phase === 'processing'}
            >
              <Send size={14} />
              <span>Send</span>
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
