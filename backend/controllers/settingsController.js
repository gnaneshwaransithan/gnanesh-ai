import { getAllSettings, updateSettings } from '../database/db.js';
import { checkOllamaHealth } from '../services/ollamaService.js';

export function getSettings(_req, res) {
  res.json({ settings: getAllSettings() });
}

export function saveSettings(req, res) {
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

  if (typeof ollamaUrl === 'string' && ollamaUrl.trim()) {
    updates.ollamaUrl = ollamaUrl.trim().replace(/\/+$/, '');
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
  if (typeof localSdUrl === 'string' && localSdUrl.trim()) {
    updates.localSdUrl = localSdUrl.trim().replace(/\/+$/, '');
  }

  const saved = updateSettings(updates);
  res.json({ settings: saved });
}

export async function testOllamaConnection(req, res, next) {
  try {
    const settings = getAllSettings();
    const url = req.body?.ollamaUrl?.trim() || settings.ollamaUrl;
    const model = req.body?.defaultModel?.trim() || settings.defaultModel;
    const result = await checkOllamaHealth(url, model);
    res.json(result);
  } catch (err) {
    next(err);
  }
}
