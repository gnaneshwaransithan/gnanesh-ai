import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  Cpu,
  Download,
  FileCode2,
  Image as ImageIcon,
  Loader2,
  Mic,
  MicOff,
  Paperclip,
  RotateCw,
  Send,
  Square,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import MarkdownRenderer from '../components/MarkdownRenderer.jsx';
import { AbstractAiOrb } from '../components/BrandLogo.jsx';
import { api, resolveApiUrl, streamPost } from '../services/api.js';
import { ACCEPTED_FILE_EXTENSIONS, downloadTextFile } from '../utils/languageUtils.js';
import {
  getSpeechRecognitionClass,
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  mapSpeechRecognitionError,
  speakText,
  stopSpeech,
} from '../utils/voiceUtils.js';

const SAFE_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

function getSafeChatImageSrc(img, resolveApiUrlFn) {
  if (img?.dataUrl) {
    const raw = String(img.dataUrl).trim();
    if (SAFE_IMAGE_DATA_URL_RE.test(raw)) return raw;
    return '';
  }
  const resolved = resolveApiUrlFn(img?.url);
  if (!resolved) return '';
  if (resolved.startsWith('/') || /^https?:\/\//i.test(resolved)) return resolved;
  return '';
}

export default function ChatPage({
  isGuest = false,
  allowLocalUnauthed = false,
  guestQuota = null,
  onGuestQuotaUpdate,
  onRequireAuth,
  conversationId,
  messages,
  setMessages,
  selectedModel,
  responseLanguage,
  onConversationCreated,
  ollamaConnected,
}) {
  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [imageMode, setImageMode] = useState(false);
  const [imageRefFile, setImageRefFile] = useState(null);
  const [imageRefPreview, setImageRefPreview] = useState('');
  const [imageStatus, setImageStatus] = useState('');
  const [copiedMsgId, setCopiedMsgId] = useState(null);
  const [error, setError] = useState('');
  const [isListening, setIsListening] = useState(false);
  const [speakingMsgId, setSpeakingMsgId] = useState(null);
  const [voiceMuted, setVoiceMuted] = useState(false);
  const recognitionRef = useRef(null);

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
      stopSpeech();
    };
  }, []);

  const handleToggleMic = () => {
    if (isListening) {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
      setIsListening(false);
      return;
    }

    const Recognition = getSpeechRecognitionClass();
    if (!Recognition) {
      setError('Speech recognition is not supported in this browser. Try Chrome or Edge.');
      return;
    }

    setError('');
    try {
      const rec = new Recognition();
      rec.lang = responseLanguage === 'tamil' ? 'ta-IN' : 'en-US';
      rec.interimResults = true;
      rec.continuous = false;
      const baseInput = input.trim();

      rec.onresult = (event) => {
        let transcript = '';
        for (let i = 0; i < event.results.length; i += 1) {
          transcript += event.results[i][0]?.transcript || '';
        }
        const combined = baseInput ? `${baseInput} ${transcript.trim()}` : transcript.trim();
        setInput(combined);
      };

      rec.onerror = (event) => {
        setError(mapSpeechRecognitionError(event.error));
        setIsListening(false);
      };

      rec.onend = () => {
        setIsListening(false);
      };

      recognitionRef.current = rec;
      rec.start();
      setIsListening(true);
    } catch (err) {
      setError(err.message || 'Could not start microphone recognition.');
      setIsListening(false);
    }
  };

  const handleSpeakMessage = (msgId, text) => {
    if (speakingMsgId === msgId) {
      stopSpeech();
      setSpeakingMsgId(null);
      return;
    }
    if (!isSpeechSynthesisSupported()) {
      setError('Text-to-speech playback is not supported in this browser.');
      return;
    }
    if (voiceMuted) {
      setError('Voice playback is muted. Unmute to listen to responses.');
      return;
    }
    setError('');
    speakText({
      text,
      muted: voiceMuted,
      onStart: () => setSpeakingMsgId(msgId),
      onEnd: () => setSpeakingMsgId(null),
      onError: () => setSpeakingMsgId(null),
    });
  };

  const fileInputRef = useRef(null);
  const imageRefInputRef = useRef(null);
  const messagesEndRef = useRef(null);
  const abortRef = useRef(null);
  const tokenBufferRef = useRef('');
  const rafIdRef = useRef(null);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isStreaming]);

  useEffect(() => {
    return () => {
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      abortRef.current?.abort();
    };
  }, []);

  const handleFileAttach = async (e) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    setError('');

    const imageFiles = files.filter((f) => f.type.startsWith('image/'));
    const codeFiles = files.filter((f) => !f.type.startsWith('image/'));

    try {
      for (const imgFile of imageFiles) {
        const res = await api.uploadImage(imgFile);
        if (res.image) {
          setAttachments((prev) => [...prev, res.image].slice(0, 15));
        }
      }
      if (codeFiles.length > 0) {
        const data = await api.uploadFiles(codeFiles);
        setAttachments((prev) => [...prev, ...data.files].slice(0, 15));
        if (data.rejected?.length) {
          setError(data.rejected.map((r) => r.error).join(' '));
        }
      }
    } catch (err) {
      setError(err.message);
    } finally {
      e.target.value = '';
    }
  };

  const removeAttachment = (id) => {
    setAttachments((prev) => prev.filter((f) => f.id !== id));
  };

  const handleStop = () => {
    if (rafIdRef.current) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    tokenBufferRef.current = '';
    abortRef.current?.abort();
    setIsStreaming(false);
  };

  const handleCopyMessage = async (id, text) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMsgId(id);
      setTimeout(() => setCopiedMsgId(null), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleRegenerate = (msgIndex) => {
    if (isStreaming) return;
    for (let i = msgIndex - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'user') {
        const targetUser = messages[i];
        const priorHistory = messages.slice(0, i);
        const prevAttachments = Array.isArray(targetUser.attachments) ? targetUser.attachments : [];
        handleSend(targetUser.content, {
          overrideAttachments: prevAttachments,
          overrideHistory: priorHistory,
          regenerate: true,
          restoreOnError: messages,
        });
        return;
      }
    }
  };

  const handleSend = async (overrideText, opts = {}) => {
    const isOverride = overrideText !== undefined;
    const text = (isOverride ? overrideText : input).trim();
    const currentAttachments = Array.isArray(opts.overrideAttachments)
      ? opts.overrideAttachments
      : [...attachments];
    const baseHistory = Array.isArray(opts.overrideHistory) ? opts.overrideHistory : messages;
    const isRegenerate = Boolean(opts.regenerate);
    const restoreSnapshot = Array.isArray(opts.restoreOnError) ? opts.restoreOnError : null;
    if ((!text && currentAttachments.length === 0) || isStreaming) return;

    setError('');
    if (!isOverride) {
      setInput('');
      setAttachments([]);
    }

    const userMsg = {
      id: `local-user-${Date.now()}`,
      role: 'user',
      content: text,
      attachments: currentAttachments,
    };
    const assistantMsgId = `local-ai-${Date.now()}`;
    const assistantMsg = {
      id: assistantMsgId,
      role: 'assistant',
      content: '',
    };

    setMessages([...baseHistory, userMsg, assistantMsg]);
    setIsStreaming(true);

    const controller = new AbortController();
    abortRef.current = controller;
    tokenBufferRef.current = '';
    setImageStatus('');
    let receivedFirstToken = false;

    const flushTokens = () => {
      rafIdRef.current = null;
      const chunk = tokenBufferRef.current;
      if (!chunk) return;
      tokenBufferRef.current = '';
      setMessages((prev) =>
        prev.map((m) =>
          m.id === assistantMsgId ? { ...m, content: m.content + chunk } : m
        )
      );
    };

    try {
      if (imageMode) {
        if (!text) {
          setError('Please enter an image prompt.');
          setMessages((prev) => prev.filter((m) => m.id !== assistantMsgId && m.id !== userMsg.id));
          setIsStreaming(false);
          return;
        }
        if (imageRefFile) {
          setError(
            'Reference images are not supported by the active Cloudflare FLUX (@cf/black-forest-labs/flux-1-schnell) text-to-image model. Remove the reference image to generate.'
          );
          setMessages((prev) =>
            restoreSnapshot
              ? restoreSnapshot
              : prev.filter((m) => m.id !== assistantMsgId && m.id !== userMsg.id)
          );
          setIsStreaming(false);
          return;
        }
        setImageStatus('Generating image with @cf/black-forest-labs/flux-1-schnell...');
        const data = await api.generateImage({
          prompt: text,
          referenceFile: null,
          signal: controller.signal,
        });
        if (imageRefPreview) URL.revokeObjectURL(imageRefPreview);
        setImageRefFile(null);
        setImageRefPreview('');
        const img = data.image;
        const ext = img.mimeType === 'image/jpeg' ? 'jpg' : 'png';
        const imgAttachment = {
          id: `gen-img-${Date.now()}`,
          type: 'generated-image',
          dataUrl: img.dataUrl,
          url: img.dataUrl,
          mimeType: img.mimeType,
          model: img.model,
          prompt: img.prompt || text,
          name: `gnanesh-ai-image-${Date.now()}.${ext}`,
        };
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantMsgId
              ? {
                  ...m,
                  content: img.text || `Generated image using \`${img.model}\`.`,
                  attachments: [imgAttachment],
                }
              : m
          )
        );
        return;
      }

      await streamPost(
        '/chat',
        {
          conversationId: isGuest ? null : conversationId,
          message: text,
          attachments: currentAttachments,
          regenerate: isRegenerate,
          history: isGuest
            ? baseHistory
                .filter((m) => m && typeof m.content === 'string' && m.content.trim())
                .slice(-9)
                .map((m) => ({ role: m.role, content: m.content }))
            : undefined,
          model: selectedModel,
          responseLanguage,
        },
        {
          signal: controller.signal,
          onMeta: (meta) => {
            if (meta.guest) {
              onGuestQuotaUpdate?.(meta.guest);
            }
            if (meta.isNewConversation && meta.conversationId) {
              onConversationCreated(meta.conversationId);
            }
          },
          onToken: (token) => {
            tokenBufferRef.current += token;
            if (!receivedFirstToken) {
              // Render first token immediately for lowest perceived TTFT
              receivedFirstToken = true;
              flushTokens();
              return;
            }
            if (!rafIdRef.current) {
              rafIdRef.current = requestAnimationFrame(flushTokens);
            }
          },
          onStatus: (status) => {
            setImageStatus(status?.message || 'Reading website...');
          },
          onImageStatus: (status) => {
            setImageStatus(status?.message || 'Generating image...');
          },
          onImage: (imageAttachment) => {
            setImageStatus('');
            if (!imageAttachment) return;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantMsgId
                  ? { ...m, attachments: [...(m.attachments || []), imageAttachment] }
                  : m
              )
            );
          },
          onDone: (doneData) => {
            setImageStatus('');
            if (doneData?.guest) {
              onGuestQuotaUpdate?.(doneData.guest);
            }
            if (rafIdRef.current) {
              cancelAnimationFrame(rafIdRef.current);
              rafIdRef.current = null;
            }
            flushTokens();
            if (doneData?.message?.content) {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsgId ? { ...m, content: doneData.message.content } : m
                )
              );
            }
            setIsStreaming(false);
          },
          onError: (err) => {
            if (rafIdRef.current) {
              cancelAnimationFrame(rafIdRef.current);
              rafIdRef.current = null;
            }
            tokenBufferRef.current = '';
            setImageStatus('');
            if (err?.guest) {
              onGuestQuotaUpdate?.(err.guest);
            }
            setError(err.message);
            setMessages((prev) =>
              restoreSnapshot && !receivedFirstToken
                ? restoreSnapshot
                : prev.filter((m) => !(m.id === assistantMsgId && !m.content))
            );
            setIsStreaming(false);
          },
        }
      );
    } catch (err) {
      if (err.guest) {
        onGuestQuotaUpdate?.(err.guest);
      }
      if (err.code === 'AUTH_REQUIRED' || err.code === 'GUEST_LIMIT_REACHED') {
        onRequireAuth?.(err.message);
      }
      if (err.name !== 'AbortError') {
        setError(err.message || 'Failed to communicate with Gnanesh AI backend.');
      }
      setMessages((prev) =>
        restoreSnapshot && !receivedFirstToken
          ? restoreSnapshot
          : prev.filter((m) => !(m.id === assistantMsgId && !m.content))
      );
    } finally {
      setImageStatus('');
      setIsStreaming(false);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const guestLimitReached =
    Boolean(isGuest && !allowLocalUnauthed && guestQuota && guestQuota.remainingToday <= 0);

  return (
    <div className="chat-page">
      <div className="chat-messages">
        {!ollamaConnected && (
          <div className="chat-container" style={{ marginBottom: 16 }}>
            <div className="alert alert-error">
              <AlertCircle size={16} />
              <span>
                Local Ollama runtime is not reachable. Start Ollama (`ollama serve`) and ensure{' '}
                <code>qwen2.5-coder:3b</code> is pulled, or check Settings.
              </span>
            </div>
          </div>
        )}

        {messages.length === 0 ? (
          <div className="welcome-screen">
            <AbstractAiOrb />
            <h1 className="welcome-title">Gnanesh AI</h1>
            <p className="welcome-subtitle">Your Personal AI Assistant</p>
          </div>
        ) : (
          <div className="chat-container">
            {messages.map((msg, msgIndex) => (
              <div key={msg.id} className={`message-row ${msg.role}`}>
                <div className={`message-avatar ${msg.role === 'user' ? 'user' : 'ai'}`}>
                  {msg.role === 'user' ? 'You' : 'GA'}
                </div>
                <div className="message-bubble">
                  {msg.attachments?.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 8 }}>
                      {msg.attachments
                        .filter((f) => f.type === 'generated-image')
                        .map((img, idx) => {
                          const safeImgSrc = getSafeChatImageSrc(img, resolveApiUrl);
                          if (!safeImgSrc) return null;
                          return (
                          <div key={img.id || idx} className="generated-image-card">
                            <img
                              src={safeImgSrc}
                              alt={img.prompt || 'Generated AI image'}
                              className="generated-image-preview"
                            />
                            <div className="generated-image-footer">
                              <span>
                                {img.model
                                  ? `${img.model} • ${img.mimeType || 'image/png'}`
                                  : `${img.provider === 'local-sd' ? 'Local SD' : 'Pollinations AI'} • ${img.width}×${img.height}`}
                              </span>
                              <a
                                href={safeImgSrc}
                                download={img.name || 'gnanesh-ai-image.png'}
                                className="btn-ghost"
                                style={{ textDecoration: 'none' }}
                              >
                                <Download size={13} />
                                <span>Download</span>
                              </a>
                            </div>
                          </div>
                          );
                        })}
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {msg.attachments
                          .filter(
                            (f) => f.type !== 'generated-image' && f.type !== 'url-analysis'
                          )
                          .map((file, idx) => (
                            <span key={file.id || idx} className="attachment-chip">
                              {file.type === 'uploaded-image' ? (
                                <img
                                  src={resolveApiUrl(file.url)}
                                  alt={file.name}
                                  className="uploaded-image-thumb"
                                />
                              ) : (
                                <FileCode2 size={13} />
                              )}
                              <span>{file.name}</span>
                            </span>
                          ))}
                      </div>
                    </div>
                  )}
                  {msg.role === 'assistant' ? (
                    msg.content ? (
                      <>
                        <MarkdownRenderer content={msg.content} />
                        {!isStreaming && (
                          <div className="message-actions">
                            <button
                              type="button"
                              className="btn-ghost"
                              onClick={() => handleSpeakMessage(msg.id, msg.content)}
                              title={speakingMsgId === msg.id ? 'Stop speaking' : 'Listen to response'}
                            >
                              {speakingMsgId === msg.id ? (
                                <Square size={12} color="#EF4444" />
                              ) : (
                                <Volume2 size={13} />
                              )}
                              <span>{speakingMsgId === msg.id ? 'Stop' : 'Listen'}</span>
                            </button>
                            <button
                              type="button"
                              className="btn-ghost"
                              onClick={() => handleCopyMessage(msg.id, msg.content)}
                              title="Copy response"
                            >
                              {copiedMsgId === msg.id ? (
                                <Check size={13} color="#22C55E" />
                              ) : (
                                <Copy size={13} />
                              )}
                              <span>{copiedMsgId === msg.id ? 'Copied' : 'Copy'}</span>
                            </button>
                            <button
                              type="button"
                              className="btn-ghost"
                              onClick={() =>
                                downloadTextFile(`gnanesh-ai-report-${Date.now()}.md`, msg.content)
                              }
                              title="Download as Markdown (.md)"
                            >
                              <Download size={13} />
                              <span>.md</span>
                            </button>
                            <button
                              type="button"
                              className="btn-ghost"
                              onClick={() => {
                                const plain = msg.content
                                  .replace(/^#{1,6}\s+/gm, '')
                                  .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
                                  .replace(/\*\*([^*]+)\*\*/g, '$1');
                                downloadTextFile(`gnanesh-ai-report-${Date.now()}.txt`, plain);
                              }}
                              title="Download as Plain Text (.txt)"
                            >
                              <Download size={13} />
                              <span>.txt</span>
                            </button>
                            {msgIndex === messages.length - 1 && (
                              <button
                                type="button"
                                className="btn-ghost"
                                onClick={() => handleRegenerate(msgIndex)}
                                title="Regenerate response"
                              >
                                <RotateCw size={13} />
                                <span>
                                  {msg.attachments?.some((a) => a.type === 'generated-image')
                                    ? 'Generate Another'
                                    : 'Regenerate'}
                                </span>
                              </button>
                            )}
                          </div>
                        )}
                      </>
                    ) : (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          color: 'var(--text-secondary)',
                        }}
                      >
                        {imageStatus ? (
                          <ImageIcon size={15} color="#A78BFA" />
                        ) : (
                          <Loader2 size={15} className="spin" />
                        )}
                        <span>{imageStatus || 'Analyzing and generating response...'}</span>
                      </div>
                    )
                  ) : (
                    <div style={{ whiteSpace: 'pre-wrap' }}>{msg.content}</div>
                  )}
                </div>
              </div>
            ))}
            <div ref={messagesEndRef} />
          </div>
        )}
      </div>

      <div className="chat-composer-wrap">
        {guestLimitReached && (
          <div className="chat-container" style={{ marginBottom: 10 }}>
            <div
              className="alert alert-error"
              style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}
            >
              <span>
                You&apos;ve used all {guestQuota.dailyLimit} free messages. Sign in to continue chatting.
              </span>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '5px 10px', fontSize: 12 }}
                  onClick={() =>
                    onRequireAuth?.(
                      `You've used all ${guestQuota.dailyLimit} free messages. Sign in to continue chatting.`
                    )
                  }
                >
                  Google Login
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  style={{ padding: '5px 10px', fontSize: 12 }}
                  onClick={() =>
                    onRequireAuth?.(
                      `You've used all ${guestQuota.dailyLimit} free messages. Sign in to continue chatting.`
                    )
                  }
                >
                  Email Login
                </button>
              </div>
            </div>
          </div>
        )}

        {error && (
          <div className="chat-container" style={{ marginBottom: 10 }}>
            <div className="alert alert-error">
              <AlertCircle size={15} />
              <span>{error}</span>
            </div>
          </div>
        )}

        <div className="chat-composer">
          {(attachments.length > 0 || imageRefFile) && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {imageRefFile && (
                <span className="attachment-chip">
                  {imageRefPreview && (
                    <img
                      src={imageRefPreview}
                      alt={imageRefFile.name}
                      className="uploaded-image-thumb"
                    />
                  )}
                  <span>Ref: {imageRefFile.name}</span>
                  <button
                    type="button"
                    onClick={() => {
                      if (imageRefPreview) URL.revokeObjectURL(imageRefPreview);
                      setImageRefFile(null);
                      setImageRefPreview('');
                    }}
                    title="Remove reference image"
                    style={{ display: 'inline-flex', color: 'var(--text-muted)' }}
                  >
                    <X size={12} />
                  </button>
                </span>
              )}
              {attachments.map((file) => (
                <span key={file.id} className="attachment-chip">
                  {file.type === 'uploaded-image' ? (
                    <img src={resolveApiUrl(file.url)} alt={file.name} className="uploaded-image-thumb" />
                  ) : (
                    <FileCode2 size={13} />
                  )}
                  <span>{file.name}</span>
                  <button
                    type="button"
                    onClick={() => removeAttachment(file.id)}
                    title="Remove file"
                    style={{ display: 'inline-flex', color: 'var(--text-muted)' }}
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <textarea
            className="chat-textarea"
            rows={3}
            disabled={guestLimitReached}
            placeholder={
              guestLimitReached
                ? `You've used all ${guestQuota?.dailyLimit || 15} free messages. Sign in to continue chatting.`
                : imageMode
                  ? 'Describe the image to generate with @cf/black-forest-labs/flux-1-schnell...'
                  : 'Ask anything about coding, projects, or ideas...'
            }
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
          />

          <div className="composer-toolbar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={`${ACCEPTED_FILE_EXTENSIONS},image/png,image/jpeg,image/webp`}
                onChange={handleFileAttach}
                style={{ display: 'none' }}
              />
              <input
                ref={imageRefInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (!file) return;
                  if (!['image/png', 'image/jpeg', 'image/jpg', 'image/webp'].includes(file.type)) {
                    setError('Reference image must be PNG, JPEG, or WebP.');
                    return;
                  }
                  if (file.size > 4 * 1024 * 1024) {
                    setError('Reference image must be 4 MB or smaller.');
                    return;
                  }
                  setError('');
                  if (imageRefPreview) URL.revokeObjectURL(imageRefPreview);
                  setImageRefFile(file);
                  setImageRefPreview(URL.createObjectURL(file));
                }}
                style={{ display: 'none' }}
              />
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  if (isGuest && !allowLocalUnauthed) {
                    onRequireAuth?.(
                      'Sign in or create a free account to attach files or images.'
                    );
                    return;
                  }
                  fileInputRef.current?.click();
                }}
                title="Attach source code or image files"
              >
                <Paperclip size={14} />
                <span>Attach</span>
              </button>
              <button
                type="button"
                className={isListening ? 'btn-primary' : 'btn-secondary'}
                onClick={handleToggleMic}
                disabled={isStreaming}
                title={
                  isSpeechRecognitionSupported()
                    ? isListening
                      ? 'Stop voice input'
                      : 'Speak your message'
                    : 'Speech recognition is unsupported in this browser'
                }
              >
                {isListening ? <MicOff size={14} /> : <Mic size={14} />}
                <span>{isListening ? 'Listening...' : 'Voice'}</span>
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  const next = !voiceMuted;
                  setVoiceMuted(next);
                  if (next) {
                    stopSpeech();
                    setSpeakingMsgId(null);
                  }
                }}
                title={voiceMuted ? 'Unmute AI voice playback' : 'Mute AI voice playback'}
              >
                {voiceMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
                <span>{voiceMuted ? 'Muted' : 'Audio On'}</span>
              </button>
              <button
                type="button"
                className={imageMode ? 'btn-primary' : 'btn-secondary'}
                onClick={() => setImageMode((v) => !v)}
                title="Toggle Cloudflare Workers AI Image Generation (@cf/black-forest-labs/flux-1-schnell)"
              >
                <ImageIcon size={14} />
                <span>{imageMode ? 'Image Mode: ON' : 'Generate Image'}</span>
              </button>
              {imageMode && (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => imageRefInputRef.current?.click()}
                  title="Upload optional reference image for editing (PNG, JPEG, WebP <= 4 MB)"
                >
                  <Paperclip size={14} />
                  <span>{imageRefFile ? 'Change Ref' : 'Ref Image'}</span>
                </button>
              )}
              <span className="model-indicator" title="Active AI assistant">
                <Cpu size={12} />
                <span>{selectedModel?.startsWith('gemini') ? 'Gnanesh AI' : selectedModel}</span>
              </span>
              {isGuest && !allowLocalUnauthed && guestQuota && (
                <span className="model-indicator" title="Remaining free guest messages">
                  {guestQuota.remainingToday} / {guestQuota.dailyLimit} free messages remaining
                </span>
              )}
            </div>

            {isStreaming ? (
              <button type="button" className="btn-secondary" onClick={handleStop}>
                <Square size={13} />
                <span>Stop</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn-primary"
                onClick={() => handleSend()}
                disabled={guestLimitReached || (!input.trim() && attachments.length === 0)}
              >
                <Send size={14} />
                <span>Send</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
