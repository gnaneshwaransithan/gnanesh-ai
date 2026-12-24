import crypto from 'node:crypto';
import { getAllSettings } from '../database/db.js';
import {
  completeAIChat,
  getActiveProvider,
  isQuotaError,
  resolveModelForProvider,
  resolveOllamaFallbackModel,
} from '../services/aiService.js';
import { completeOllamaChat } from '../services/ollamaService.js';
import {
  compareProductPrices,
  listTrackedProducts,
  syncTrackedProductCheck,
  trackProduct,
  untrackProduct,
} from '../services/productComparisonService.js';
import { runWebsiteAudit } from '../services/websiteAuditorService.js';

const OLLAMA_AUDIT_TIMEOUT_MS = 45000;

export function buildAuditAiSignal(parentSignal, timeoutMs = OLLAMA_AUDIT_TIMEOUT_MS) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!parentSignal) return { signal: timeoutSignal, timeoutSignal, cleanup: () => {} };
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([parentSignal, timeoutSignal]), timeoutSignal, cleanup: () => {} };
  }
  const combined = new AbortController();
  const cleanup = () => {
    parentSignal.removeEventListener('abort', onParentAbort);
    timeoutSignal.removeEventListener('abort', onTimeoutAbort);
  };
  const onParentAbort = () => {
    cleanup();
    combined.abort(parentSignal.reason);
  };
  const onTimeoutAbort = () => {
    cleanup();
    combined.abort(timeoutSignal.reason);
  };
  if (parentSignal.aborted) {
    combined.abort(parentSignal.reason);
    return { signal: combined.signal, timeoutSignal, cleanup };
  }
  if (timeoutSignal.aborted) {
    combined.abort(timeoutSignal.reason);
    return { signal: combined.signal, timeoutSignal, cleanup };
  }
  parentSignal.addEventListener('abort', onParentAbort, { once: true });
  timeoutSignal.addEventListener('abort', onTimeoutAbort, { once: true });
  return { signal: combined.signal, timeoutSignal, cleanup };
}

async function runAiWithFallback({ settings, messages, temperature = 0.2, signal }) {
  if (signal?.aborted) {
    const abortErr = new Error('Website audit cancelled.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  const model = resolveModelForProvider(null, settings.defaultModel);
  const { signal: primarySignal, cleanup: cleanupPrimary } = buildAuditAiSignal(signal, OLLAMA_AUDIT_TIMEOUT_MS);
  try {
    const text = await completeAIChat({
      ollamaUrl: settings.ollamaUrl,
      model,
      messages,
      temperature,
      signal: primarySignal,
    });
    return { text, provider: getActiveProvider(), error: null };
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') throw err;
    if (getActiveProvider() === 'gemini' && isQuotaError(err)) {
      const preferredLocal =
        typeof settings.defaultModel === 'string' && !/^gemini/i.test(settings.defaultModel.trim())
          ? settings.defaultModel
          : undefined;
      const fallbackModel = await resolveOllamaFallbackModel(
        settings.ollamaUrl,
        preferredLocal
      );
      if (fallbackModel) {
        const { signal: fallbackSignal, timeoutSignal, cleanup: cleanupFallback } = buildAuditAiSignal(
          signal,
          OLLAMA_AUDIT_TIMEOUT_MS
        );
        try {
          const text = await completeOllamaChat({
            ollamaUrl: settings.ollamaUrl,
            model: fallbackModel,
            messages,
            temperature,
            signal: fallbackSignal,
          });
          return { text, provider: `ollama (${fallbackModel})`, error: null };
        } catch (fbErr) {
          if (signal?.aborted) throw fbErr;
          if (timeoutSignal?.aborted || fbErr?.name === 'TimeoutError') {
            return {
              text: '',
              provider: null,
              error: 'Gemini free-tier quota reached and local Ollama fallback timed out.',
            };
          }
          throw fbErr;
        } finally {
          cleanupFallback();
        }
      }
      return {
        text: '',
        provider: null,
        error: 'Gemini free-tier quota reached and local Ollama is unavailable.',
      };
    }
    throw err;
  } finally {
    cleanupPrimary();
  }
}

const AUDIT_JOB_TTL_MS = 10 * 60 * 1000;
const AUDIT_JOB_CRAWL_BUDGET_MS = 90 * 1000;
const AUDIT_JOB_TOTAL_TIMEOUT_MS = 120 * 1000;
const MAX_ACTIVE_AUDIT_JOBS_PER_USER = 2;
const MAX_ACTIVE_AUDIT_JOBS_GLOBAL = 10;
const MAX_STORED_AUDIT_JOBS = 100;
const auditJobs = new Map();

function pruneAuditJobs(now = Date.now()) {
  for (const [id, job] of auditJobs.entries()) {
    if (job.status !== 'running' && now - job.updatedAt > AUDIT_JOB_TTL_MS) {
      auditJobs.delete(id);
    }
  }
  if (auditJobs.size > MAX_STORED_AUDIT_JOBS) {
    const finished = Array.from(auditJobs.entries())
      .filter(([, j]) => j.status !== 'running')
      .sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    for (const [id] of finished) {
      if (auditJobs.size <= MAX_STORED_AUDIT_JOBS) break;
      auditJobs.delete(id);
    }
  }
}

function normalizeAuditJobKey(userId, rawUrl, mode, maxPages, maxDepth, includeAi = true) {
  let cleanUrl = String(rawUrl || '').trim();
  try {
    const u = new URL(/^https?:\/\//i.test(cleanUrl) ? cleanUrl : `https://${cleanUrl}`);
    u.hash = '';
    cleanUrl = u.href.replace(/\/+$/, '');
  } catch {
    // keep rawUrl; validated below
  }
  const safeMode = mode === 'page' || mode === 'site' ? mode : 'auto';
  const safeMax = safeMode === 'page' ? 1 : Math.max(1, Math.min(25, Number(maxPages) || 20));
  const safeDepth = safeMode === 'page' ? 0 : Math.max(0, Math.min(5, Number(maxDepth) || 2));
  const aiFlag = includeAi ? 'ai1' : 'ai0';
  return `${userId}:${safeMode}:${safeMax}:${safeDepth}:${aiFlag}:${cleanUrl.toLowerCase()}`;
}

function validateAuditStartUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (
    (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) && !/^https?:\/\//i.test(trimmed)) ||
    /^(javascript|data|vbscript|file|ftp|mailto|tel):/i.test(trimmed)
  ) {
    return { ok: false, error: 'Only http:// and https:// URLs are supported.' };
  }
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, error: 'Please enter a valid website URL (e.g. https://example.com).' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only http:// and https:// URLs are supported.' };
  }
  return { ok: true, normalizedUrl: parsed.href };
}

async function executeWebsiteAuditWithAi({ userId, rawUrl, includeAi, maxPages, maxDepth, mode, signal, onProgress }) {
  const audit = await runWebsiteAudit(
    rawUrl,
    { maxPages, maxDepth, mode, deadlineMs: AUDIT_JOB_CRAWL_BUDGET_MS, onProgress },
    signal
  );
  let aiSuggestions = '';
  let aiNote = '';

  if (includeAi && audit.issues.length > 0 && !signal?.aborted) {
    onProgress?.({
      phase: 'ai',
      crawledCount: audit.pages.length,
      maxPages: audit.crawlSummary?.maxPages || 1,
      discoveredCount: audit.crawlSummary?.discoveredCount || audit.pages.length,
      message: 'Generating AI fix recommendations…',
    });
    try {
      const settings = await getAllSettings(userId || null);
      const topIssues = audit.issues
        .slice(0, 12)
        .map((i) => `- [${i.severity.toUpperCase()}] (${i.category}) on ${i.pageUrl} — ${i.title}: ${i.detail}`)
        .join('\n');

      const aiRes = await runAiWithFallback({
        settings,
        temperature: 0.2,
        signal,
        messages: [
          {
            role: 'system',
            content:
              'You are a senior web performance, SEO, and accessibility engineer. Provide concise, page-specific fixes based strictly on the reported audit findings. Never invent unverified issues.',
          },
          {
            role: 'user',
            content: `Audit Mode: ${audit.mode === 'site' ? `Website-wide (${audit.pages.length} pages crawled)` : 'Single page'}\nStart URL: ${audit.url}\nScores: Overall ${audit.scores.overall}/100, SEO ${audit.scores.seo}, Accessibility ${audit.scores.accessibility}, Mobile ${audit.scores.mobile}, Performance ${audit.scores.performance}.\n\nDetected issues:\n${topIssues}\n\nProvide prioritized, page-specific fixes with short HTML/CSS examples.`,
          },
        ],
      });
      aiSuggestions = aiRes.text;
      if (aiRes.error) aiNote = aiRes.error;
    } catch (aiErr) {
      aiNote = aiErr.message;
    }
  }

  return { audit, aiSuggestions, aiNote };
}

export async function startWebsiteAuditJob(req, res) {
  pruneAuditJobs();
  const rawUrl = String(req.body?.url || '').trim();
  if (!rawUrl) {
    return res.status(400).json({ error: 'Website URL is required.' });
  }
  const urlCheck = validateAuditStartUrl(rawUrl);
  if (!urlCheck.ok) {
    return res.status(400).json({ error: urlCheck.error });
  }
  const includeAi = req.body?.includeAi !== false;
  const maxPages = req.body?.maxPages;
  const maxDepth = req.body?.maxDepth;
  const mode = req.body?.mode === 'page' || req.body?.mode === 'site' ? req.body.mode : undefined;
  const userId = String(req.user?.id || '');
  const dedupeKey = normalizeAuditJobKey(userId, urlCheck.normalizedUrl, mode, maxPages, maxDepth, includeAi);

  for (const existing of auditJobs.values()) {
    if (existing.userId === userId && existing.dedupeKey === dedupeKey && existing.status === 'running') {
      return res.status(202).json({
        jobId: existing.id,
        status: existing.status,
        progress: existing.progress,
        deduplicated: true,
      });
    }
  }

  let userActive = 0;
  let globalActive = 0;
  for (const existing of auditJobs.values()) {
    if (existing.status === 'running') {
      globalActive += 1;
      if (existing.userId === userId) userActive += 1;
    }
  }
  if (userActive >= MAX_ACTIVE_AUDIT_JOBS_PER_USER) {
    return res.status(429).json({
      error: 'You already have 2 website audits running. Please wait for one to finish.',
    });
  }
  if (globalActive >= MAX_ACTIVE_AUDIT_JOBS_GLOBAL) {
    return res.status(503).json({
      error: 'Website Auditor is currently busy. Please try again shortly.',
    });
  }

  const jobId = `audit_${crypto.randomUUID()}`;
  const controller = new AbortController();
  const job = {
    id: jobId,
    userId,
    dedupeKey,
    status: 'running',
    progress: {
      phase: 'queued',
      crawledCount: 0,
      maxPages: mode === 'page' ? 1 : Math.max(1, Math.min(25, Number(maxPages) || 20)),
      discoveredCount: 1,
      message: 'Starting audit…',
    },
    result: null,
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  auditJobs.set(jobId, job);

  const timeoutTimer = setTimeout(() => {
    if (job.status === 'running') {
      controller.abort();
    }
  }, AUDIT_JOB_TOTAL_TIMEOUT_MS);
  if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();

  executeWebsiteAuditWithAi({
    userId,
    rawUrl: urlCheck.normalizedUrl,
    includeAi,
    maxPages,
    maxDepth,
    mode,
    signal: controller.signal,
    onProgress: (progress) => {
      job.progress = progress;
      job.updatedAt = Date.now();
    },
  })
    .then((result) => {
      job.status = 'completed';
      job.result = result;
      job.progress = {
        ...job.progress,
        phase: 'completed',
        crawledCount: result.audit?.pages?.length || job.progress.crawledCount,
        message: 'Audit completed.',
      };
      job.updatedAt = Date.now();
    })
    .catch((err) => {
      job.status = 'failed';
      job.error = controller.signal.aborted
        ? 'Website audit timed out before the starting page could respond.'
        : err?.message || 'Website audit failed.';
      job.progress = {
        ...job.progress,
        phase: 'failed',
        message: job.error,
      };
      job.updatedAt = Date.now();
    })
    .finally(() => {
      clearTimeout(timeoutTimer);
      pruneAuditJobs();
    });

  return res.status(202).json({
    jobId: job.id,
    status: job.status,
    progress: job.progress,
    deduplicated: false,
  });
}

export async function getWebsiteAuditJobStatus(req, res) {
  pruneAuditJobs();
  const jobId = String(req.params?.jobId || '').trim();
  const userId = String(req.user?.id || '');
  const job = auditJobs.get(jobId);
  if (!job || job.userId !== userId) {
    return res.status(404).json({
      error: 'Audit job not found or expired. Please run the audit again.',
      code: 'AUDIT_JOB_NOT_FOUND',
    });
  }
  return res.json({
    jobId: job.id,
    status: job.status,
    progress: job.progress,
    result: job.status === 'completed' ? job.result : null,
    error: job.status === 'failed' ? job.error : null,
  });
}

export async function auditWebsite(req, res, next) {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onClose);
  try {
    const rawUrl = String(req.body?.url || '').trim();
    const includeAi = req.body?.includeAi !== false;
    const maxPages = req.body?.maxPages;
    const maxDepth = req.body?.maxDepth;
    const mode = req.body?.mode === 'page' || req.body?.mode === 'site' ? req.body.mode : undefined;
    if (!rawUrl) {
      return res.status(400).json({ error: 'Website URL is required.' });
    }
    const urlCheck = validateAuditStartUrl(rawUrl);
    if (!urlCheck.ok) {
      return res.status(400).json({ error: urlCheck.error });
    }

    const result = await executeWebsiteAuditWithAi({
      userId: req.user?.id || null,
      rawUrl: urlCheck.normalizedUrl,
      includeAi,
      maxPages,
      maxDepth,
      mode,
      signal: controller.signal,
    });
    if (res.writableEnded) return undefined;
    return res.json(result);
  } catch (err) {
    if (res.writableEnded) return undefined;
    return res.status(422).json({ error: err.message || 'Website audit failed.' });
  } finally {
    res.removeListener('close', onClose);
  }
}

const WRITING_TASKS = {
  translate: 'Translate the text accurately into the target language while preserving meaning.',
  grammar: 'Fix all grammar, spelling, punctuation, and clarity issues while keeping the original intent.',
  email: 'Draft a clear, well-structured email with a Subject line, greeting, body, and sign-off.',
  letter: 'Draft a complete, well-formatted message or letter.',
  rewrite: 'Rewrite the text in the requested tone and style without changing key facts.',
  summarize: 'Summarize the text into concise key points and a short overview.',
  expand: 'Expand the text with clear supporting details and smooth transitions.',
  shorten: 'Shorten the text to be concise and direct while keeping essential points.',
};

export async function assistWriting(req, res, next) {
  try {
    const text = String(req.body?.text || '').trim();
    const task = String(req.body?.task || 'rewrite').toLowerCase();
    const tone = String(req.body?.tone || 'professional').toLowerCase();
    const targetLanguage = String(req.body?.targetLanguage || 'English').trim();

    if (!text) {
      return res.status(400).json({ error: 'Input text is required.' });
    }
    if (text.length > 20000) {
      return res.status(400).json({ error: 'Input text exceeds the 20,000 character limit.' });
    }

    const instruction = WRITING_TASKS[task] || WRITING_TASKS.rewrite;
    const settings = await getAllSettings(req.user?.id || null);

    const aiRes = await runAiWithFallback({
      settings,
      temperature: 0.3,
      messages: [
        {
          role: 'system',
          content:
            'You are Gnanesh AI Language & Writing Assistant. Return only the improved/generated writing output cleanly without unnecessary preamble.',
        },
        {
          role: 'user',
          content: `Task: ${instruction}\nTone/Style: ${tone}\nOutput Language: ${targetLanguage}\n\nInput Text:\n${text}`,
        },
      ],
    });

    if (!aiRes.text && aiRes.error) {
      return res.status(429).json({ error: aiRes.error });
    }

    return res.json({ result: aiRes.text, provider: aiRes.provider });
  } catch (err) {
    return next(err);
  }
}

export async function compareProducts(req, res) {
  try {
    const query = String(req.body?.query || '').trim();
    if (!query) {
      return res.status(400).json({ error: 'Product name, brand, or URL is required.' });
    }
    if (query.length > 2000) {
      return res.status(400).json({ error: 'Query is too long (max 2000 characters).' });
    }

    const comparison = await compareProductPrices(query);
    const lowestOffer = comparison.offersCurrencyUniform
      ? comparison.offers?.find((o) => o.isLowestVerified) || null
      : null;
    await syncTrackedProductCheck({
      userId: req.user?.id || 'local-guest',
      trackedId: req.body?.trackedId || null,
      productKey: comparison.productKey,
      lastCheckedAt: comparison.lastCheckedAt,
      lowestPrice: lowestOffer?.currentPrice ?? null,
      currency: lowestOffer?.currency ?? null,
    });
    let aiSummary = '';
    if (req.body?.includeAi !== false && comparison.offers.length > 0) {
      try {
        const settings = await getAllSettings(req.user?.id || null);
        const verifiedLines = comparison.offers
          .map(
            (o) =>
              `- ${o.retailer}: ${o.currentPrice !== null ? `${o.currency || ''} ${o.currentPrice}` : 'Price unverified'}${o.originalPrice ? ` (Original: ${o.currency || ''} ${o.originalPrice})` : ''} | ${o.availability || 'Availability unverified'}`
          )
          .join('\n');
        const aiRes = await runAiWithFallback({
          settings,
          temperature: 0.2,
          messages: [
            {
              role: 'system',
              content:
                'Summarize only the verified product offers provided. NEVER estimate, invent, or guess missing prices, discounts, or specifications.',
            },
            {
              role: 'user',
              content: `Product: ${comparison.product?.title || comparison.query}\nVerified Offers:\n${verifiedLines}`,
            },
          ],
        });
        aiSummary = aiRes.text || '';
      } catch {
        // ignore AI summary error; verified comparison still returned
      }
    }
    return res.json({ comparison, aiSummary });
  } catch (err) {
    const status = err?.status === 400 ? 400 : 422;
    return res.status(status).json({ error: err.message || 'Product comparison failed.' });
  }
}

export async function trackProductHandler(req, res) {
  try {
    const userId = req.user?.id || 'local-guest';
    const {
      productKey,
      productTitle,
      brand,
      model,
      variant,
      image,
      productUrl,
      currentPrice,
      currency,
      targetPrice,
      retailer,
    } = req.body || {};

    if (!productKey || !productTitle) {
      return res.status(400).json({ error: 'productKey and productTitle are required.' });
    }

    const tracked = await trackProduct({
      userId,
      productKey,
      productTitle,
      brand,
      model,
      variant,
      image,
      productUrl,
      currentPrice,
      currency,
      targetPrice,
      retailer,
    });
    return res.json({ tracked });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Could not track product.' });
  }
}

export async function listTrackedProductsHandler(req, res) {
  try {
    const userId = req.user?.id || 'local-guest';
    const items = await listTrackedProducts(userId);
    return res.json({ items });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Could not load tracked products.' });
  }
}

export async function untrackProductHandler(req, res) {
  try {
    const userId = req.user?.id || 'local-guest';
    const id = String(req.params?.id || '').trim();
    if (!id) return res.status(400).json({ error: 'Tracked product ID is required.' });
    const result = await untrackProduct(id, userId);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Could not remove tracked product.' });
  }
}
