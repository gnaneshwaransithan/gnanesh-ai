import { AI_PROVIDER, GEMINI_MODEL } from '../config/constants.js';
import { checkOllamaHealth, completeOllamaChat, streamOllamaChat } from './ollamaService.js';
import { completeGeminiChat, streamGeminiChat } from './geminiService.js';

export function getActiveProvider() {
  const provider = (process.env.AI_PROVIDER || AI_PROVIDER || 'gemini').toLowerCase();
  return provider === 'ollama' ? 'ollama' : 'gemini';
}

const SAFE_GEMINI_MODEL_RE = /^gemini-[a-z0-9._-]{1,64}$/i;
const SAFE_OLLAMA_MODEL_RE = /^[a-zA-Z0-9._:/-]{1,80}$/;

export function isValidRequestedModel(requestedModel) {
  if (typeof requestedModel !== 'string') return false;
  const trimmed = requestedModel.trim();
  if (!trimmed) return false;
  if (trimmed.toLowerCase().startsWith('gemini-')) {
    return SAFE_GEMINI_MODEL_RE.test(trimmed);
  }
  return SAFE_OLLAMA_MODEL_RE.test(trimmed);
}

export function resolveModelForProvider(requestedModel, defaultOllamaModel) {
  const safeRequested =
    typeof requestedModel === 'string' ? requestedModel.trim() : '';
  if (getActiveProvider() === 'gemini') {
    if (safeRequested && SAFE_GEMINI_MODEL_RE.test(safeRequested)) {
      return safeRequested;
    }
    return process.env.GEMINI_MODEL || GEMINI_MODEL;
  }
  if (safeRequested && SAFE_OLLAMA_MODEL_RE.test(safeRequested)) {
    return safeRequested;
  }
  return defaultOllamaModel;
}

export function isQuotaError(err) {
  return (
    err?.status === 429 ||
    /429|RESOURCE_EXHAUSTED|quota|free-tier.*limit|rate limit/i.test(String(err?.message || ''))
  );
}

/**
 * Check if Ollama is running and return a verified installed local model name, or null.
 * Never pulls or downloads models automatically.
 */
export async function resolveOllamaFallbackModel(ollamaUrl, preferredModel) {
  const health = await checkOllamaHealth(ollamaUrl, preferredModel);
  if (!health.connected || !Array.isArray(health.models) || health.models.length === 0) {
    return null;
  }

  if (preferredModel) {
    const exactOrTag = health.models.find(
      (m) => m.name === preferredModel || m.name.startsWith(`${preferredModel}:`)
    );
    if (exactOrTag) return exactOrTag.name;
  }

  return health.models[0].name;
}

export async function streamAIChat(options) {
  if (getActiveProvider() === 'gemini') {
    return streamGeminiChat(options);
  }
  return streamOllamaChat(options);
}

export async function completeAIChat(options) {
  if (getActiveProvider() === 'gemini') {
    return completeGeminiChat(options);
  }
  return completeOllamaChat(options);
}
