import db, { getAllSettings, getDatabaseTargetCategory } from '../database/db.js';
import { getActiveProvider } from '../services/aiService.js';
import { checkGeminiHealth } from '../services/geminiService.js';
import { checkOllamaHealth } from '../services/ollamaService.js';
import {
  CLOUDFLARE_IMAGE_MODEL,
  isCloudflareImageConfigured,
} from '../services/cloudflareImageService.js';
import { GEMINI_MODEL } from '../config/constants.js';
import { getPostgresStorageUsage, getStorageHealth } from '../services/objectStorageService.js';

const HEALTH_PG_USAGE_CACHE_TTL_MS = 30_000;
let cachedPgStorageUsage = null;
let cachedPgStorageAt = 0;

async function getCachedPostgresStorageUsage() {
  const now = Date.now();
  if (cachedPgStorageUsage && now - cachedPgStorageAt < HEALTH_PG_USAGE_CACHE_TTL_MS) {
    return cachedPgStorageUsage;
  }
  const pgUsage = await getPostgresStorageUsage({ dbClient: db });
  cachedPgStorageUsage = pgUsage;
  cachedPgStorageAt = now;
  return pgUsage;
}

export async function getHealth(req, res) {
  let dbConnected = false;
  let dbError = null;
  try {
    await db.queryOne('SELECT 1 AS ok');
    dbConnected = true;
  } catch (err) {
    dbError = err?.code || 'DB_UNAVAILABLE';
  }

  const provider = getActiveProvider();
  let settings = {};
  if (dbConnected) {
    try {
      settings = await getAllSettings();
    } catch {
      settings = {};
    }
  }
  const imageGeneration = {
    configured: isCloudflareImageConfigured(),
    model: CLOUDFLARE_IMAGE_MODEL,
  };
  let storage = getStorageHealth();
  if (dbConnected && storage.provider === 'postgres') {
    try {
      const pgUsage = await getCachedPostgresStorageUsage();
      storage = { ...storage, ...pgUsage };
    } catch {
      // keep base storage health without failing /health
    }
  }
  const uptimeSeconds = Math.round(process.uptime());
  const timestamp = new Date().toISOString();
  const dbTarget = getDatabaseTargetCategory();
  const exposeDbTarget = process.env.NODE_ENV !== 'production' || Boolean(req?.user);
  const httpStatus = dbConnected ? 200 : 503;

  if (provider === 'gemini') {
    const gemini = checkGeminiHealth();
    // In local dev, report real Ollama connectivity/models (never place Gemini in ollama.models).
    // In production, report Ollama as disconnected with an empty models list without probing loopback.
    const ollama =
      process.env.NODE_ENV !== 'production' && dbConnected
        ? await checkOllamaHealth(settings.ollamaUrl, settings.defaultModel)
        : { connected: false, models: [] };
    return res.status(httpStatus).json({
      status: dbConnected ? 'ok' : 'degraded',
      backend: true,
      database: db.isPostgres ? 'postgresql' : 'sqlite',
      ...(exposeDbTarget ? { dbTarget } : {}),
      dbConnected,
      ...(dbError ? { dbError } : {}),
      provider: 'gemini',
      aiConnected: gemini.connected,
      activeModel: process.env.GEMINI_MODEL || GEMINI_MODEL,
      gemini: { connected: gemini.connected, configured: gemini.configured, model: gemini.model },
      imageGeneration,
      storage,
      ollama: {
        connected: Boolean(ollama.connected),
        models: Array.isArray(ollama.models) ? ollama.models : [],
      },
      uptimeSeconds,
      timestamp,
    });
  }

  const ollama = dbConnected
    ? await checkOllamaHealth(settings.ollamaUrl, settings.defaultModel)
    : { connected: false, models: [] };
  return res.status(httpStatus).json({
    status: dbConnected ? 'ok' : 'degraded',
    backend: true,
    database: db.isPostgres ? 'postgresql' : 'sqlite',
    ...(exposeDbTarget ? { dbTarget } : {}),
    dbConnected,
    ...(dbError ? { dbError } : {}),
    provider: 'ollama',
    aiConnected: ollama.connected,
    activeModel: settings.defaultModel || null,
    imageGeneration,
    storage,
    ollama: {
      connected: Boolean(ollama.connected),
      models: Array.isArray(ollama.models) ? ollama.models : [],
    },
    uptimeSeconds,
    timestamp,
  });
}
