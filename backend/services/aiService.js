import { AI_PROVIDER, GEMINI_MODEL } from '../config/constants.js';
import { completeOllamaChat, streamOllamaChat } from './ollamaService.js';
import { completeGeminiChat, streamGeminiChat } from './geminiService.js';

export function getActiveProvider() {
  const provider = (process.env.AI_PROVIDER || AI_PROVIDER || 'ollama').toLowerCase();
  return provider === 'gemini' ? 'gemini' : 'ollama';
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
