import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import db, { getAllSettings } from '../database/db.js';
import { buildSystemPrompt, detectLatestMessageLanguage } from '../utils/systemPrompt.js';
import { completeAIChat, resolveModelForProvider, streamAIChat } from '../services/aiService.js';
import { buildImagePromptFromContext } from '../utils/imageIntent.js';
import { GENERATED_IMAGES_DIR, generateImage } from '../services/imageService.js';
import { routeTask } from '../utils/taskRouter.js';

function buildTitleFromMessage(text) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'New Coding Chat';
  return cleaned.length > 52 ? `${cleaned.slice(0, 52)}...` : cleaned;
}

export function listConversations(_req, res) {
  const rows = db
    .prepare(
      `SELECT id, title, mode, language_hint, model, created_at, updated_at
       FROM conversations
       ORDER BY datetime(updated_at) DESC
       LIMIT 50`
    )
    .all();
  res.json({ conversations: rows });
}

export function getConversation(req, res) {
  const { id } = req.params;
  const conversation = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
  if (!conversation) {
    return res.status(404).json({ error: 'Conversation not found.' });
  }

  const messages = db
    .prepare(
      `SELECT id, conversation_id, role, content, attachments_json, created_at
       FROM messages
       WHERE conversation_id = ?
       ORDER BY datetime(created_at) ASC, rowid ASC`
    )
    .all(id)
    .map((m) => ({
      ...m,
      attachments: m.attachments_json ? JSON.parse(m.attachments_json) : [],
    }));

  return res.json({ conversation, messages });
}

export function renameConversation(req, res) {
  const { id } = req.params;
  const title = String(req.body?.title || '').trim();
  if (!title) {
    return res.status(400).json({ error: 'Title is required.' });
  }
  const result = db
    .prepare("UPDATE conversations SET title = ?, updated_at = datetime('now') WHERE id = ?")
    .run(title.slice(0, 120), id);

  if (result.changes === 0) {
    return res.status(404).json({ error: 'Conversation not found.' });
  }
  return res.json({ id, title: title.slice(0, 120) });
}

export function deleteConversation(req, res) {
  const { id } = req.params;
  const result = db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
  if (result.changes === 0) {
    return res.status(404).json({ error: 'Conversation not found.' });
  }
  return res.json({ deleted: true, id });
}

export async function sendChatMessage(req, res, next) {
  try {
    const settings = getAllSettings();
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

    let convId = conversationId;
    let isNewConversation = false;

    if (convId) {
      const existing = db.prepare('SELECT id FROM conversations WHERE id = ?').get(convId);
      if (!existing) {
        return res.status(404).json({ error: 'Conversation not found.' });
      }
    } else {
      convId = crypto.randomUUID();
      isNewConversation = true;
      const title = buildTitleFromMessage(userText || attachments[0]?.name || 'Code Review');
      db.prepare(
        `INSERT INTO conversations (id, title, mode, language_hint, model)
         VALUES (?, ?, 'chat', 'auto', ?)`
      ).run(convId, title, model);
    }

    // Format attachments cleanly (keep lightweight references for images)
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
            content: String(a.content || ''),
          };
        })
      : [];

    const userMessageId = crypto.randomUUID();
    db.prepare(
      `INSERT INTO messages (id, conversation_id, role, content, attachments_json)
       VALUES (?, ?, 'user', ?, ?)`
    ).run(
      userMessageId,
      convId,
      userText,
      safeAttachments.length > 0 ? JSON.stringify(safeAttachments) : null
    );

    db.prepare("UPDATE conversations SET updated_at = datetime('now'), model = ? WHERE id = ?").run(
      model,
      convId
    );

    // Load recent conversation history (last 10 messages = 5 turns) to keep prompt_eval fast
    const historyRows = db
      .prepare(
        `SELECT id, role, content, attachments_json
         FROM messages
         WHERE conversation_id = ?
         ORDER BY datetime(created_at) DESC, rowid DESC
         LIMIT 10`
      )
      .all(convId)
      .reverse();

    const taskRoute = routeTask({
      message: userText,
      attachments: safeAttachments,
      historyRows,
    });
    const imageIntent = taskRoute.imageIntent;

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
      db.prepare(
        `INSERT INTO messages (id, conversation_id, role, content, attachments_json)
         VALUES (?, ?, 'assistant', ?, ?)`
      ).run(assistantMessageId, convId, assistantText, JSON.stringify([imageAttachment]));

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

    if (!stream) {
      const assistantText = await completeAIChat({
        ollamaUrl: settings.ollamaUrl,
        model,
        messages: ollamaMessages,
        temperature: settings.temperature,
      });

      const assistantMessageId = crypto.randomUUID();
      db.prepare(
        `INSERT INTO messages (id, conversation_id, role, content)
         VALUES (?, ?, 'assistant', ?)`
      ).run(assistantMessageId, convId, assistantText);

      return res.json({
        conversationId: convId,
        isNewConversation,
        message: {
          id: assistantMessageId,
          role: 'assistant',
          content: assistantText,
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

    sendEvent('meta', { conversationId: convId, isNewConversation, model });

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
        db.prepare(
          `INSERT INTO messages (id, conversation_id, role, content, attachments_json)
           VALUES (?, ?, 'assistant', ?, ?)`
        ).run(assistantMessageId, convId, assistantText, JSON.stringify([imageAttachment]));

        sendEvent('done', {
          conversationId: convId,
          messageId: assistantMessageId,
        });
        res.end();
        return;
      }

      const assistantText = await streamAIChat({
        ollamaUrl: settings.ollamaUrl,
        model,
        messages: ollamaMessages,
        temperature: settings.temperature,
        signal: abortController.signal,
        onToken: (token) => sendEvent('token', { token }),
      });

      const assistantMessageId = crypto.randomUUID();
      db.prepare(
        `INSERT INTO messages (id, conversation_id, role, content)
         VALUES (?, ?, 'assistant', ?)`
      ).run(assistantMessageId, convId, assistantText);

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
