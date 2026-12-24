import { getAllSettings, updateSettings } from '../database/db.js';
import { checkOllamaHealth } from '../services/ollamaService.js';

function isAdminLike(user) {
  return user?.role === 'admin' || user?.role === 'main_admin';
}

function validateServiceUrl(rawUrl, label) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    const err = new Error(`Invalid ${label} URL.`);
    err.status = 400;
    throw err;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    const err = new Error(`${label} must use http:// or https://.`);
    err.status = 400;
    throw err;
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === '169.254.169.254' ||
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host.endsWith('.internal')
  ) {
    const err = new Error(`${label} cannot target internal metadata addresses.`);
    err.status = 400;
    throw err;
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

export async function getSettings(req, res, next) {
  try {
    const settings = await getAllSettings(req.user.id);
    res.json({ settings });
  } catch (err) {
    next(err);
  }
}

export async function saveSettings(req, res, next) {
  try {
    const {
      ollamaUrl,
      defaultModel,
      responseLanguage,
      temperature,
      streamResponses,
      imageProvider,
      localSdUrl,
    } = req.body || {};
    const updates = {};

    // Only admins / main admins may alter local server URLs (with SSRF metadata block)
    if (isAdminLike(req.user)) {
      if (typeof ollamaUrl === 'string' && ollamaUrl.trim()) {
        updates.ollamaUrl = validateServiceUrl(ollamaUrl, 'Ollama URL');
      }
      if (typeof localSdUrl === 'string' && localSdUrl.trim()) {
        updates.localSdUrl = validateServiceUrl(localSdUrl, 'Local SD URL');
      }
    }

    if (typeof defaultModel === 'string' && defaultModel.trim()) {
      updates.defaultModel = defaultModel.trim();
    }
    if (['auto', 'english', 'tamil', 'tanglish'].includes(responseLanguage)) {
      updates.responseLanguage = responseLanguage;
    }
    if (temperature !== undefined && !Number.isNaN(Number(temperature))) {
      const clamped = Math.min(1, Math.max(0, Number(temperature)));
      updates.temperature = String(clamped);
    }
    if (typeof streamResponses === 'boolean') {
      updates.streamResponses = String(streamResponses);
    }
    if (['auto', 'local-sd', 'pollinations'].includes(imageProvider)) {
      updates.imageProvider = imageProvider;
    }

    const saved = await updateSettings(updates, req.user.id);
    res.json({ settings: saved });
  } catch (err) {
    next(err);
  }
}

export async function testOllamaConnection(req, res, next) {
  try {
    const settings = await getAllSettings(req.user.id);
    const url =
      isAdminLike(req.user) && req.body?.ollamaUrl?.trim()
        ? validateServiceUrl(req.body.ollamaUrl, 'Ollama URL')
        : settings.ollamaUrl;
    const model = req.body?.defaultModel?.trim() || settings.defaultModel;
    const result = await checkOllamaHealth(url, model, { bypassCache: true });
    res.json(result);
  } catch (err) {
    next(err);
  }
}
