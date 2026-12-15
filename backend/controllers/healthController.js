import db, { getAllSettings } from '../database/db.js';
import { getActiveProvider } from '../services/aiService.js';
import { checkGeminiHealth } from '../services/geminiService.js';
import { checkOllamaHealth } from '../services/ollamaService.js';
import {
  CLOUDFLARE_IMAGE_MODEL,
  isCloudflareImageConfigured,
} from '../services/cloudflareImageService.js';
import { GEMINI_MODEL } from '../config/constants.js';

export async function getHealth(_req, res, next) {
  try {
    const provider = getActiveProvider();
    const settings = await getAllSettings();
    const imageGeneration = {
      configured: isCloudflareImageConfigured(),
      model: CLOUDFLARE_IMAGE_MODEL,
    };

    if (provider === 'gemini') {
      const gemini = checkGeminiHealth();
      return res.json({
        status: 'ok',
        backend: true,
        database: db.isPostgres ? 'postgresql' : 'sqlite',
        provider: 'gemini',
        aiConnected: gemini.connected,
        activeModel: process.env.GEMINI_MODEL || GEMINI_MODEL,
        gemini,
        imageGeneration,
        ollama: {
          connected: false,
          models: [{ name: process.env.GEMINI_MODEL || GEMINI_MODEL }],
        },
      });
    }

    const ollama = await checkOllamaHealth(settings.ollamaUrl, settings.defaultModel);
    return res.json({
      status: 'ok',
      backend: true,
      database: db.isPostgres ? 'postgresql' : 'sqlite',
      provider: 'ollama',
      aiConnected: ollama.connected,
      activeModel: settings.defaultModel,
      imageGeneration,
      ollama,
    });
  } catch (err) {
    next(err);
  }
}
