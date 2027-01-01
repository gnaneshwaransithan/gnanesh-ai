import crypto from 'node:crypto';
import path from 'node:path';
import db, { getAllSettings } from '../database/db.js';
import { buildSystemPrompt, detectLatestMessageLanguage } from '../utils/systemPrompt.js';
import {
  completeAIChat,
  getActiveProvider,
  isQuotaError,
  resolveModelForProvider,
  resolveOllamaFallbackModel,
  streamAIChat,
} from '../services/aiService.js';
import { completeOllamaChat, streamOllamaChat } from '../services/ollamaService.js';
import { GENERATED_IMAGES_DIR } from '../services/imageService.js';
import {
  markUploadImageActive,
  unmarkUploadImageActive,
} from '../services/imageCleanupService.js';
import { generateCloudflareImage } from '../services/cloudflareImageService.js';
import { directImagePrompt } from '../services/imagePromptDirectorService.js';
import { readCategoryFile } from '../services/objectStorageService.js';
import { routeTask } from '../utils/taskRouter.js';
import { MAX_CHAT_MESSAGE_CHARS } from '../config/constants.js';
import { consumeGuestQuota, refundGuestQuota } from '../middleware/auth.js';
import { buildLocalWebsiteFallbackReport, fetchAndAnalyzeUrl } from '../services/webFetchService.js';

function buildTitleFromMessage(text) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'New Coding Chat';
  return cleaned.length > 52 ? `${cleaned.slice(0, 52)}...` : cleaned;
}

async function deleteFailedGuestUserMessage(messageId) {
  if (!messageId) return;
  try {
    await db.execute('DELETE FROM messages WHERE id = ?', [messageId]);
  } catch (delErr) {
    console.error('[Chat] Failed to clean up orphan user message after 503:', delErr.message);
  }
}

export function safeParseAttachments(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.warn('[Chat] Malformed attachments_json ignored:', err.message);
    return [];
  }
}

export async function listConversations(req, res, next) {
  try {
    if (req.isGuest) {
      const rows = await db.query(
        `SELECT id, title, mode, language_hint, model, created_at, updated_at
         FROM conversations
         WHERE guest_id = ? AND user_id IS NULL
         ORDER BY updated_at DESC
         LIMIT 1`,
        [req.guest.id]
      );
      return res.json({ conversations: rows });
    }
    const rows = await db.query(
      `SELECT id, title, mode, language_hint, model, created_at, updated_at
       FROM conversations
       WHERE user_id = ?
       ORDER BY updated_at DESC
       LIMIT 50`,
      [req.user.id]
    );
    return res.json({ conversations: rows });
  } catch (err) {
    return next(err);
  }
}

export async function getConversation(req, res, next) {
  try {
    const { id } = req.params;
    const conversation = req.isGuest
      ? await db.queryOne(
          'SELECT * FROM conversations WHERE id = ? AND guest_id = ? AND user_id IS NULL',
          [id, req.guest.id]
        )
      : await db.queryOne('SELECT * FROM conversations WHERE id = ? AND user_id = ?', [
          id,
          req.user.id,
        ]);
    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found.' });
    }

    const rawMessages = await db.query(
      `SELECT id, conversation_id, role, content, attachments_json, created_at
       FROM messages
       WHERE conversation_id = ?
       ORDER BY created_at ASC, id ASC`,
      [id]
    );

    const messages = rawMessages.map((m) => ({
      ...m,
      attachments: safeParseAttachments(m.attachments_json),
    }));

    return res.json({ conversation, messages });
  } catch (err) {
    return next(err);
  }
}

export async function renameConversation(req, res, next) {
  try {
    if (req.isGuest) {
      return res.status(401).json({ error: 'Authentication required to modify saved conversations.' });
    }
    const { id } = req.params;
    const title = String(req.body?.title || '').trim();
    if (!title) {
      return res.status(400).json({ error: 'Title is required.' });
    }
    const now = new Date().toISOString();
    const result = await db.execute(
      'UPDATE conversations SET title = ?, updated_at = ? WHERE id = ? AND user_id = ?',
      [title.slice(0, 120), now, id, req.user.id]
    );

    if (result.changes === 0) {
      return res.status(404).json({ error: 'Conversation not found.' });
    }
    return res.json({ id, title: title.slice(0, 120) });
  } catch (err) {
    return next(err);
  }
}

export async function deleteConversation(req, res, next) {
  try {
    if (req.isGuest) {
      return res.status(401).json({ error: 'Authentication required to delete saved conversations.' });
    }
    const { id } = req.params;
    const result = await db.execute('DELETE FROM conversations WHERE id = ? AND user_id = ?', [
      id,
      req.user.id,
    ]);
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Conversation not found.' });
    }
    return res.json({ deleted: true, id });
  } catch (err) {
    return next(err);
  }
}

function isRefundableGuestAiError(err) {
  if (!err) return true;
  const status = err.status ?? err.upstreamStatus;
  if (status === 429 || status === 503) return true;
  if (typeof status === 'number' && status >= 500) return true;
  if (typeof status === 'number' && status >= 400 && status < 500) return false;
  return true;
}

export async function sendChatMessage(req, res, next) {
  try {
    const {
      conversationId,
      message,
      attachments = [],
      history = [],
      model: requestedModel,
      stream: requestedStream,
      regenerate = false,
    } = req.body || {};

    const userText = String(message || '').trim();
    if (!userText && (!Array.isArray(attachments) || attachments.length === 0)) {
      return res.status(400).json({ error: 'Message or code attachment is required.' });
    }
    if (userText.length > MAX_CHAT_MESSAGE_CHARS) {
      return res.status(400).json({
        error: `Message exceeds the ${MAX_CHAT_MESSAGE_CHARS.toLocaleString()} character limit.`,
      });
    }

    if (req.isGuest && Array.isArray(attachments) && attachments.length > 0) {
      return res.status(401).json({
        error: 'Sign in or create a free account to attach files or images.',
        code: 'AUTH_REQUIRED',
      });
    }

    const now = new Date().toISOString();
    let convId = conversationId || null;
    let isNewConversation = false;

    const [settings, existingGuestConv] = await Promise.all([
      getAllSettings(req.user?.id || null),
      req.isGuest
        ? db.queryOne(
            'SELECT id FROM conversations WHERE guest_id = ? AND user_id IS NULL ORDER BY created_at ASC, id ASC LIMIT 1',
            [req.guest.id]
          )
        : Promise.resolve(null),
    ]);

    const stream = requestedStream !== undefined ? requestedStream : settings.streamResponses;
    const model = resolveModelForProvider(requestedModel, settings.defaultModel);

    if (req.isGuest) {
      if (convId && (!existingGuestConv || convId !== existingGuestConv.id)) {
        return res.status(403).json({
          error: 'Guest users are limited to one chat conversation. Sign in to start additional chats.',
          code: 'GUEST_ONE_CONVERSATION',
        });
      }
      if (!convId && existingGuestConv) {
        convId = existingGuestConv.id;
      }
    }

    const safeAttachments = Array.isArray(attachments)
      ? attachments.slice(0, 15).map((a) => {
          if (a.type === 'uploaded-image' || a.type === 'generated-image') {
            return {
              id: a.id || crypto.randomUUID(),
              name: String(a.name || 'image.png'),
              type: a.type,
              filename: String(a.filename || ''),
              url: String(a.url || ''),
            };
          }
          return {
            name: String(a.name || 'snippet.txt'),
            language: String(a.language || 'plaintext'),
            content: String(a.content || '').slice(0, 100000),
          };
        })
      : [];

    let historyRows = [];

    if (req.isGuest && convId) {
      const historyRowsDesc = await db.query(
        `SELECT id, role, content, attachments_json
         FROM messages
         WHERE conversation_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 10`,
        [convId]
      );
      historyRows = [...historyRowsDesc].reverse();
    } else if (!req.isGuest && convId) {
      const existing = await db.queryOne(
        'SELECT id FROM conversations WHERE id = ? AND user_id = ?',
        [convId, req.user.id]
      );
      if (!existing) {
        return res.status(404).json({ error: 'Conversation not found.' });
      }
      const historyRowsDesc = await db.query(
        `SELECT id, role, content, attachments_json
         FROM messages
         WHERE conversation_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 10`,
        [convId]
      );
      historyRows = [...historyRowsDesc].reverse();
    }

    const taskRoute = routeTask({
      message: userText,
      attachments: safeAttachments,
      historyRows: [
        ...historyRows,
        { id: 'pending', role: 'user', content: userText, attachments_json: null },
      ],
    });
    const imageIntent = taskRoute.imageIntent;

    if (req.isGuest && imageIntent.isImageRequest) {
      return res.status(401).json({
        error: 'Sign in or create a free account to generate or edit images.',
        code: 'AUTH_REQUIRED',
      });
    }

    let guestQuota = null;
    if (req.isGuest) {
      guestQuota = await consumeGuestQuota(req.guest.id);
      if (!guestQuota.allowed) {
        return res.status(429).json({
          error: "You've used all 15 free messages. Sign in to continue chatting.",
          code: 'GUEST_LIMIT_REACHED',
          guest: guestQuota,
        });
      }
    }

    let pendingRegenerateDeleteIds = [];
    let regenerateCommitted = false;
    if (regenerate && convId && historyRows.length > 0) {
      const last = historyRows[historyRows.length - 1];
      if (last?.role === 'assistant' && last?.id) {
        pendingRegenerateDeleteIds.push(last.id);
        const prev = historyRows[historyRows.length - 2];
        if (prev?.role === 'user' && prev?.id) {
          pendingRegenerateDeleteIds.push(prev.id);
        }
      } else if (last?.role === 'user' && last?.id) {
        pendingRegenerateDeleteIds.push(last.id);
      }
      if (pendingRegenerateDeleteIds.length > 0) {
        const deleteSet = new Set(pendingRegenerateDeleteIds);
        historyRows = historyRows.filter((r) => !deleteSet.has(r.id));
      }
    }

    const userMessageId = crypto.randomUUID();
    const insertUserMsgPromise = (targetConvId, runner = db) =>
      runner.execute(
        `INSERT INTO messages (id, conversation_id, role, content, attachments_json, created_at)
         VALUES (?, ?, 'user', ?, ?, ?)`,
        [
          userMessageId,
          targetConvId,
          userText,
          safeAttachments.length > 0 ? JSON.stringify(safeAttachments) : null,
          now,
        ]
      );

    const commitPendingRegenerate = async () => {
      if (regenerateCommitted || pendingRegenerateDeleteIds.length === 0 || !convId) return;
      const runSwap = async (runner) => {
        const placeholders = pendingRegenerateDeleteIds.map(() => '?').join(', ');
        await runner.execute(
          `DELETE FROM messages WHERE conversation_id = ? AND id IN (${placeholders})`,
          [convId, ...pendingRegenerateDeleteIds]
        );
        await runner.execute(
          req.isGuest
            ? 'UPDATE conversations SET updated_at = ?, model = ? WHERE id = ? AND guest_id = ? AND user_id IS NULL'
            : 'UPDATE conversations SET updated_at = ?, model = ? WHERE id = ? AND user_id = ?',
          req.isGuest ? [now, model, convId, req.guest.id] : [now, model, convId, req.user.id]
        );
        await insertUserMsgPromise(convId, runner);
      };
      if (typeof db.transaction === 'function') {
        await db.transaction(runSwap);
      } else {
        await runSwap(db);
      }
      regenerateCommitted = true;
    };

    if (!convId) {
      convId = crypto.randomUUID();
      isNewConversation = true;
      const title = buildTitleFromMessage(userText || attachments[0]?.name || 'Code Review');
      if (req.isGuest) {
        try {
          await db.execute(
            `INSERT INTO conversations (id, user_id, guest_id, title, mode, language_hint, model, created_at, updated_at)
             VALUES (?, NULL, ?, ?, 'chat', 'auto', ?, ?, ?)`,
            [convId, req.guest.id, title, model, now, now]
          );
        } catch (insertErr) {
          const existing = await db.queryOne(
            'SELECT id FROM conversations WHERE guest_id = ? AND user_id IS NULL ORDER BY created_at ASC, id ASC LIMIT 1',
            [req.guest.id]
          );
          if (!existing) throw insertErr;
          convId = existing.id;
          isNewConversation = false;
        }
      } else {
        await db.execute(
          `INSERT INTO conversations (id, user_id, guest_id, title, mode, language_hint, model, created_at, updated_at)
           VALUES (?, ?, NULL, ?, 'chat', 'auto', ?, ?, ?)`,
          [convId, req.user.id, title, model, now, now]
        );
      }
      await insertUserMsgPromise(convId);
    } else if (pendingRegenerateDeleteIds.length === 0) {
      await Promise.all([
        db.execute(
          req.isGuest
            ? 'UPDATE conversations SET updated_at = ?, model = ? WHERE id = ? AND guest_id = ? AND user_id IS NULL'
            : 'UPDATE conversations SET updated_at = ?, model = ? WHERE id = ? AND user_id = ?',
          req.isGuest ? [now, model, convId, req.guest.id] : [now, model, convId, req.user.id]
        ),
        insertUserMsgPromise(convId),
      ]);
    }
    historyRows = [
      ...historyRows,
      {
        id: userMessageId,
        role: 'user',
        content: userText,
        attachments_json: safeAttachments.length > 0 ? JSON.stringify(safeAttachments) : null,
      },
    ];

    const buildImageCaption = (imgResult, lang) => {
      if (lang === 'tanglish') {
        return `Image ready nanba! (${imgResult.model})`;
      }
      if (lang === 'tamil') {
        return `உங்கள் படம் உருவாக்கப்பட்டது (${imgResult.model}).`;
      }
      return `Generated image using \`${imgResult.model}\`.`;
    };

    const readReferenceImage = async () => {
      const uploadedImg = safeAttachments.find((a) => a.type === 'uploaded-image' && a.filename);
      if (!uploadedImg) return null;
      const safeFile = path.basename(uploadedImg.filename);
      // Enforce ownership check to prevent cross-user uploaded image IDOR
      const owned = await db.queryOne(
        'SELECT filename FROM generated_images WHERE filename = ? AND user_id = ?',
        [safeFile, req.user.id]
      );
      if (!owned) return null;
      markUploadImageActive(safeFile);
      try {
        const stored = await readCategoryFile({
          category: 'generated-images',
          filename: safeFile,
          localDir: GENERATED_IMAGES_DIR,
          ownerUserId: req.user.id,
        });
        if (!stored?.buffer) return null;
        return {
          buffer: stored.buffer,
          mimetype: uploadedImg.mimeType || (safeFile.endsWith('.png') ? 'image/png' : 'image/jpeg'),
          size: stored.buffer.length,
        };
      } finally {
        unmarkUploadImageActive(safeFile);
      }
    };

    const generateChatImageWithCloudflare = async ({ prompt, lang, signal, onStage }) => {
      onStage?.('directing', 'Enhancing prompt with Gemini Art Director...');
      const directed = await directImagePrompt({
        prompt,
        historyRows,
        signal,
      });
      onStage?.(
        'generating',
        directed.enhanced
          ? 'Generating image with enhanced prompt...'
          : 'Generating image with FLUX.1 Schnell...'
      );
      const imgResult = await generateCloudflareImage({
        prompt: directed.enhancedPrompt,
        referenceImage: await readReferenceImage(),
        signal,
      });
      const ext = imgResult.mimeType === 'image/png' ? 'png' : 'jpg';
      const imageAttachment = {
        id: crypto.randomUUID(),
        type: 'generated-image',
        name: `gnanesh-ai-image-${Date.now()}.${ext}`,
        dataUrl: imgResult.dataUrl,
        url: imgResult.dataUrl,
        mimeType: imgResult.mimeType,
        model: imgResult.model,
        prompt: directed.originalPrompt,
        enhancedPrompt: directed.enhancedPrompt,
        promptEnhanced: directed.enhanced,
      };
      return {
        imageAttachment,
        caption: buildImageCaption(imgResult, lang),
      };
    };

    const compactElementorBlob = (rawText) => {
      if (
        taskRoute.taskType === 'elementor_analysis' &&
        taskRoute.elementor &&
        !taskRoute.elementor.parseError &&
        rawText.length > 2000 &&
        (rawText.includes('"elType"') || rawText.includes('"widgetType"'))
      ) {
        const idx = rawText.indexOf('{');
        const prefix = idx > 0 ? rawText.slice(0, idx).trim() : '';
        return `${prefix}\n[Elementor JSON parsed — see deterministic widget/class analysis in system context]`.trim();
      }
      return rawText;
    };

    const buildUrlContextText = (results) =>
      results
        .map((r) => {
          if (r.error) {
            return `\n\n--- WEBSITE FETCH ERROR (${r.url}) ---\n${r.error}`;
          }
          const warnLine = r.warning ? `\nNote: ${r.warning}` : '';
          return `\n\n--- BEGIN UNTRUSTED WEBPAGE CONTENT (${r.url}) ---${warnLine}\n${r.extractedText}\n--- END UNTRUSTED WEBPAGE CONTENT ---`;
        })
        .join('');

    const fetchAllUrls = async (urls, signal) => {
      const results = [];
      for (const u of urls) {
        try {
          const data = await fetchAndAnalyzeUrl(u, signal);
          results.push({ ...data, error: null });
        } catch (err) {
          results.push({ url: u, title: u, error: err.message });
        }
      }
      return results;
    };

    const ollamaMessages = [
      {
        role: 'system',
        content: buildSystemPrompt({
          mode: 'chat',
          responseLanguage: 'auto',
          latestUserMessage: userText,
          taskType: taskRoute.taskType,
          elementorSummary: taskRoute.elementor?.summaryText || '',
        }),
      },
      ...historyRows.map((row, idx) => {
        let content = compactElementorBlob(row.content);
        if (row.attachments_json) {
          const files = safeParseAttachments(row.attachments_json);
          const isLatestMessage = idx === historyRows.length - 1;
          const filesText = files
            .map((f) => {
              if (f.type === 'generated-image') {
                return `\n[Generated image: ${f.prompt || f.url}]`;
              }
              if (f.type === 'uploaded-image') {
                return `\n[Uploaded image: ${f.name}]`;
              }
              if (f.type === 'url-analysis') {
                return `\n[Analyzed webpage: ${f.title || f.url} (${f.url})]`;
              }
              if (
                taskRoute.taskType === 'elementor_analysis' &&
                f.content?.length > 2000 &&
                (f.content.includes('"elType"') || f.content.includes('"widgetType"'))
              ) {
                return `\n[Attached Elementor JSON file: ${f.name} — see deterministic analysis]`;
              }
              return isLatestMessage
                ? `\n\n--- Attached File: ${f.name} (${f.language}) ---\n\`\`\`${f.language}\n${f.content}\n\`\`\``
                : `\n[Previously attached file: ${f.name}]`;
            })
            .join('');
          content = `${content}${filesText}`;
        }
        return { role: row.role, content };
      }),
    ];

    if (imageIntent.isImageRequest && !stream) {
      const detectedLang = detectLatestMessageLanguage(userText);

      const { imageAttachment, caption } = await generateChatImageWithCloudflare({
        prompt: userText,
        lang: detectedLang,
      });

      let assistantText = caption;
      if (imageIntent.isBoth) {
        const codeReply = await completeAIChat({
          ollamaUrl: settings.ollamaUrl,
          model,
          messages: ollamaMessages,
          temperature: settings.temperature,
        });
        assistantText = `${assistantText}\n\n${codeReply}`;
      }

      const assistantMessageId = crypto.randomUUID();
      if (convId) {
        await commitPendingRegenerate();
        await db.execute(
          `INSERT INTO messages (id, conversation_id, role, content, attachments_json, created_at)
           VALUES (?, ?, 'assistant', ?, ?, ?)`,
          [
            assistantMessageId,
            convId,
            assistantText,
            JSON.stringify([imageAttachment]),
            new Date().toISOString(),
          ]
        );
      }

      return res.json({
        conversationId: convId,
        isNewConversation,
        guest: guestQuota,
        message: {
          id: assistantMessageId,
          role: 'assistant',
          content: assistantText,
          attachments: [imageAttachment],
        },
      });
    }

    const QUOTA_UNAVAILABLE_MSG =
      "Gemini's free-tier usage limit has been reached. Local AI is currently unavailable. Please try again after the quota reset.";

    if (!stream) {
      let urlResults = [];
      let urlAttachments = [];
      if (taskRoute.taskType === 'url_analysis' && taskRoute.urls?.length) {
        urlResults = await fetchAllUrls(taskRoute.urls);
        const allFailed = urlResults.every((r) => r.error);
        if (allFailed) {
          if (req.isGuest && guestQuota) {
            guestQuota = await refundGuestQuota(req.guest.id);
            await deleteFailedGuestUserMessage(userMessageId);
          }
          return res.status(422).json({
            error: urlResults.map((r) => r.error).join(' | '),
            ...(guestQuota ? { guest: guestQuota } : {}),
          });
        }
        const lastMsg = ollamaMessages[ollamaMessages.length - 1];
        lastMsg.content += buildUrlContextText(urlResults);
        urlAttachments = urlResults.map((r) => ({
          id: crypto.randomUUID(),
          type: 'url-analysis',
          url: r.url,
          title: r.title,
          error: r.error,
        }));
      }

      let assistantText;
      try {
        assistantText = await completeAIChat({
          ollamaUrl: settings.ollamaUrl,
          model,
          messages: ollamaMessages,
          temperature: settings.temperature,
        });
      } catch (aiErr) {
        if (isQuotaError(aiErr)) {
          if (taskRoute.taskType === 'url_analysis' && urlResults.length > 0) {
            assistantText = buildLocalWebsiteFallbackReport(urlResults);
          } else if (getActiveProvider() === 'gemini') {
            const fallbackModel = await resolveOllamaFallbackModel(
              settings.ollamaUrl,
              settings.defaultModel
            );
            if (fallbackModel) {
              try {
                assistantText = await completeOllamaChat({
                  ollamaUrl: settings.ollamaUrl,
                  model: fallbackModel,
                  messages: ollamaMessages,
                  temperature: settings.temperature,
                });
              } catch (fallbackErr) {
                if (req.isGuest && guestQuota && isRefundableGuestAiError(fallbackErr)) {
                  guestQuota = await refundGuestQuota(req.guest.id);
                  await deleteFailedGuestUserMessage(userMessageId);
                  const code = fallbackErr?.status === 503 ? 503 : fallbackErr?.status || 502;
                  return res.status(code).json({ error: fallbackErr.message, guest: guestQuota });
                }
                throw fallbackErr;
              }
            } else {
              if (req.isGuest && guestQuota) {
                guestQuota = await refundGuestQuota(req.guest.id);
                await deleteFailedGuestUserMessage(userMessageId);
                return res.status(429).json({ error: QUOTA_UNAVAILABLE_MSG, guest: guestQuota });
              }
              const quotaErr = new Error(QUOTA_UNAVAILABLE_MSG);
              quotaErr.status = 429;
              throw quotaErr;
            }
          } else {
            if (req.isGuest && guestQuota) {
              guestQuota = await refundGuestQuota(req.guest.id);
              await deleteFailedGuestUserMessage(userMessageId);
              return res.status(429).json({ error: aiErr.message, guest: guestQuota });
            }
            throw aiErr;
          }
        } else {
          if (req.isGuest && guestQuota && isRefundableGuestAiError(aiErr)) {
            guestQuota = await refundGuestQuota(req.guest.id);
            await deleteFailedGuestUserMessage(userMessageId);
            const code = aiErr?.status === 503 || aiErr?.upstreamStatus === 503 ? 503 : aiErr?.status || 502;
            return res.status(code).json({ error: aiErr.message, guest: guestQuota });
          }
          throw aiErr;
        }
      }

      const assistantMessageId = crypto.randomUUID();
      if (convId) {
        await commitPendingRegenerate();
        await db.execute(
          `INSERT INTO messages (id, conversation_id, role, content, attachments_json, created_at)
           VALUES (?, ?, 'assistant', ?, ?, ?)`,
          [
            assistantMessageId,
            convId,
            assistantText,
            urlAttachments.length ? JSON.stringify(urlAttachments) : null,
            new Date().toISOString(),
          ]
        );
      }

      return res.json({
        conversationId: convId,
        isNewConversation,
        guest: guestQuota,
        message: {
          id: assistantMessageId,
          role: 'assistant',
          content: assistantText,
          ...(urlAttachments.length ? { attachments: urlAttachments } : {}),
        },
      });
    }

    // SSE Streaming
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    req.socket?.setNoDelay?.(true);
    res.flushHeaders?.();

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const sendEvent = (event, payload) => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
      }
    };

    sendEvent('meta', {
      conversationId: convId,
      isNewConversation,
      model,
      guest: guestQuota,
      isGuest: Boolean(req.isGuest),
    });

    let streamedTokensCount = 0;

    try {
      if (imageIntent.isImageRequest) {
        const detectedLang = detectLatestMessageLanguage(userText);
        sendEvent('image_status', {
          status: 'preparing',
          message: 'Understanding your image request...',
        });

        const { imageAttachment, caption } = await generateChatImageWithCloudflare({
          prompt: userText,
          lang: detectedLang,
          signal: abortController.signal,
          onStage: (status, message) => sendEvent('image_status', { status, message }),
        });

        sendEvent('image', { image: imageAttachment });

        let assistantText = caption;
        sendEvent('token', { token: assistantText });

        if (imageIntent.isBoth) {
          sendEvent('token', { token: '\n\n' });
          const codeReply = await streamAIChat({
            ollamaUrl: settings.ollamaUrl,
            model,
            messages: ollamaMessages,
            temperature: settings.temperature,
            signal: abortController.signal,
            onToken: (token) => sendEvent('token', { token }),
          });
          assistantText = `${assistantText}\n\n${codeReply}`;
        }

        const assistantMessageId = crypto.randomUUID();
        if (convId) {
          await db.execute(
            `INSERT INTO messages (id, conversation_id, role, content, attachments_json, created_at)
             VALUES (?, ?, 'assistant', ?, ?, ?)`,
            [
              assistantMessageId,
              convId,
              assistantText,
              JSON.stringify([imageAttachment]),
              new Date().toISOString(),
            ]
          );
        }

        sendEvent('done', {
          conversationId: convId,
          messageId: assistantMessageId,
          guest: guestQuota,
        });
        res.end();
        return;
      }

      let urlResults = [];
      let urlAttachments = [];
      if (taskRoute.taskType === 'url_analysis' && taskRoute.urls?.length) {
        sendEvent('status', { message: 'Reading website...' });
        urlResults = await fetchAllUrls(taskRoute.urls, abortController.signal);
        const allFailed = urlResults.every((r) => r.error);
        if (allFailed) {
          if (req.isGuest && guestQuota) {
            guestQuota = await refundGuestQuota(req.guest.id);
            await deleteFailedGuestUserMessage(userMessageId);
          }
          sendEvent('error', {
            error: urlResults.map((r) => r.error).join(' | '),
            ...(guestQuota ? { guest: guestQuota } : {}),
          });
          res.end();
          return;
        }
        sendEvent('status', { message: 'Analysing content...' });
        const lastMsg = ollamaMessages[ollamaMessages.length - 1];
        lastMsg.content += buildUrlContextText(urlResults);
        urlAttachments = urlResults.map((r) => ({
          id: crypto.randomUUID(),
          type: 'url-analysis',
          url: r.url,
          title: r.title,
          error: r.error,
        }));
      }

      let assistantText;
      try {
        assistantText = await streamAIChat({
          ollamaUrl: settings.ollamaUrl,
          model,
          messages: ollamaMessages,
          temperature: settings.temperature,
          signal: abortController.signal,
          onToken: (token) => {
            streamedTokensCount += 1;
            sendEvent('token', { token });
          },
        });
      } catch (aiErr) {
        if (
          !abortController.signal.aborted &&
          streamedTokensCount === 0 &&
          isQuotaError(aiErr)
        ) {
          if (taskRoute.taskType === 'url_analysis' && urlResults.length > 0) {
            assistantText = buildLocalWebsiteFallbackReport(urlResults);
            sendEvent('token', { token: assistantText });
          } else if (getActiveProvider() === 'gemini') {
            const fallbackModel = await resolveOllamaFallbackModel(
              settings.ollamaUrl,
              settings.defaultModel
            );
            if (fallbackModel) {
              assistantText = await streamOllamaChat({
                ollamaUrl: settings.ollamaUrl,
                model: fallbackModel,
                messages: ollamaMessages,
                temperature: settings.temperature,
                signal: abortController.signal,
                onToken: (token) => {
                  streamedTokensCount += 1;
                  sendEvent('token', { token });
                },
              });
            } else {
              if (req.isGuest && guestQuota) {
                guestQuota = await refundGuestQuota(req.guest.id);
                await deleteFailedGuestUserMessage(userMessageId);
              }
              sendEvent('error', {
                error: QUOTA_UNAVAILABLE_MSG,
                ...(guestQuota ? { guest: guestQuota } : {}),
              });
              res.end();
              return;
            }
          } else {
            throw aiErr;
          }
        } else {
          throw aiErr;
        }
      }

      const assistantMessageId = crypto.randomUUID();
      if (convId) {
        await commitPendingRegenerate();
        await db.execute(
          `INSERT INTO messages (id, conversation_id, role, content, attachments_json, created_at)
           VALUES (?, ?, 'assistant', ?, ?, ?)`,
          [
            assistantMessageId,
            convId,
            assistantText,
            urlAttachments.length ? JSON.stringify(urlAttachments) : null,
            new Date().toISOString(),
          ]
        );
      }

      sendEvent('done', {
        conversationId: convId,
        messageId: assistantMessageId,
      });
      res.end();
    } catch (streamErr) {
      if (abortController.signal.aborted) {
        res.end();
        return;
      }
      if (req.isGuest && guestQuota && streamedTokensCount === 0 && isRefundableGuestAiError(streamErr)) {
        guestQuota = await refundGuestQuota(req.guest.id);
        await deleteFailedGuestUserMessage(userMessageId);
      }
      sendEvent('error', {
        error: streamErr.message || 'AI streaming failed.',
        ...(guestQuota ? { guest: guestQuota } : {}),
      });
      res.end();
    }
  } catch (err) {
    next(err);
  }
}
