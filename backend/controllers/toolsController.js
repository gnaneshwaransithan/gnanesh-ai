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

async function runAiWithFallback({ settings, messages, temperature = 0.2 }) {
  const model = resolveModelForProvider(null, settings.defaultModel);
  try {
    const text = await completeAIChat({
      ollamaUrl: settings.ollamaUrl,
      model,
      messages,
      temperature,
    });
    return { text, provider: getActiveProvider(), error: null };
  } catch (err) {
    if (getActiveProvider() === 'gemini' && isQuotaError(err)) {
      const fallbackModel = await resolveOllamaFallbackModel(
        settings.ollamaUrl,
        settings.defaultModel
      );
      if (fallbackModel) {
        const text = await completeOllamaChat({
          ollamaUrl: settings.ollamaUrl,
          model: fallbackModel,
          messages,
          temperature,
        });
        return { text, provider: `ollama (${fallbackModel})`, error: null };
      }
      return {
        text: '',
        provider: null,
        error: 'Gemini free-tier quota reached and local Ollama is unavailable.',
      };
    }
    throw err;
  }
}

export async function auditWebsite(req, res, next) {
  try {
    const rawUrl = String(req.body?.url || '').trim();
    const includeAi = req.body?.includeAi !== false;
    const maxPages = req.body?.maxPages;
    const maxDepth = req.body?.maxDepth;
    if (!rawUrl) {
      return res.status(400).json({ error: 'Website URL is required.' });
    }

    const audit = await runWebsiteAudit(rawUrl, { maxPages, maxDepth });
    let aiSuggestions = '';
    let aiNote = '';

    if (includeAi && audit.issues.length > 0) {
      try {
        const settings = await getAllSettings(req.user?.id || null);
        const topIssues = audit.issues
          .slice(0, 12)
          .map((i) => `- [${i.severity.toUpperCase()}] (${i.category}) on ${i.pageUrl} — ${i.title}: ${i.detail}`)
          .join('\n');

        const aiRes = await runAiWithFallback({
          settings,
          temperature: 0.2,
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

    return res.json({ audit, aiSuggestions, aiNote });
  } catch (err) {
    return res.status(422).json({ error: err.message || 'Website audit failed.' });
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
    const lowestOffer =
      comparison.offers?.find((o) => o.isLowestVerified) ||
      comparison.offers?.find((o) => o.currentPrice !== null) ||
      null;
    await syncTrackedProductCheck({
      userId: req.user?.id || 'local-guest',
      trackedId: req.body?.trackedId || null,
      productKey: comparison.productKey,
      lastCheckedAt: comparison.lastCheckedAt,
      lowestPrice: lowestOffer?.currentPrice ?? null,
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
    return res.status(422).json({ error: err.message || 'Product comparison failed.' });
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
