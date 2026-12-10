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
  Paperclip,
  RotateCw,
  Send,
  Square,
  X,
} from 'lucide-react';
import MarkdownRenderer from '../components/MarkdownRenderer.jsx';
import { AbstractAiOrb } from '../components/BrandLogo.jsx';
import { api, resolveApiUrl, streamPost } from '../services/api.js';
import { ACCEPTED_FILE_EXTENSIONS, downloadTextFile } from '../utils/languageUtils.js';

export default function ChatPage({
  isGuest = false,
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
  const [imageStatus, setImageStatus] = useState('');
  const [copiedMsgId, setCopiedMsgId] = useState(null);
  const [error, setError] = useState('');

  const fileInputRef = useRef(null);
  const messagesEndRef = useRef(null);
  const abortRef = useRef(null);
  const tokenBufferRef = useRef('');
  const rafIdRef = useRef(null);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isStreaming]);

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
        handleSend(messages[i].content);
        return;
      }
    }
  };

  const handleSend = async (overrideText) => {
    const text = (overrideText ?? input).trim();
    if ((!text && attachments.length === 0) || isStreaming) return;

    setError('');
    const currentAttachments = [...attachments];
    if (!overrideText) setInput('');
    setAttachments([]);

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

    setMessages((prev) => [...prev, userMsg, assistantMsg]);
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
      await streamPost(
        '/chat',
        {
          conversationId,
          message: text,
          attachments: currentAttachments,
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
            setError(err.message);
            setMessages((prev) =>
              prev.filter((m) => !(m.id === assistantMsgId && !m.content))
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
        prev.filter((m) => !(m.id === assistantMsgId && !m.content))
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
                        .map((img, idx) => (
                          <div key={img.id || idx} className="generated-image-card">
                            <img
                              src={resolveApiUrl(img.url)}
                              alt={img.prompt || 'Generated AI image'}
                              className="generated-image-preview"
                            />
                            <div className="generated-image-footer">
                              <span>
                                {img.provider === 'local-sd' ? 'Local SD' : 'Pollinations AI'} •{' '}
                                {img.width}×{img.height}
                              </span>
                              <a
                                href={resolveApiUrl(img.url)}
                                download={img.name || 'gnanesh-ai-image.jpg'}
                                className="btn-ghost"
                                style={{ textDecoration: 'none' }}
                              >
                                <Download size={13} />
                                <span>Download</span>
                              </a>
                            </div>
                          </div>
                        ))}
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
        {error && (
          <div className="chat-container" style={{ marginBottom: 10 }}>
            <div className="alert alert-error">
              <AlertCircle size={15} />
              <span>{error}</span>
            </div>
          </div>
        )}

        <div className="chat-composer">
          {attachments.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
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
            placeholder="Ask anything about coding, projects, or ideas..."
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
          />

          <div className="composer-toolbar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={`${ACCEPTED_FILE_EXTENSIONS},image/png,image/jpeg,image/webp`}
                onChange={handleFileAttach}
                style={{ display: 'none' }}
              />
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  if (isGuest) {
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
              <span className="model-indicator" title="Active AI assistant">
                <Cpu size={12} />
                <span>{selectedModel?.startsWith('gemini') ? 'Gnanesh AI' : selectedModel}</span>
              </span>
              {isGuest && guestQuota && (
                <span className="model-indicator" title="Remaining free guest messages today">
                  {guestQuota.remainingToday} free left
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
                disabled={!input.trim() && attachments.length === 0}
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
