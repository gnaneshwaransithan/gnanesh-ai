import { getAllSettings } from '../database/db.js';
import { validateUploadedFile } from '../utils/fileValidator.js';
import { buildSystemPrompt } from '../utils/systemPrompt.js';
import {
  completeAIChat,
  getActiveProvider,
  isQuotaError,
  resolveModelForProvider,
  resolveOllamaFallbackModel,
  streamAIChat,
} from '../services/aiService.js';
import { completeOllamaChat, streamOllamaChat } from '../services/ollamaService.js';
import { MAX_WORKSPACE_TOTAL_CHARS } from '../config/constants.js';

const DEFAULT_GEMINI_COOLDOWN_SECONDS = 60;
const MAX_GEMINI_COOLDOWN_SECONDS = 3600;
const MAX_COOLDOWN_ENTRIES = 50;
const DEFAULT_OLLAMA_FALLBACK_TIMEOUT_MS = 45000;
const DEFAULT_QWEN_FALLBACK_MODEL = 'qwen2.5-coder:3b';

// Process-local Gemini quota cooldown scoped strictly to Coding Workspace requests.
const workspaceGeminiCooldowns = new Map();

export function getWorkspaceGeminiCooldownSize() {
  return workspaceGeminiCooldowns.size;
}

export function pruneWorkspaceGeminiCooldowns(nowMs = Date.now()) {
  for (const [key, entry] of workspaceGeminiCooldowns.entries()) {
    if (!entry || nowMs >= entry.untilMs) {
      workspaceGeminiCooldowns.delete(key);
    }
  }
  while (workspaceGeminiCooldowns.size >= MAX_COOLDOWN_ENTRIES) {
    const oldestKey = workspaceGeminiCooldowns.keys().next().value;
    if (oldestKey === undefined) break;
    workspaceGeminiCooldowns.delete(oldestKey);
  }
}

export function clearWorkspaceGeminiCooldown() {
  workspaceGeminiCooldowns.clear();
}

export function getWorkspaceGeminiCooldown(modelKey = '', nowMs = Date.now()) {
  const key = String(modelKey || 'default').trim().toLowerCase().slice(0, 80);
  const entry = workspaceGeminiCooldowns.get(key);
  if (!entry) return null;
  if (nowMs >= entry.untilMs) {
    workspaceGeminiCooldowns.delete(key);
    return null;
  }
  return {
    ...entry,
    remainingSeconds: Math.max(1, Math.ceil((entry.untilMs - nowMs) / 1000)),
  };
}

function recordWorkspaceGeminiCooldown(modelKey, err, nowMs = Date.now()) {
  pruneWorkspaceGeminiCooldowns(nowMs);
  const key = String(modelKey || 'default').trim().toLowerCase().slice(0, 80);
  const rawSeconds = Number(err?.retryAfterSeconds);
  const seconds =
    Number.isFinite(rawSeconds) && rawSeconds > 0
      ? Math.min(MAX_GEMINI_COOLDOWN_SECONDS, Math.ceil(rawSeconds))
      : DEFAULT_GEMINI_COOLDOWN_SECONDS;
  workspaceGeminiCooldowns.set(key, {
    untilMs: nowMs + seconds * 1000,
    reason: String(err?.message || 'Gemini free-tier quota limit reached.'),
  });
}

export function buildCombinedSignal(parentSignal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!parentSignal) return { signal: timeoutSignal, timeoutSignal, cleanup: () => {} };
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([parentSignal, timeoutSignal]), timeoutSignal, cleanup: () => {} };
  }
  const combined = new AbortController();
  const cleanup = () => {
    parentSignal.removeEventListener('abort', onParentAbort);
    timeoutSignal.removeEventListener('abort', onTimeoutAbort);
  };
  const onParentAbort = () => {
    cleanup();
    combined.abort(parentSignal.reason);
  };
  const onTimeoutAbort = () => {
    cleanup();
    combined.abort(timeoutSignal.reason);
  };
  if (parentSignal.aborted) {
    combined.abort(parentSignal.reason);
    return { signal: combined.signal, timeoutSignal, cleanup };
  }
  if (timeoutSignal.aborted) {
    combined.abort(timeoutSignal.reason);
    return { signal: combined.signal, timeoutSignal, cleanup };
  }
  parentSignal.addEventListener('abort', onParentAbort, { once: true });
  timeoutSignal.addEventListener('abort', onTimeoutAbort, { once: true });
  return { signal: combined.signal, timeoutSignal, cleanup };
}

function assertNonEmptyText(text, label) {
  const out = String(text ?? '');
  if (!out.trim()) {
    const err = new Error(`${label} returned an empty response. Please try again.`);
    err.status = 502;
    throw err;
  }
  return out;
}

function isTimeoutAbort(timeoutSignal, parentSignal, err) {
  if (parentSignal?.aborted) return false;
  return Boolean(timeoutSignal?.aborted || err?.name === 'TimeoutError');
}

function buildDualFailureError(geminiReason, fallbackReason, status = 503) {
  const err = new Error(
    `Gemini quota error: ${geminiReason} | Qwen/Ollama fallback unavailable: ${fallbackReason}`
  );
  err.status = status;
  return err;
}

export async function runWorkspaceAiWithFallback({
  settings,
  requestedModel,
  messages,
  maxTokens = 2048,
  stream = false,
  signal,
  onMeta,
  onToken,
  nowMs = Date.now(),
  ollamaTimeoutMs = DEFAULT_OLLAMA_FALLBACK_TIMEOUT_MS,
  getProviderFn = getActiveProvider,
  completePrimaryFn = completeAIChat,
  streamPrimaryFn = streamAIChat,
  resolveFallbackModelFn = resolveOllamaFallbackModel,
  completeFallbackFn = completeOllamaChat,
  streamFallbackFn = streamOllamaChat,
}) {
  const primaryProvider = getProviderFn();
  const primaryModel = resolveModelForProvider(requestedModel, settings.defaultModel);
  const preferredFallbackModel =
    settings.defaultModel && !String(settings.defaultModel).startsWith('gemini')
      ? settings.defaultModel
      : DEFAULT_QWEN_FALLBACK_MODEL;
  const temperature = settings.temperature;
  const ollamaUrl = settings.ollamaUrl;

  const invokeOllama = async ({ fallbackUsed, fallbackReason, geminiReason = null }) => {
    const resolvedModel =
      primaryProvider === 'ollama'
        ? primaryModel
        : await resolveFallbackModelFn(ollamaUrl, preferredFallbackModel);

    if (!resolvedModel) {
      if (fallbackUsed && geminiReason) {
        throw buildDualFailureError(
          geminiReason,
          `Ollama is not reachable at ${ollamaUrl} or no local model is installed.`
        );
      }
      const err = new Error(`Ollama is unavailable at ${ollamaUrl} or no model is installed.`);
      err.status = 503;
      throw err;
    }

    onMeta?.({
      provider: 'ollama',
      model: resolvedModel,
      fallbackUsed,
      fallbackReason: fallbackReason || null,
    });

    const { signal: effectiveSignal, timeoutSignal, cleanup: cleanupSignal } = buildCombinedSignal(signal, ollamaTimeoutMs);
    let emitted = 0;
    try {
      const rawText = stream
        ? await streamFallbackFn({
            ollamaUrl,
            model: resolvedModel,
            messages,
            temperature,
            maxTokens,
            signal: effectiveSignal,
            onToken: (token) => {
              if (!token) return;
              emitted += 1;
              onToken?.(token);
            },
          })
        : await completeFallbackFn({
            ollamaUrl,
            model: resolvedModel,
            messages,
            temperature,
            maxTokens,
            signal: effectiveSignal,
          });
      const text = assertNonEmptyText(
        rawText,
        fallbackUsed ? `Qwen fallback (${resolvedModel})` : `Ollama (${resolvedModel})`
      );
      return {
        text,
        provider: 'ollama',
        model: resolvedModel,
        fallbackUsed,
        fallbackReason: fallbackReason || null,
      };
    } catch (ollamaErr) {
      if (signal?.aborted) {
        throw ollamaErr;
      }
      const isTimeout = isTimeoutAbort(timeoutSignal, signal, ollamaErr);
      const reason = isTimeout
        ? `Ollama request for ${resolvedModel} timed out after ${Math.round(ollamaTimeoutMs / 1000)}s.`
        : ollamaErr?.message || `Ollama request failed for ${resolvedModel}.`;
      if (fallbackUsed && geminiReason) {
        const suffix =
          emitted > 0 ? ' (stopped after partial output — please retry)' : '';
        throw buildDualFailureError(geminiReason, `${reason}${suffix}`, isTimeout ? 504 : 503);
      }
      const err = new Error(reason);
      err.status = isTimeout ? 504 : ollamaErr?.status || 503;
      throw err;
    } finally {
      cleanupSignal();
    }
  };

  if (primaryProvider === 'ollama') {
    return invokeOllama({ fallbackUsed: false, fallbackReason: null });
  }

  // Gemini-first, unless a workspace-local quota cooldown is active for this Gemini model.
  const activeCooldown = getWorkspaceGeminiCooldown(primaryModel, nowMs);
  if (activeCooldown) {
    const cooldownReason = `${activeCooldown.reason} (skipping Gemini retry for ${activeCooldown.remainingSeconds}s cooldown)`;
    return invokeOllama({
      fallbackUsed: true,
      fallbackReason: `Gemini quota cooldown active (${activeCooldown.remainingSeconds}s remaining). Using local fallback.`,
      geminiReason: cooldownReason,
    });
  }

  onMeta?.({
    provider: 'gemini',
    model: primaryModel,
    fallbackUsed: false,
    fallbackReason: null,
  });

  let primaryTokensEmitted = 0;
  try {
    const rawText = stream
      ? await streamPrimaryFn({
          ollamaUrl,
          model: primaryModel,
          messages,
          temperature,
          maxTokens,
          signal,
          onToken: (token) => {
            if (!token) return;
            primaryTokensEmitted += 1;
            onToken?.(token);
          },
        })
      : await completePrimaryFn({
          ollamaUrl,
          model: primaryModel,
          messages,
          temperature,
          maxTokens,
          signal,
        });
    const text = assertNonEmptyText(rawText, `Gemini (${primaryModel})`);
    return {
      text,
      provider: 'gemini',
      model: primaryModel,
      fallbackUsed: false,
      fallbackReason: null,
    };
  } catch (aiErr) {
    if (signal?.aborted) {
      throw aiErr;
    }
    const shouldFallback = primaryTokensEmitted === 0 && isQuotaError(aiErr);
    if (!shouldFallback) {
      throw aiErr;
    }
    recordWorkspaceGeminiCooldown(primaryModel, aiErr, nowMs);
    const geminiReason = aiErr?.message || 'Gemini free-tier quota limit reached.';
    return invokeOllama({
      fallbackUsed: true,
      fallbackReason: geminiReason,
      geminiReason,
    });
  }
}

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
  build_website:
    'You are building or updating a complete, interactive, responsive website inside the Coding Workspace. ' +
    'Generate clean, separate linked files (for example: index.html, style.css, script.js — plus extra HTML pages if requested). ' +
    'Do NOT inline everything into a single HTML file when multiple files are appropriate. ' +
    'Link CSS with <link rel="stylesheet" href="style.css"> and JS with <script src="script.js" defer></script> using simple relative filenames. ' +
    'Ensure the website renders cleanly standalone in a sandboxed iframe with no broken assets, smooth animations, responsive navigation, and accessible contrast. ' +
    'IMPORTANT OUTPUT FORMAT: For EVERY file you create or update, write a heading in the exact format:\n' +
    '### File: <filename>\n' +
    'followed immediately by a fenced code block containing the COMPLETE file content. ' +
    'When updating an existing project, preserve existing untouched files and make targeted updates only to files that need changes. ' +
    'Conclude with a brief list of created and updated files.',
};

const SAFE_EXT_LANG_MAP = {
  html: 'html',
  htm: 'html',
  css: 'css',
  scss: 'scss',
  js: 'javascript',
  mjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  json: 'json',
  svg: 'xml',
  xml: 'xml',
  md: 'markdown',
  php: 'php',
  py: 'python',
  txt: 'plaintext',
};

function normalizeSafeGeneratedFilename(raw = '') {
  const pre = String(raw || '')
    .trim()
    .replace(/^[`'"]+|[`'"]+$/g, '')
    .replace(/\\/g, '/');
  if (!pre || pre.startsWith('/') || pre.includes('..') || pre.includes('\0')) {
    return null;
  }
  const cleaned = pre.replace(/^(\.\/|src\/)/i, '').replace(/\s+/g, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('..')) {
    return null;
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,79}$/.test(cleaned)) {
    return null;
  }
  const parts = cleaned.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return null;
  return cleaned;
}

function inferLanguageFromFile(filename = '', fenceLang = '') {
  const ext = filename.includes('.') ? filename.split('.').pop().toLowerCase() : '';
  if (SAFE_EXT_LANG_MAP[ext]) return SAFE_EXT_LANG_MAP[ext];
  const fl = String(fenceLang || '').trim().toLowerCase();
  if (fl === 'js') return 'javascript';
  if (fl === 'ts') return 'typescript';
  if (fl === 'htm') return 'html';
  return fl || 'plaintext';
}

/**
 * Determine whether a workspace instruction is asking to build or iteratively edit a website.
 */
export function isWebsiteBuildPrompt(action = '', prompt = '') {
  if (action === 'build_website') return true;
  if (['explain', 'debug', 'refactor'].includes(action)) return false;
  const p = String(prompt || '').trim();
  if (!p) return false;
  return /\b(website|web\s*page|landing\s*page|portfolio\s*site|hero\s*section|pricing\s*section|testimonials?|login\s*page|contact\s*section|mobile\s*nav(?:igation)?|responsive\s*nav|dark\s*theme|light\s*theme|scroll\s*animation|3d\s*animated|html\s*,?\s*css|preview\s*error|new\s*page)\b/i.test(
    p
  );
}

/**
 * Parse multi-file AI output formatted with `### File: <name>` or `**File: <name>**`
 * followed by a fenced code block. Blocks path traversal and deduplicates by filename.
 */
export function extractGeneratedFiles(markdownText = '') {
  if (!markdownText) return [];
  const pattern =
    /(?:^|\n)[ \t]*(?:#{1,4}[ \t]+|\*{1,2})?(?:File|Filename)[ \t]*:[ \t]*`?([^\n`*]+?)`?\*{0,2}[ \t]*(?:\([^\n)]*\))?[ \t]*\r?\n+```([a-zA-Z0-9_-]*)[ \t]*\r?\n([\s\S]*?)```/gi;
  const byName = new Map();
  let match;
  while ((match = pattern.exec(markdownText)) !== null) {
    const safeName = normalizeSafeGeneratedFilename(match[1]);
    if (!safeName) continue;
    const content = match[3].replace(/\n$/, '');
    const key = safeName.toLowerCase();
    byName.set(key, {
      name: safeName,
      language: inferLanguageFromFile(safeName, match[2]),
      content,
    });
    if (byName.size >= 15) break;
  }
  return [...byName.values()];
}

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
      previewError = '',
      model: requestedModel,
      stream = settings.streamResponses,
    } = req.body || {};

    if (!Array.isArray(files) || files.length === 0) {
      return res.status(400).json({ error: 'At least one workspace file is required.' });
    }

    const totalChars =
      files.slice(0, 15).reduce((sum, f) => sum + String(f.content || '').length, 0) +
      String(prompt || '').length +
      String(previewError || '').length;
    if (totalChars > MAX_WORKSPACE_TOTAL_CHARS) {
      return res.status(400).json({
        error: `Workspace payload exceeds the ${MAX_WORKSPACE_TOTAL_CHARS.toLocaleString()} character limit.`,
      });
    }

    const websiteMode = isWebsiteBuildPrompt(action, prompt);
    const hasHtmlFiles = files.some((f) => /\.html?$/i.test(String(f?.name || '')));
    const multiFileFormatHint =
      websiteMode || (hasHtmlFiles && Boolean(previewError))
        ? 'IMPORTANT: Output each created or updated file as:\n### File: <filename>\n```<lang>\n<complete file content>\n```\nDo NOT merge separate CSS/JS files into one HTML file. Only output files that are created or modified.'
        : '';
    const actionGuide = websiteMode
      ? ACTION_PROMPTS.build_website
      : ACTION_PROMPTS[action] || ACTION_PROMPTS.analyze;
    const filesContext = files
      .slice(0, 15)
      .map((f) => {
        const marker = f.name === activeFileName ? ' [ACTIVE FILE]' : '';
        return `### File: ${f.name} (${f.language || 'plaintext'})${marker}\n\`\`\`${f.language || 'plaintext'}\n${f.content || ''}\n\`\`\``;
      })
      .join('\n\n');

    const userPrompt = [
      `Task: ${actionGuide}`,
      multiFileFormatHint,
      activeFileName ? `Primary Target File: ${activeFileName}` : '',
      previewError ? `Current Live Preview Runtime Error:\n${String(previewError).slice(0, 1000)}` : '',
      prompt.trim() ? `User Instruction: ${prompt.trim()}` : '',
      `Workspace Files (${files.length} total — preserve relationships between files):\n\n${filesContext}`,
    ]
      .filter(Boolean)
      .join('\n\n');

    const maxTokens = websiteMode ? 4096 : 2048;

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
      const abortController = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) abortController.abort();
      };
      res.on('close', onClose);
      try {
        const result = await runWorkspaceAiWithFallback({
          settings,
          requestedModel,
          messages,
          maxTokens,
          stream: false,
          signal: abortController.signal,
        });
        if (res.writableEnded) return undefined;
        const generatedFiles = extractGeneratedFiles(result.text);

        return res.json({
          response: result.text,
          updatedCode: extractUpdatedCode(result.text, activeFileName),
          generatedFiles,
          provider: result.provider,
          model: result.model,
          fallbackUsed: result.fallbackUsed,
          fallbackReason: result.fallbackReason,
        });
      } catch (err) {
        if (res.writableEnded || abortController.signal.aborted || err?.name === 'AbortError') {
          return undefined;
        }
        throw err;
      } finally {
        res.removeListener('close', onClose);
      }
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
      const result = await runWorkspaceAiWithFallback({
        settings,
        requestedModel,
        messages,
        maxTokens,
        stream: true,
        signal: abortController.signal,
        onMeta: (meta) => sendEvent('meta', meta),
        onToken: (token) => sendEvent('token', { token }),
      });
      const generatedFiles = extractGeneratedFiles(result.text);

      sendEvent('done', {
        response: result.text,
        updatedCode: extractUpdatedCode(result.text, activeFileName),
        generatedFiles,
        provider: result.provider,
        model: result.model,
        fallbackUsed: result.fallbackUsed,
        fallbackReason: result.fallbackReason,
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
