import { getAllSettings, updateSettings } from '../database/db.js';
import { checkOllamaHealth } from '../services/ollamaService.js';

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

    // Only admins may alter local server URLs
    if (req.user.role === 'admin') {
      if (typeof ollamaUrl === 'string' && ollamaUrl.trim()) {
        updates.ollamaUrl = ollamaUrl.trim().replace(/\/+$/, '');
      }
      if (typeof localSdUrl === 'string' && localSdUrl.trim()) {
        updates.localSdUrl = localSdUrl.trim().replace(/\/+$/, '');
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
      req.user.role === 'admin' && req.body?.ollamaUrl?.trim()
        ? req.body.ollamaUrl.trim()
        : settings.ollamaUrl;
    const model = req.body?.defaultModel?.trim() || settings.defaultModel;
    const result = await checkOllamaHealth(url, model, { bypassCache: true });
    res.json(result);
  } catch (err) {
    next(err);
  }
}
