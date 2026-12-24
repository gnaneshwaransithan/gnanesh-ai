import { getAllSettings } from '../database/db.js';
import { validateUploadedFile } from '../utils/fileValidator.js';
import { buildSystemPrompt } from '../utils/systemPrompt.js';
import { completeAIChat, resolveModelForProvider, streamAIChat } from '../services/aiService.js';
import { MAX_WORKSPACE_TOTAL_CHARS } from '../config/constants.js';

const ACTION_PROMPTS = {
  analyze:
    'Analyze the provided code thoroughly. Identify any bugs, security issues, edge cases, or structural improvements. Explain clearly and provide the full corrected code if issues are found.',
  debug:
    'Find the exact root cause of any bugs or errors in the code. Explain what is wrong and provide the complete fixed code.',
  modify:
    'Apply only the requested modifications while preserving all existing functionality, comments, and structure. Provide the complete updated code.',
  explain:
    'Explain how this code works step by step in simple, clear terms without modifying it unless asked.',
  refactor:
    'Refactor and optimize this code for readability, maintainability, and performance while preserving its exact behavior. Provide the complete refactored code.',
  responsive:
    'Make the layout/UI code cleanly responsive across desktop, tablet, and mobile viewports. Provide the complete updated code.',
  generate:
    'Generate clean, production-ready code fulfilling the user request. Provide the complete code.',
};

/**
 * Extract the primary updated code block from an AI markdown response
 * so the frontend Diff Viewer can immediately compare Before vs After.
 */
function extractUpdatedCode(markdownText, activeFileName = '') {
  if (!markdownText) return null;
  const blocks = [];
  const regex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let match;
  while ((match = regex.exec(markdownText)) !== null) {
    blocks.push({
      language: match[1] || 'plaintext',
      code: match[2].replace(/\n$/, ''),
    });
  }
  if (blocks.length === 0) return null;

  // If the AI prefixed a block with **File: activeFileName**, prefer that block
  if (activeFileName) {
    const escaped = activeFileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const fileMatch = new RegExp(
      `File:\\s*${escaped}[\\s\\S]{0,120}?\`\`\`[a-zA-Z0-9_-]*\\n([\\s\\S]*?)\`\`\``,
      'i'
    ).exec(markdownText);
    if (fileMatch) {
      return fileMatch[1].replace(/\n$/, '');
    }
  }

  // Otherwise return the largest code block (usually the full updated file)
  return blocks.reduce((best, cur) => (cur.code.length >= best.code.length ? cur : best), blocks[0])
    .code;
}

export function uploadWorkspaceFiles(req, res) {
  const incoming = req.files || [];
  if (incoming.length === 0) {
    return res.status(400).json({ error: 'No files were uploaded.' });
  }

  const accepted = [];
  const rejected = [];

  for (const rawFile of incoming) {
    const result = validateUploadedFile(rawFile);
    if (result.ok) {
      accepted.push(result.file);
    } else {
      rejected.push({ name: rawFile.originalname, error: result.error });
    }
  }

  if (accepted.length === 0) {
    return res.status(400).json({
      error: rejected[0]?.error || 'All uploaded files were rejected.',
      rejected,
    });
  }

  return res.json({ files: accepted, rejected });
}

export async function analyzeWorkspace(req, res, next) {
  try {
    const settings = await getAllSettings(req.user.id);
    const {
      files = [],
      activeFileName = '',
      action = 'analyze',
      prompt = '',
      model: requestedModel,
      stream = settings.streamResponses,
    } = req.body || {};
    const model = resolveModelForProvider(requestedModel, settings.defaultModel);

    if (!Array.isArray(files) || files.length === 0) {
      return res.status(400).json({ error: 'At least one workspace file is required.' });
    }

    const totalChars =
      files.slice(0, 15).reduce((sum, f) => sum + String(f.content || '').length, 0) +
      String(prompt || '').length;
    if (totalChars > MAX_WORKSPACE_TOTAL_CHARS) {
      return res.status(400).json({
        error: `Workspace payload exceeds the ${MAX_WORKSPACE_TOTAL_CHARS.toLocaleString()} character limit.`,
      });
    }

    const actionGuide = ACTION_PROMPTS[action] || ACTION_PROMPTS.analyze;
    const filesContext = files
      .slice(0, 15)
      .map((f) => {
        const marker = f.name === activeFileName ? ' [ACTIVE FILE]' : '';
        return `### File: ${f.name} (${f.language || 'plaintext'})${marker}\n\`\`\`${f.language || 'plaintext'}\n${f.content || ''}\n\`\`\``;
      })
      .join('\n\n');

    const userPrompt = [
      `Task: ${actionGuide}`,
      activeFileName ? `Primary Target File: ${activeFileName}` : '',
      prompt.trim() ? `User Instruction: ${prompt.trim()}` : '',
      `Workspace Files (${files.length} total — preserve relationships between files):\n\n${filesContext}`,
    ]
      .filter(Boolean)
      .join('\n\n');

    const messages = [
      {
        role: 'system',
        content: buildSystemPrompt({
          mode: 'workspace',
          responseLanguage: 'auto',
          latestUserMessage: prompt,
        }),
      },
      {
        role: 'user',
        content: userPrompt,
      },
    ];

    if (!stream) {
      const responseText = await completeAIChat({
        ollamaUrl: settings.ollamaUrl,
        model,
        messages,
        temperature: settings.temperature,
      });

      return res.json({
        response: responseText,
        updatedCode: extractUpdatedCode(responseText, activeFileName),
      });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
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

    try {
      const fullText = await streamAIChat({
        ollamaUrl: settings.ollamaUrl,
        model,
        messages,
        temperature: settings.temperature,
        signal: abortController.signal,
        onToken: (token) => sendEvent('token', { token }),
      });

      sendEvent('done', {
        response: fullText,
        updatedCode: extractUpdatedCode(fullText, activeFileName),
      });
      res.end();
    } catch (streamErr) {
      if (abortController.signal.aborted) {
        res.end();
        return;
      }
      sendEvent('error', { error: streamErr.message || 'Workspace analysis failed.' });
      res.end();
    }
  } catch (err) {
    next(err);
  }
}
