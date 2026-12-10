import crypto from 'node:crypto';
import fs from 'node:fs';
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
import { buildImagePromptFromContext } from '../utils/imageIntent.js';
import { GENERATED_IMAGES_DIR, generateImage } from '../services/imageService.js';
import { routeTask } from '../utils/taskRouter.js';
import { MAX_CHAT_MESSAGE_CHARS } from '../config/constants.js';
import { consumeGuestQuota } from '../middleware/auth.js';
import { buildLocalWebsiteFallbackReport, fetchAndAnalyzeUrl } from '../services/webFetchService.js';

function buildTitleFromMessage(text) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'New Coding Chat';
  return cleaned.length > 52 ? `${cleaned.slice(0, 52)}...` : cleaned;
}

export async function listConversations(req, res, next) {
  try {
    const rows = req.isGuest
      ? await db.query(
          `SELECT id, title, mode, language_hint, model, created_at, updated_at
           FROM conversations
           WHERE guest_id = ? AND user_id IS NULL
           ORDER BY updated_at DESC
           LIMIT 50`,
          [req.guest.id]
        )
      : await db.query(
          `SELECT id, title, mode, language_hint, model, created_at, updated_at
           FROM conversations
           WHERE user_id = ?
           ORDER BY updated_at DESC
           LIMIT 50`,
          [req.user.id]
        );
    res.json({ conversations: rows });
  } catch (err) {
    next(err);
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
       ORDER BY created_at ASC`,
      [id]
    );

    const messages = rawMessages.map((m) => ({
      ...m,
      attachments: m.attachments_json ? JSON.parse(m.attachments_json) : [],
    }));

    return res.json({ conversation, messages });
  } catch (err) {
    return next(err);
  }
}

export async function renameConversation(req, res, next) {
  try {
    const { id } = req.params;
    const title = String(req.body?.title || '').trim();
    if (!title) {
      return res.status(400).json({ error: 'Title is required.' });
    }
    const now = new Date().toISOString();
    const result = req.isGuest
      ? await db.execute(
          'UPDATE conversations SET title = ?, updated_at = ? WHERE id = ? AND guest_id = ? AND user_id IS NULL',
          [title.slice(0, 120), now, id, req.guest.id]
        )
      : await db.execute(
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
    const { id } = req.params;
    const result = req.isGuest
      ? await db.execute(
          'DELETE FROM conversations WHERE id = ? AND guest_id = ? AND user_id IS NULL',
          [id, req.guest.id]
        )
      : await db.execute('DELETE FROM conversations WHERE id = ? AND user_id = ?', [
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

export async function sendChatMessage(req, res, next) {
  try {
    const settings = await getAllSettings(req.user?.id || null);
    const {
      conversationId,
      message,
      attachments = [],
      model: requestedModel,
      stream = settings.streamResponses,
    } = req.body || {};
    const model = resolveModelForProvider(requestedModel, settings.defaultModel);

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

    let guestQuota = null;
    if (req.isGuest) {
      guestQuota = await consumeGuestQuota(req.guest.id);
      if (!guestQuota.allowed) {
        return res.status(429).json({
          error: `Daily free guest limit reached (${guestQuota.dailyLimit}/${guestQuota.dailyLimit}). Sign in or create a free account to continue.`,
          code: 'GUEST_LIMIT_REACHED',
          guest: guestQuota,
        });
      }
    }

    const now = new Date().toISOString();
    let convId = conversationId;
    let isNewConversation = false;

    if (convId) {
      const existing = req.isGuest
        ? await db.queryOne(
            'SELECT id FROM conversations WHERE id = ? AND guest_id = ? AND user_id IS NULL',
            [convId, req.guest.id]
          )
        : await db.queryOne('SELECT id FROM conversations WHERE id = ? AND user_id = ?', [
            convId,
            req.user.id,
          ]);
      if (!existing) {
        return res.status(404).json({ error: 'Conversation not found.' });
      }
    } else {
      convId = crypto.randomUUID();
      isNewConversation = true;
      const title = buildTitleFromMessage(userText || attachments[0]?.name || 'Code Review');
      await db.execute(
        `INSERT INTO conversations (id, user_id, guest_id, title, mode, language_hint, model, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'chat', 'auto', ?, ?, ?)`,
        [convId, req.user?.id || null, req.isGuest ? req.guest.id : null, title, model, now, now]
      );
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

    const userMessageId = crypto.randomUUID();
    await db.execute(
      `INSERT INTO messages (id, conversation_id, role, content, attachments_json, created_at)
       VALUES (?, ?, 'user', ?, ?, ?)`,
      [
        userMessageId,
        convId,
        userText,
        safeAttachments.length > 0 ? JSON.stringify(safeAttachments) : null,
        now,
      ]
    );

    await db.execute(
      req.isGuest
        ? 'UPDATE conversations SET updated_at = ?, model = ? WHERE id = ? AND guest_id = ? AND user_id IS NULL'
        : 'UPDATE conversations SET updated_at = ?, model = ? WHERE id = ? AND user_id = ?',
      [now, model, convId, req.isGuest ? req.guest.id : req.user.id]
    );

    const historyRowsDesc = await db.query(
      `SELECT id, role, content, attachments_json
       FROM messages
       WHERE conversation_id = ?
       ORDER BY created_at DESC
       LIMIT 10`,
      [convId]
    );
    const historyRows = [...historyRowsDesc].reverse();

    const taskRoute = routeTask({
      message: userText,
      attachments: safeAttachments,
      historyRows,
    });
    const imageIntent = taskRoute.imageIntent;

    if (req.isGuest && imageIntent.isImageRequest) {
      return res.status(401).json({
        error: 'Sign in or create a free account to generate or edit images.',
        code: 'AUTH_REQUIRED',
      });
    }

    const buildImageCaption = (imgResult, lang) => {
      const baseNote = imgResult.note ? `\n\n_${imgResult.note}_` : '';
      if (lang === 'tanglish') {
        return `Image ready nanba! (${imgResult.width}x${imgResult.height})${baseNote}`;
      }
      if (lang === 'tamil') {
        return `உங்கள் படம் உருவாக்கப்பட்டது (${imgResult.width}x${imgResult.height}).${baseNote}`;
      }
      return `Generated image (${imgResult.width}x${imgResult.height}).${baseNote}`;
    };

    const readReferenceImageBase64 = () => {
      const uploadedImg = safeAttachments.find((a) => a.type === 'uploaded-image' && a.filename);
      if (!uploadedImg) return null;
      const safeFile = path.basename(uploadedImg.filename);
      const fullPath = path.join(GENERATED_IMAGES_DIR, safeFile);
      if (!fs.existsSync(fullPath)) return null;
      return fs.readFileSync(fullPath).toString('base64');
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
          const files = JSON.parse(row.attachments_json);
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

    const recordGeneratedImageOwner = async (filename) => {
      const mimeType = filename.endsWith('.png') ? 'image/png' : 'image/jpeg';
      await db.execute(
        `INSERT INTO generated_images (filename, user_id, mime_type, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (filename) DO NOTHING`,
        [filename, req.user.id, mimeType, new Date().toISOString()]
      );
    };

    if (imageIntent.isImageRequest && !stream) {
      const detectedLang = detectLatestMessageLanguage(userText);
      const imagePrompt = await buildImagePromptFromContext({
        ollamaUrl: settings.ollamaUrl,
        model,
        historyRows,
        latestMessage: userText,
        isEdit: imageIntent.isEdit,
      });

      const imgResult = await generateImage({
        prompt: imagePrompt,
        width: imageIntent.width,
        height: imageIntent.height,
        referenceImageBase64: readReferenceImageBase64(),
        imageProvider: settings.imageProvider,
        localSdUrl: settings.localSdUrl,
      });

      await recordGeneratedImageOwner(imgResult.filename);

      const imageAttachment = {
        id: crypto.randomUUID(),
        type: 'generated-image',
        name: imgResult.filename,
        url: imgResult.url,
        prompt: imgResult.prompt,
        width: imgResult.width,
        height: imgResult.height,
        provider: imgResult.provider,
        edited: imgResult.edited,
      };

      let assistantText = buildImageCaption(imgResult, detectedLang);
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

      return res.json({
        conversationId: convId,
        isNewConversation,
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
          return res.status(422).json({ error: urlResults.map((r) => r.error).join(' | ') });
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
              assistantText = await completeOllamaChat({
                ollamaUrl: settings.ollamaUrl,
                model: fallbackModel,
                messages: ollamaMessages,
                temperature: settings.temperature,
              });
            } else {
              const quotaErr = new Error(QUOTA_UNAVAILABLE_MSG);
              quotaErr.status = 429;
              throw quotaErr;
            }
          } else {
            throw aiErr;
          }
        } else {
          throw aiErr;
        }
      }

      const assistantMessageId = crypto.randomUUID();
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
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    sendEvent('meta', { conversationId: convId, isNewConversation, model, guest: guestQuota });

    try {
      if (imageIntent.isImageRequest) {
        const detectedLang = detectLatestMessageLanguage(userText);
        sendEvent('image_status', {
          status: 'preparing',
          message: 'Understanding your image request...',
        });

        const imagePrompt = await buildImagePromptFromContext({
          ollamaUrl: settings.ollamaUrl,
          model,
          historyRows,
          latestMessage: userText,
          isEdit: imageIntent.isEdit,
        });

        sendEvent('image_status', {
          status: 'generating',
          message: 'Generating image...',
        });

        const imgResult = await generateImage({
          prompt: imagePrompt,
          width: imageIntent.width,
          height: imageIntent.height,
          referenceImageBase64: readReferenceImageBase64(),
          imageProvider: settings.imageProvider,
          localSdUrl: settings.localSdUrl,
          signal: abortController.signal,
        });

        await recordGeneratedImageOwner(imgResult.filename);

        const imageAttachment = {
          id: crypto.randomUUID(),
          type: 'generated-image',
          name: imgResult.filename,
          url: imgResult.url,
          prompt: imgResult.prompt,
          width: imgResult.width,
          height: imgResult.height,
          provider: imgResult.provider,
          edited: imgResult.edited,
        };

        sendEvent('image', { image: imageAttachment });

        let assistantText = buildImageCaption(imgResult, detectedLang);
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

        sendEvent('done', {
          conversationId: convId,
          messageId: assistantMessageId,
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
          sendEvent('error', { error: urlResults.map((r) => r.error).join(' | ') });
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
      let streamedTokensCount = 0;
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
              sendEvent('error', { error: QUOTA_UNAVAILABLE_MSG });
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
      sendEvent('error', { error: streamErr.message || 'AI streaming failed.' });
      res.end();
    }
  } catch (err) {
    next(err);
  }
}
