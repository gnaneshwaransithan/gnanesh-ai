import { GEMINI_MODEL } from '../config/constants.js';
import { completeGeminiChat } from './geminiService.js';
import { MAX_IMAGE_PROMPT_CHARS } from './cloudflareImageService.js';

export const PROMPT_DIRECTOR_TIMEOUT_MS = 4500;
const PROMPT_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const PROMPT_CACHE_MAX_ENTRIES = 100;

const promptDirectorCache = new Map();

const ART_DIRECTOR_SYSTEM_PROMPT = `You are an expert AI Art Director for FLUX.1 Schnell. Expand the user's request (English, Tamil, or Tanglish) into ONE dense, vivid English image prompt (60-95 words).

Rules:
1. Never change or confuse the requested subject. Preserve traditional iconography for deities (Lord Shiva: matted jata with crescent moon & Ganga, third eye, vibhuti, serpent Vasuki, trishul, damaru, Kailash; Lord Murugan: golden Vel spear, peacock vahana, crimson/gold attire; Ganesha: elephant head, broken tusk, modak; Krishna: blue complexion, peacock feather, flute).
2. Specify face structure, eyes, skin texture, expression, clothing/ornaments, pose/anatomy, environment, lighting, camera angle, and style.
3. Output ONLY the prompt text. No quotes, labels, markdown, or flags.`;

function cleanPromptOutput(rawText, fallbackPrompt) {
  let cleaned = String(rawText || '')
    .replace(/^```[\w-]*\s*/i, '')
    .replace(/```$/g, '')
    .trim();

  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  cleaned = cleaned
    .replace(/^(?:enhanced\s*)?prompt\s*:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallbackPrompt;
  if (cleaned.length > MAX_IMAGE_PROMPT_CHARS) {
    cleaned = cleaned.slice(0, MAX_IMAGE_PROMPT_CHARS).trim();
  }
  return cleaned;
}

function getCacheKey(prompt, recentContext, model) {
  return `${model}::${prompt.toLowerCase()}::${recentContext.toLowerCase()}`;
}

function getCachedPrompt(key) {
  const entry = promptDirectorCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > PROMPT_CACHE_TTL_MS) {
    promptDirectorCache.delete(key);
    return null;
  }
  // Refresh LRU order
  promptDirectorCache.delete(key);
  promptDirectorCache.set(key, entry);
  return entry;
}

function setCachedPrompt(key, value) {
  if (promptDirectorCache.size >= PROMPT_CACHE_MAX_ENTRIES) {
    const oldestKey = promptDirectorCache.keys().next().value;
    if (oldestKey) promptDirectorCache.delete(oldestKey);
  }
  promptDirectorCache.set(key, { ...value, ts: Date.now() });
}

export function clearPromptDirectorCache() {
  promptDirectorCache.clear();
}

/**
 * Use Gemini text AI to expand a user's image request into a detailed FLUX.1 Schnell prompt.
 * Includes in-memory TTL caching and a strict timeout, falling back safely to the original prompt.
 */
export async function directImagePrompt({
  prompt,
  historyRows = [],
  completeFn = completeGeminiChat,
  model = process.env.GEMINI_MODEL || GEMINI_MODEL,
  timeoutMs = PROMPT_DIRECTOR_TIMEOUT_MS,
  bypassCache = false,
  signal,
}) {
  const t0 = performance.now();
  const originalPrompt = typeof prompt === 'string' ? prompt.trim() : '';
  if (!originalPrompt) {
    const err = new Error('Please enter an image prompt.');
    err.status = 400;
    err.code = 'INVALID_PROMPT';
    throw err;
  }

  const recentContext = Array.isArray(historyRows)
    ? historyRows
        .filter((r) => r && typeof r.content === 'string' && r.content.trim())
        .slice(-3)
        .map((r) => `${r.role === 'user' ? 'User' : 'Assistant'}: ${r.content.trim()}`)
        .join('\n')
    : '';

  const cacheKey = getCacheKey(originalPrompt, recentContext, model);
  if (!bypassCache && completeFn === completeGeminiChat) {
    const cached = getCachedPrompt(cacheKey);
    if (cached) {
      return {
        originalPrompt,
        enhancedPrompt: cached.enhancedPrompt,
        enhanced: cached.enhanced,
        directorModel: cached.directorModel,
        fallbackReason: null,
        cacheHit: true,
        durationMs: Math.round(performance.now() - t0),
      };
    }
  }

  const userMessage = recentContext
    ? `Context:\n${recentContext}\n\nRequest:\n${originalPrompt}`
    : originalPrompt;

  const timeoutController = new AbortController();
  const onParentAbort = () => timeoutController.abort();
  if (signal) {
    if (signal.aborted) timeoutController.abort();
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs);

  try {
    const rawReply = await completeFn({
      model,
      messages: [
        { role: 'system', content: ART_DIRECTOR_SYSTEM_PROMPT },
        { role: 'user', content: userMessage },
      ],
      temperature: 0.35,
      maxTokens: 200,
      signal: timeoutController.signal,
    });

    const enhancedPrompt = cleanPromptOutput(rawReply, originalPrompt);
    const enhanced = Boolean(enhancedPrompt && enhancedPrompt !== originalPrompt);

    if (enhanced && completeFn === completeGeminiChat && !bypassCache) {
      setCachedPrompt(cacheKey, {
        enhancedPrompt,
        enhanced: true,
        directorModel: model,
      });
    }

    return {
      originalPrompt,
      enhancedPrompt,
      enhanced,
      directorModel: enhanced ? model : null,
      fallbackReason: null,
      cacheHit: false,
      durationMs: Math.round(performance.now() - t0),
    };
  } catch (err) {
    const reason =
      err?.name === 'AbortError'
        ? `Gemini prompt director timed out after ${timeoutMs}ms`
        : err?.message || 'Gemini prompt enhancement unavailable';
    return {
      originalPrompt,
      enhancedPrompt: originalPrompt,
      enhanced: false,
      directorModel: null,
      fallbackReason: reason,
      cacheHit: false,
      durationMs: Math.round(performance.now() - t0),
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }
}
