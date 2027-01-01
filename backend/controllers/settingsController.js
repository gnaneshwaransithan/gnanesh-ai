import { getAllSettings, updateSettings } from '../database/db.js';
import { isProtectedMainAdminUser } from '../middleware/auth.js';
import { checkOllamaHealth } from '../services/ollamaService.js';
import {
  normalizeHostnameForValidation,
  validateAndResolveUrl,
} from '../services/webFetchService.js';

function isAdminLike(user) {
  return user?.role === 'admin' || user?.role === 'main_admin';
}

export function canEditCustomServiceUrls(user, env = process.env) {
  if (env.NODE_ENV === 'production') {
    return user?.role === 'main_admin' && isProtectedMainAdminUser(user);
  }
  return isAdminLike(user);
}

export async function validateServiceUrl(rawUrl, label, options = {}) {
  const env = options.env || process.env;
  const trimmed = String(rawUrl || '').trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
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
  const host = normalizeHostnameForValidation(parsed.hostname);
  if (
    !host ||
    host === '169.254.169.254' ||
    host === '::ffff:169.254.169.254' ||
    host === '::ffff:a9fe:a9fe' ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host === 'metadata' ||
    host.endsWith('.internal')
  ) {
    const err = new Error(`${label} cannot target internal metadata addresses.`);
    err.status = 400;
    throw err;
  }

  // In production, require full SSRF validation (DNS resolution + all private/reserved/IPv6 ranges).
  // In local development, keep legitimate loopback services (Ollama/Local SD) working.
  if (env.NODE_ENV === 'production') {
    try {
      const validateFn = options.validateUrlImpl || validateAndResolveUrl;
      await validateFn(trimmed, options.dnsLookup ? { dnsLookup: options.dnsLookup } : undefined);
    } catch (ssrfErr) {
      const err = new Error(`${label} rejected: ${ssrfErr?.message || 'Unsafe destination URL.'}`);
      err.status = 400;
      throw err;
    }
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

    // In production, only the protected primary main admin may alter service URLs (full SSRF validation).
    // In local development, admins retain ability to configure local Ollama/Local SD endpoints.
    if (canEditCustomServiceUrls(req.user)) {
      if (typeof ollamaUrl === 'string' && ollamaUrl.trim()) {
        updates.ollamaUrl = await validateServiceUrl(ollamaUrl, 'Ollama URL');
      }
      if (typeof localSdUrl === 'string' && localSdUrl.trim()) {
        updates.localSdUrl = await validateServiceUrl(localSdUrl, 'Local SD URL');
      }
    } else if (
      process.env.NODE_ENV === 'production' &&
      ((typeof ollamaUrl === 'string' && ollamaUrl.trim()) ||
        (typeof localSdUrl === 'string' && localSdUrl.trim()))
    ) {
      return res.status(403).json({
        error: 'Only the primary main administrator can modify custom service URLs in production.',
      });
    }

    if (defaultModel !== undefined) {
      if (typeof defaultModel !== 'string') {
        return res.status(400).json({ error: 'defaultModel must be a string.' });
      }
      const cleanModel = defaultModel.trim();
      if (cleanModel.length > 120) {
        return res.status(400).json({ error: 'defaultModel must be 120 characters or fewer.' });
      }
      if (cleanModel) {
        updates.defaultModel = cleanModel;
      }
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
    let url = settings.ollamaUrl;
    const hasCustomUrl = typeof req.body?.ollamaUrl === 'string' && Boolean(req.body.ollamaUrl.trim());
    if (hasCustomUrl) {
      if (!canEditCustomServiceUrls(req.user)) {
        if (process.env.NODE_ENV === 'production') {
          return res.status(403).json({
            error: 'Only the primary main administrator can test custom Ollama URLs in production.',
          });
        }
      } else {
        url = await validateServiceUrl(req.body.ollamaUrl, 'Ollama URL');
      }
    } else if (process.env.NODE_ENV === 'production' && url) {
      // Revalidate DB-stored URL in production before issuing outbound health probe
      url = await validateServiceUrl(url, 'Ollama URL');
    }
    let model = settings.defaultModel;
    if (req.body?.defaultModel !== undefined) {
      if (typeof req.body.defaultModel !== 'string') {
        return res.status(400).json({ error: 'defaultModel must be a string.' });
      }
      const cleanModel = req.body.defaultModel.trim();
      if (cleanModel.length > 120) {
        return res.status(400).json({ error: 'defaultModel must be 120 characters or fewer.' });
      }
      if (cleanModel) model = cleanModel;
    }
    const result = await checkOllamaHealth(url, model, { bypassCache: true });
    res.json(result);
  } catch (err) {
    next(err);
  }
}
