import { AI_PROVIDER, GEMINI_MODEL } from '../config/constants.js';
import { checkOllamaHealth, completeOllamaChat, streamOllamaChat } from './ollamaService.js';
import { completeGeminiChat, streamGeminiChat } from './geminiService.js';

export function getActiveProvider() {
  const provider = (process.env.AI_PROVIDER || AI_PROVIDER || 'gemini').toLowerCase();
  return provider === 'ollama' ? 'ollama' : 'gemini';
}

export function resolveModelForProvider(requestedModel, defaultOllamaModel) {
  if (getActiveProvider() === 'gemini') {
    if (requestedModel && requestedModel.startsWith('gemini')) {
      return requestedModel;
    }
    return process.env.GEMINI_MODEL || GEMINI_MODEL;
  }
  return requestedModel || defaultOllamaModel;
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
