import { getAllSettings } from '../database/db.js';
import { checkOllamaHealth } from '../services/ollamaService.js';

export async function getHealth(_req, res, next) {
  try {
    const settings = getAllSettings();
    const ollama = await checkOllamaHealth(settings.ollamaUrl, settings.defaultModel);
    res.json({
      status: 'ok',
      backend: true,
      ollama,
      activeModel: settings.defaultModel,
    });
  } catch (err) {
    next(err);
  }
}
