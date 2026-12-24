import crypto from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import {
  completeAIChat,
  getActiveProvider,
  isQuotaError,
  resolveModelForProvider,
  resolveOllamaFallbackModel,
} from './aiService.js';
import { completeOllamaChat } from './ollamaService.js';
import { detectDocumentCategory, getDesignProfile } from './documentDesignEngine.js';
import { SUPPORTED_DIAGRAM_TYPES, renderDiagramSvg } from './diagramRendererService.js';
import {
  buildDocumentHtml,
  fetchAllowedWikiResource,
  findChromeExecutable,
  measurePdfPageOccupancy,
  renderHtmlToPdfWithChrome,
} from './documentHtmlRenderer.js';

function repairJsonStringLiterals(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      out += ch;
      continue;
    }
    if (inString) {
      if (ch === '\n') {
        out += '\\n';
        continue;
      }
      if (ch === '\r') continue;
      if (ch === '\t') {
        out += '\\t';
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function sanitizeJson(raw = '') {
  const str = String(raw || '').trim();
  const fenced = str.match(/```(?:json)?\s*\n([\s\S]*?)```/i);
  const base = fenced ? fenced[1].trim() : str;
  const firstBrace = base.indexOf('{');
  const lastBrace = base.lastIndexOf('}');
  const candidate =
    firstBrace !== -1 && lastBrace > firstBrace ? base.slice(firstBrace, lastBrace + 1) : base;

  try {
    return JSON.parse(candidate);
  } catch {
    const repaired = repairJsonStringLiterals(candidate).replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(repaired);
  }
}

/**
 * Compute a bounded output token budget for outline calls that leaves headroom for
 * Gemini thinking tokens (~700-1500) plus per-section JSON structure.
 */
export function computeOutlineMaxTokens(expectedSections = 0) {
  const count = Math.max(0, Number(expectedSections) || 0);
  return Math.min(8192, Math.max(4096, 2048 + count * 320));
}

function isTruncatedFinishReason(reason) {
  const r = String(reason || '').toUpperCase();
  return r === 'MAX_TOKENS' || r === 'LENGTH';
}

function sanitizeDiagnosticReason(err) {
  return String(err?.message || 'Invalid JSON')
    .replace(/[\r\n]+/g, ' ')
    .replace(/https?:\/\/\S+/gi, '[url]')
    .slice(0, 140)
    .trim();
}

function buildOutlineFailureError({ label, res, parseErr }) {
  const provider = String(res?.provider || 'unknown');
  const model = String(res?.model || 'unknown');
  const finishReason = res?.finishReason || null;
  if (isTruncatedFinishReason(finishReason)) {
    const err = new Error(
      `${label} was truncated because the AI reached its output token limit (${provider}/${model}). Please retry with fewer sections or increase the budget.`
    );
    err.status = 502;
    err.code = 'OUTLINE_TRUNCATED';
    err.finishReason = finishReason;
    return err;
  }
  const err = new Error(
    `Failed to parse ${label.toLowerCase()} JSON from AI response (${provider}/${model}: ${sanitizeDiagnosticReason(parseErr)}). Please try again.`
  );
  err.status = 502;
  err.code = 'OUTLINE_INVALID_JSON';
  err.finishReason = finishReason;
  return err;
}

async function callOutlineJsonWithRetry({
  label,
  invokeAi,
  baseParams,
  instructionsText,
}) {
  const firstRes = await invokeAi({
    ...baseParams,
    jsonMode: true,
  });

  let firstParseErr = null;
  try {
    const parsed = sanitizeJson(firstRes.text);
    if (!isTruncatedFinishReason(firstRes.finishReason)) {
      return { parsed, res: firstRes, retried: false };
    }
    firstParseErr = new Error('Output ended with MAX_TOKENS');
  } catch (err) {
    firstParseErr = err;
  }

  // Exactly one controlled retry with strict JSON-only repair instruction and boosted token budget
  const retryMaxTokens = Math.min(8192, Math.max((baseParams.maxTokens || 4096) + 1536, 6144));
  const truncatedFirst = isTruncatedFinishReason(firstRes.finishReason);
  const repairNote = truncatedFirst
    ? 'IMPORTANT: Your previous outline was truncated before completing the JSON. Return a concise, COMPLETE, strictly valid RFC 8259 JSON object containing ALL requested sections with shorter purpose/keyPoint phrases so it finishes cleanly.'
    : 'IMPORTANT: Your previous response was not valid JSON. Return ONLY a COMPLETE, strictly valid RFC 8259 JSON object with properly escaped quotes and no trailing commas or markdown fences.';

  const retryMessages = [
    ...(baseParams.messages || []).slice(0, -1),
    {
      role: 'user',
      content: `${instructionsText}\n\n${repairNote}`,
    },
  ];

  // Provider errors during retry propagate directly instead of being masked as JSON parse errors
  const retryRes = await invokeAi({
    ...baseParams,
    temperature: 0.15,
    maxTokens: retryMaxTokens,
    jsonMode: true,
    messages: retryMessages,
  });

  try {
    if (isTruncatedFinishReason(retryRes.finishReason)) {
      throw buildOutlineFailureError({
        label,
        res: retryRes,
        parseErr: new Error('Retry output stopped at max token limit before completing JSON.'),
      });
    }
    const parsed = sanitizeJson(retryRes.text);
    return { parsed, res: retryRes, retried: true };
  } catch (retryParseErr) {
    throw buildOutlineFailureError({
      label,
      res: retryRes,
      parseErr: retryParseErr || firstParseErr,
    });
  }
}

export const DOCUMENT_STUDIO_AI_TIMEOUT_MS = 90000;
export const SECTION_GENERATION_CONCURRENCY = 3;
export const SECTION_BATCH_SIZE = 3;

const DIAGRAM_SCHEMAS = {
  cycle: 'cycle: { "type": "cycle", "title": "...", "center": "...", "stages": [{ "step": "1", "label": "Stage", "detail": "..." }] }',
  roadmap: 'roadmap: { "type": "roadmap", "title": "...", "stages": [{ "phase": "...", "title": "...", "items": ["..."] }] }',
  mindmap: 'mindmap: { "type": "mindmap", "title": "...", "center": "...", "branches": [{ "label": "...", "children": ["..."] }] }',
  flowchart: 'flowchart: { "type": "flowchart", "title": "...", "nodes": [{ "id": "1", "label": "...", "type": "start|process|decision|end" }], "edges": [{ "from": "1", "to": "2", "label": "" }] }',
  architecture: 'architecture: { "type": "architecture", "title": "...", "layers": [{ "name": "...", "components": ["..."] }] }',
  timeline: 'timeline: { "type": "timeline", "title": "...", "events": [{ "date": "...", "title": "...", "description": "..." }] }',
  hierarchy: 'hierarchy: { "type": "hierarchy", "title": "...", "root": { "label": "...", "children": [{ "label": "...", "children": ["..."] }] } }',
  comparison: 'comparison: { "type": "comparison", "title": "...", "columns": ["A", "B"], "rows": [{ "feature": "...", "values": ["...", "..."] }] }',
  bar_chart: 'bar_chart: { "type": "bar_chart", "title": "...", "unit": "", "bars": [{ "label": "...", "value": 42 }] }',
  pie_chart: 'pie_chart: { "type": "pie_chart", "title": "...", "slices": [{ "label": "...", "value": 60 }] }',
  infographic: 'infographic: { "type": "infographic", "title": "...", "cards": [{ "metric": "...", "label": "...", "detail": "..." }] }',
};

/**
 * Execute async workers over items with a strict concurrency cap while preserving order
 * and stopping new work immediately when signal is aborted.
 */
export async function runWithBoundedConcurrency(items, concurrency = SECTION_GENERATION_CONCURRENCY, worker, signal) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, list.length));
  const results = new Array(list.length);
  let nextIdx = 0;

  const runWorker = async () => {
    while (true) {
      if (signal?.aborted) {
        const cancelErr = new Error('Document generation was cancelled.');
        cancelErr.name = 'AbortError';
        throw cancelErr;
      }
      const currentIdx = nextIdx;
      if (currentIdx >= list.length) return;
      nextIdx += 1;
      results[currentIdx] = await worker(list[currentIdx], currentIdx);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

export function isTimeoutError(err) {
  if (!err || err.name === 'AbortError') return false;
  return (
    err.name === 'TimeoutError' ||
    /aborted due to timeout|request timed out|ETIMEDOUT/i.test(String(err.message || ''))
  );
}

function sanitizeStageLabel(stageLabel) {
  return String(stageLabel || 'document generation')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 80)
    .trim();
}

function buildSanitizedTimeoutError({ stageLabel, provider, model }) {
  const safeStage = sanitizeStageLabel(stageLabel);
  const safeProvider = String(provider || 'unknown');
  const safeModel = String(model || 'unknown');
  const err = new Error(
    `AI request timed out during ${safeStage} (${safeProvider}/${safeModel}). Please try again.`
  );
  err.status = 504;
  err.code = 'DOCUMENT_AI_TIMEOUT';
  return err;
}

/**
 * Call active AI provider (Gemini or Ollama) with:
 * - Bounded 90s per-call timeout for Document Studio
 * - Exactly 1 controlled retry for transient TimeoutError when the user has not cancelled
 * - Safe fallback to local Ollama ONLY when Gemini returns a 429 quota error
 */
export async function callAiWithFallback({
  settings = {},
  requestedModel,
  messages,
  temperature = 0.3,
  maxTokens = 2048,
  jsonMode = false,
  timeoutMs = DOCUMENT_STUDIO_AI_TIMEOUT_MS,
  stageLabel = 'document generation',
  signal,
  _completeAiFn = completeAIChat,
  _completeOllamaFn = completeOllamaChat,
  _resolveFallbackFn = resolveOllamaFallbackModel,
  _getProviderFn = getActiveProvider,
}) {
  if (signal?.aborted) {
    const err = new Error('Document generation was cancelled.');
    err.name = 'AbortError';
    throw err;
  }

  const boundedTimeoutMs = Math.min(
    120000,
    Math.max(1000, Number(timeoutMs) || DOCUMENT_STUDIO_AI_TIMEOUT_MS)
  );
  const activeProvider = _getProviderFn();
  const model = resolveModelForProvider(requestedModel, settings.defaultModel);

  const attemptPrimary = async () => {
    let capturedMeta = null;
    const text = await _completeAiFn({
      ollamaUrl: settings.ollamaUrl,
      model,
      messages,
      temperature,
      maxTokens,
      jsonMode,
      timeoutMs: boundedTimeoutMs,
      onMeta: (meta) => {
        capturedMeta = meta;
      },
      signal,
    });
    return {
      text,
      provider: activeProvider,
      model,
      finishReason: capturedMeta?.finishReason || null,
      usageMetadata: capturedMeta?.usageMetadata || null,
    };
  };

  let lastTimeoutErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (signal?.aborted) {
      const cancelErr = new Error('Document generation was cancelled.');
      cancelErr.name = 'AbortError';
      throw cancelErr;
    }

    try {
      return await attemptPrimary();
    } catch (err) {
      if (err.name === 'AbortError' || signal?.aborted) throw err;

      if (isTimeoutError(err)) {
        lastTimeoutErr = err;
        if (attempt === 0) {
          // Exactly one controlled retry on transient timeout when user has not cancelled
          continue;
        }
        throw buildSanitizedTimeoutError({
          stageLabel,
          provider: activeProvider,
          model,
        });
      }

      if (isQuotaError(err) && activeProvider === 'gemini') {
        const preferredOllamaModel =
          typeof settings.defaultModel === 'string' && !/^gemini/i.test(settings.defaultModel.trim())
            ? settings.defaultModel
            : undefined;
        const fallbackModel = await _resolveFallbackFn(
          settings.ollamaUrl,
          preferredOllamaModel
        );
        if (fallbackModel) {
          const timeoutSignal = AbortSignal.timeout(boundedTimeoutMs);
          let cleanupFallbackSignal = () => {};
          let fallbackSignal = timeoutSignal;
          if (signal) {
            if (typeof AbortSignal.any === 'function') {
              fallbackSignal = AbortSignal.any([signal, timeoutSignal]);
            } else {
              const combined = new AbortController();
              const onParent = () => {
                cleanupFallbackSignal();
                combined.abort(signal.reason);
              };
              const onTimeout = () => {
                cleanupFallbackSignal();
                combined.abort(timeoutSignal.reason);
              };
              cleanupFallbackSignal = () => {
                signal.removeEventListener('abort', onParent);
                timeoutSignal.removeEventListener('abort', onTimeout);
              };
              if (signal.aborted) combined.abort(signal.reason);
              else if (timeoutSignal.aborted) combined.abort(timeoutSignal.reason);
              else {
                signal.addEventListener('abort', onParent, { once: true });
                timeoutSignal.addEventListener('abort', onTimeout, { once: true });
              }
              fallbackSignal = combined.signal;
            }
          }
          let capturedMeta = null;
          let text;
          try {
            text = await _completeOllamaFn({
              ollamaUrl: settings.ollamaUrl,
              model: fallbackModel,
              messages,
              temperature,
              maxTokens,
              jsonMode,
              onMeta: (meta) => {
                capturedMeta = meta;
              },
              signal: fallbackSignal,
            });
          } catch (fbErr) {
            if (signal?.aborted) throw fbErr;
            if (timeoutSignal.aborted || isTimeoutError(fbErr)) {
              throw buildSanitizedTimeoutError({
                stageLabel,
                provider: 'ollama-fallback',
                model: fallbackModel,
              });
            }
            throw fbErr;
          } finally {
            cleanupFallbackSignal();
          }
          return {
            text,
            provider: 'ollama-fallback',
            model: fallbackModel,
            finishReason: capturedMeta?.finishReason || null,
            usageMetadata: capturedMeta?.usageMetadata || null,
          };
        }
        const quotaErr = new Error(
          'Gemini free-tier quota is exhausted and no local Ollama model is available.'
        );
        quotaErr.status = 429;
        throw quotaErr;
      }

      throw err;
    }
  }

  throw buildSanitizedTimeoutError({
    stageLabel,
    provider: activeProvider,
    model,
    cause: lastTimeoutErr,
  });
}

function countWordsInSection(sec) {
  const parts = [
    sec.heading || '',
    ...(sec.paragraphs || []),
    ...(sec.bullets || []),
    sec.callout?.title || '',
    sec.callout?.text || '',
  ];
  return parts
    .join(' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

const DETAIL_LEVEL_CONFIG = {
  brief: { wordsPerPage: 260, maxWordsPerSection: 260, paragraphsPerSection: '2-3', maxTokens: 2048, sectionFactor: 0.9 },
  concise: { wordsPerPage: 260, maxWordsPerSection: 260, paragraphsPerSection: '2-3', maxTokens: 2048, sectionFactor: 0.9 },
  standard: { wordsPerPage: 310, maxWordsPerSection: 360, paragraphsPerSection: '3-4', maxTokens: 3072, sectionFactor: 1.0 },
  detailed: { wordsPerPage: 360, maxWordsPerSection: 480, paragraphsPerSection: '4-5', maxTokens: 4096, sectionFactor: 1.1 },
  comprehensive: { wordsPerPage: 410, maxWordsPerSection: 580, paragraphsPerSection: '4-6', maxTokens: 4096, sectionFactor: 1.25 },
};

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'about', 'over', 'under',
  'your', 'their', 'our', 'all', 'are', 'was', 'were', 'have', 'has', 'had', 'will', 'can',
  'section', 'sections', 'chapter', 'chapters', 'heading', 'headings', 'topic', 'topics',
  'overview', 'part', 'page', 'pages', 'include', 'including', 'cover', 'covering',
]);

const INSTRUCTION_NOISE_RE = /^(?:create|write|generate|make|build|design|keep|ensure|use|avoid|must|maximum|max|limit|strictly|output|return|export|download|format|style|tone|language|english|tamil|tanglish|pdf|docx|word|document|report|guide|professional|detailed|brief|standard|comprehensive|\d+\s*pages?)\b/i;

const CONCLUSION_HEADING_RE = /\b(conclusion|concluding|final\s+thoughts|key\s+takeaways|wrap[\s-]?up|closing\s+(?:remarks|thoughts|summary)|executive\s+conclusion|summary\s+and\s+conclusion)\b|முடிவுரை|தொகுப்புரை/i;

const CUSTOM_ENDING_RE = /\b(?:no\s+conclusion|without\s+(?:a\s+)?conclusion|skip\s+(?:the\s+)?conclusion|omit\s+(?:the\s+)?conclusion|do\s+not\s+(?:include|add)\s+(?:a\s+)?conclusion|don['’]t\s+(?:include|add)\s+(?:a\s+)?conclusion|end\s+(?:with|directly\s+with)\s+(?:references|appendix|glossary|faq|q&a|bibliography|credits|acknowledgements|resources|next\s+steps))\b/i;

function getDetailConfig(detailLevel = 'detailed') {
  return DETAIL_LEVEL_CONFIG[String(detailLevel || 'detailed').toLowerCase()] || DETAIL_LEVEL_CONFIG.detailed;
}

function normalizeTextTokens(str = '') {
  return String(str || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && !STOPWORDS.has(tok));
}

function normalizePhrase(str = '') {
  return String(str || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Return true only if the user explicitly requested omitting Conclusion or using a different ending.
 */
export function hasCustomEndingRequest(instructions = '') {
  return CUSTOM_ENDING_RE.test(String(instructions || ''));
}

const GENERIC_HEADING_TOKENS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'about', 'over', 'under',
  'your', 'their', 'our', 'all', 'are', 'was', 'were', 'have', 'has', 'had', 'will', 'can',
  'section', 'sections', 'chapter', 'chapters', 'heading', 'headings', 'topic', 'topics',
  'part', 'page', 'pages', 'include', 'including', 'cover', 'covering', 'to', 'of', 'in', 'on',
]);

const PLACEHOLDER_LINE_PATTERNS = [
  /^(?:concise|brief|detailed|substantive|short|clear|informative|comprehensive)\s+(?:substantive\s+)?(?:paragraph|explanation|overview|summary|description|bullet|key\s+point|takeaway|insight)\b.*\b(?:explaining|describing|covering|discussing|outlining|summarizing|for\s+continuity|goes\s+here|here)\b/i,
  /^(?:paragraph|bullet|point|key\s+point|section|heading|summary|caption|explanation|callout\s+title)\s*\d*\s*(?:\.\.\.|…|:)?$/i,
  /^(?:optional\s+(?:table|code|callout|diagram)|figure\s+caption\s+explaining|write\s+section|insert\s+|todo\b|tbd\b|placeholder\b|lorem\s+ipsum)/i,
  /^\[\s*(?:insert|add|your|topic|title|heading|date|placeholder|summary|content)[^\]]*\]$/i,
  /^1(?:-2)?\s+sentence\s+summary\s+for\s+continuity$/i,
  /^concise\s+key\s+(?:insight|point)$/i,
  /^diagram\s+title(?:\s*\([^)]*\))?$/i,
  /^explain\s+(?:directly\s+)?how\s+(?:the|this)\s+diagram\b/i,
  /^write\s+(?:real\s+factual|a\s+specific|1\s+direct)\b/i,
  /^as\s+an\s+ai(?:\s+language\s+model)?[,.]/i,
];

/**
 * Strip leading numeric/label prefixes like "1. ", "2) ", "Section 3: " from headings
 * to avoid double-numbering ("1. 1. Intro") and improve duplicate detection.
 */
export function stripLeadingSectionNumber(heading = '') {
  return String(heading || '')
    .trim()
    .replace(/^(?:(?:section|chapter|part)\s*\d+\s*[:.\-–—]\s*|\d+(?:\.\d+)*\s*[.):\-–—]\s+)/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Strip duplicate leading "Figure N:" / "Figure:" prefixes from diagram captions.
 */
export function stripLeadingFigureLabel(caption = '') {
  let clean = String(caption || '').trim();
  while (/^figure(?:\s*\d+)?\s*[:.\-–—]\s*/i.test(clean)) {
    clean = clean.replace(/^figure(?:\s*\d+)?\s*[:.\-–—]\s*/i, '').trim();
  }
  return clean;
}

/**
 * Detect internal AI prompt echoes, template text, and placeholder sentences.
 */
export function isPlaceholderText(text = '') {
  const s = String(text || '').trim();
  if (!s) return true;
  if (/^(-+|n\/?a|none|null|undefined|tbd|unknown|\?)$/i.test(s)) return true;
  return PLACEHOLDER_LINE_PATTERNS.some((re) => re.test(s));
}

function getHeadingSignatureTokens(heading = '') {
  const stripped = stripLeadingSectionNumber(heading);
  return stripped
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && !GENERIC_HEADING_TOKENS.has(tok));
}

/**
 * Generic semantic duplicate heading detector.
 * Catches exact matches, Conclusion duplicates, and high-overlap framing duplicates
 * (e.g., "Introduction to Full Stack Development" vs "Introduction to Full Stack Web Development")
 * without collapsing distinct topics (e.g., "Authentication" vs "Authorization").
 */
export function areHeadingsSemanticallyDuplicate(a = '', b = '') {
  const cleanA = stripLeadingSectionNumber(a);
  const cleanB = stripLeadingSectionNumber(b);
  const normA = normalizePhrase(cleanA);
  const normB = normalizePhrase(cleanB);
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  // Standalone/variant Conclusion headings map to one single final Conclusion
  if (CONCLUSION_HEADING_RE.test(cleanA) && CONCLUSION_HEADING_RE.test(cleanB)) {
    return true;
  }

  const tokensA = getHeadingSignatureTokens(cleanA);
  const tokensB = getHeadingSignatureTokens(cleanB);
  if (tokensA.length === 0 || tokensB.length === 0) return false;

  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let shared = 0;
  for (const t of setA) {
    if (setB.has(t)) shared += 1;
  }
  const minSize = Math.min(setA.size, setB.size);
  const maxSize = Math.max(setA.size, setB.size);
  const unionSize = setA.size + setB.size - shared;
  const jaccard = unionSize > 0 ? shared / unionSize : 0;

  if (minSize >= 2 && jaccard >= 0.75) return true;
  // All core tokens match with at most 1 extra qualifier word (e.g., "... Development" vs "... Web Development")
  if (minSize >= 3 && shared === minSize && maxSize <= minSize + 1) return true;

  // Two intro headings where one is just "Introduction" and the other introduces the doc topic
  if (
    /^introduction\b/i.test(cleanA) &&
    /^introduction\b/i.test(cleanB) &&
    (minSize === 1 || (minSize >= 2 && shared / minSize >= 0.75))
  ) {
    return true;
  }

  return false;
}

const INSTRUCTION_HEADING_PATTERNS = [
  /^(?:include|add|insert|show|use|embed|place|display|put|attach)\s+(?:relevant\s+)?(?:charts?|graphs?|diagrams?|images?|illustrations?|visuals?|tables?|icons?|photos?|pictures?|cover|toc|table\s+of\s+contents|assumptions?|captions?|footnotes?|references?|callouts?|examples?|page\s+numbers?)\b/i,
  /^(?:create|design|make|build|generate|write|craft)\s+(?:a|an|the)?\s*(?:attractive|professional|modern|clean|engaging|beautiful|visual|appealing|sleek|custom|stunning)?\s*(?:cover|title\s+page|layout|design|theme|header|footer|pdf|document|report|guide|proposal|table\s+of\s+contents|toc)\b/i,
  /^(?:clearly\s+)?(?:label|mark|note|state|flag|disclose|identify)\s+(?:all\s+|any\s+|illustrative\s+|financial\s+|projected\s+)?(?:assumptions?|estimates?|projections?|sources?|illustrative|hypothetical)\b/i,
  /^(?:ensure|aim\s+to|target|maintain|keep|preserve|avoid|prevent|do\s+not|don['’]t|never|must|should)\b/i,
  /^(?:no\s+filler|no\s+duplicates?|at\s+least\s+\d+%|minimum\s+\d+%|page[\s-]?fill|font\s+size|readable\s+typography|maximum\s+\d+\s*pages?|\d+\s*pages?\s+(?:max|maximum|limit|requested))\b/i,
  /^(?:formatting|styling|layout|visual|typography|page[\s-]?limit|tone|language)\s+(?:rules?|guidelines?|requirements?|instructions?|constraints?|notes?)\b/i,
];

/**
 * Return true if a candidate heading is actually a prompt/generation instruction
 * (e.g., "Include charts", "Create an attractive cover", "Label assumptions") rather
 * than a genuine user-facing document section heading.
 */
export function isInstructionOnlyHeading(heading = '') {
  const clean = stripLeadingSectionNumber(heading);
  if (!clean) return true;
  if (CONCLUSION_HEADING_RE.test(clean)) return false;
  if (INSTRUCTION_HEADING_PATTERNS.some((re) => re.test(clean))) return true;
  if (/\b(?:attractive\s+cover|page\s+occupancy|80%\s*(?:fill|occupancy)|illustrative\s+assumptions\s+label|requested\s+page\s+count|do\s+not\s+duplicate)\b/i.test(clean)) {
    return true;
  }
  return false;
}

/**
 * Choose an appropriate pure-SVG visual strategy for a section without spamming visuals
 * or requiring external raster image generation (FLUX).
 * Returns { kind: 'diagram' | 'none', diagramType?: string, illustrativeData?: boolean, reason?: string }
 */
export function selectVisualStrategyForSection(
  section,
  {
    allowedVisuals = [],
  } = {}
) {
  const heading = stripLeadingSectionNumber(section?.heading || '');
  const text = `${heading} ${section?.purpose || ''} ${section?.summary || ''}`.toLowerCase();
  if (!heading || CONCLUSION_HEADING_RE.test(heading)) {
    return { kind: 'none', reason: 'conclusion_or_empty' };
  }

  // Already has a diagram attached
  if (section?.diagram?.svg) {
    return { kind: 'none', reason: 'already_has_visual' };
  }

  // 1. Technical architecture / AI / IoT / platform / workflow -> architecture or flowchart SVG
  if (/\b(?:ai|iot|sensors?|architecture|platforms?|infrastructure|systems?|cloud|apis?|networks?|tech\s+stack|workflows?|pipelines?|integrations?|security)\b/i.test(text)) {
    if (allowedVisuals.includes('architecture')) {
      return { kind: 'diagram', diagramType: 'architecture', reason: 'technical_architecture' };
    }
    if (allowedVisuals.includes('flowchart')) {
      return { kind: 'diagram', diagramType: 'flowchart', reason: 'technical_workflow' };
    }
  }

  // 2. Competitor / market comparison -> comparison table/diagram or bar chart
  if (/\b(?:competit\w*|benchmark\w*|versus|vs\.?|market\s+comparison|swot|alternatives?)\b/i.test(text)) {
    if (allowedVisuals.includes('comparison')) {
      return { kind: 'diagram', diagramType: 'comparison', reason: 'competitor_comparison' };
    }
    if (allowedVisuals.includes('bar_chart')) {
      return { kind: 'diagram', diagramType: 'bar_chart', illustrativeData: true, reason: 'market_chart' };
    }
  }

  // 3. Financial roadmap / rollout / timeline / milestones / phases
  if (/\b(?:roadmaps?|milestones?|timelines?|rollouts?|phases?|implementation\s+plan|schedules?|launch\s+plan|go[\s-]?to[\s-]?market)\b/i.test(text)) {
    if (allowedVisuals.includes('roadmap')) {
      return { kind: 'diagram', diagramType: 'roadmap', reason: 'milestone_roadmap' };
    }
    if (allowedVisuals.includes('timeline')) {
      return { kind: 'diagram', diagramType: 'timeline', reason: 'milestone_timeline' };
    }
  }

  // 4. Business / revenue / monetization / pricing / financial projections
  if (/\b(?:revenues?|monetiz\w*|business\s+model|pricing|financials?|budgets?|cost\s+breakdown|profits?|investments?|roi|funding)\b/i.test(text)) {
    if (allowedVisuals.includes('pie_chart')) {
      return { kind: 'diagram', diagramType: 'pie_chart', illustrativeData: true, reason: 'revenue_breakdown' };
    }
    if (allowedVisuals.includes('bar_chart')) {
      return { kind: 'diagram', diagramType: 'bar_chart', illustrativeData: true, reason: 'financial_projection' };
    }
  }

  // 5. Features / capabilities / benefits / pillars / KPIs / highlights -> infographic
  if (/\b(?:features?|capabilit\w*|benefits?|pillars?|highlights?|kpis?|value\s+propositions?|services?|offerings?|metrics?)\b/i.test(text)) {
    if (allowedVisuals.includes('infographic')) {
      return { kind: 'diagram', diagramType: 'infographic', reason: 'feature_infographic' };
    }
  }

  return { kind: 'none', reason: 'no_visual_needed' };
}

/**
 * Deduplicate section plans or generated sections semantically while preserving order.
 * Drops instruction-only pseudo-headings (e.g., "Include charts", "Label assumptions").
 * For generated sections, merges any genuinely unique non-placeholder bullets/paragraphs
 * from a duplicate into the kept section only if the kept section lacks them.
 * Keeps Conclusion strictly as the final section when present.
 */
export function deduplicateSections(sections = [], { notes = null, moveConclusionLast = true } = {}) {
  const result = [];

  for (const raw of Array.isArray(sections) ? sections : []) {
    if (!raw) continue;
    const rawHeading = stripLeadingSectionNumber(raw.heading || '');
    if (!rawHeading) continue;
    if (isInstructionOnlyHeading(rawHeading)) {
      if (notes) notes.push(`Filtered instruction-only heading "${raw.heading}".`);
      continue;
    }

    const existingIdx = result.findIndex((item) =>
      areHeadingsSemanticallyDuplicate(item.heading, rawHeading)
    );
    if (existingIdx !== -1) {
      const kept = result[existingIdx];
      // Merge unique non-placeholder content into sparse kept section without duplicating headings
      if (Array.isArray(kept.paragraphs) && Array.isArray(raw.paragraphs)) {
        const seenNorm = new Set(kept.paragraphs.map((p) => normalizePhrase(p)));
        for (const p of raw.paragraphs) {
          const t = String(p || '').trim();
          const n = normalizePhrase(t);
          if (t && !isPlaceholderText(t) && !seenNorm.has(n) && kept.paragraphs.length < 3) {
            kept.paragraphs.push(t);
            seenNorm.add(n);
          }
        }
      }
      if (Array.isArray(kept.bullets) && Array.isArray(raw.bullets)) {
        const seenBullets = new Set(kept.bullets.map((b) => normalizePhrase(b)));
        for (const b of raw.bullets) {
          const t = String(b || '').trim();
          const n = normalizePhrase(t);
          if (t && !isPlaceholderText(t) && !seenBullets.has(n) && kept.bullets.length < 5) {
            kept.bullets.push(t);
            seenBullets.add(n);
          }
        }
      }
      if (!kept.diagram && raw.diagram) kept.diagram = raw.diagram;
      if (notes) notes.push(`Merged/removed duplicate section "${raw.heading}" into "${kept.heading}".`);
      continue;
    }

    result.push({
      ...raw,
      heading: rawHeading,
    });
  }

  if (moveConclusionLast && result.length > 1) {
    const concIdx = result.findIndex((s) => CONCLUSION_HEADING_RE.test(String(s?.heading || '')));
    if (concIdx !== -1 && concIdx !== result.length - 1) {
      const [conc] = result.splice(concIdx, 1);
      result.push(conc);
    }
  }

  return result;
}

/**
 * Extract explicitly requested sections, headings, and subtopics from the user's instructions.
 * Deduplicates semantically while preserving order and user phrasing.
 */
export function extractRequestedSections(instructions = '') {
  const raw = String(instructions || '').trim();
  if (!raw) return [];

  const found = [];
  const addCandidate = (value) => {
    let cleaned = String(value || '')
      .replace(/^[\s\-*•–—\d.)]+/, '')
      .replace(/^#+\s*/, '')
      .replace(/\*\*|__/g, '')
      .replace(/^\s*(?:section|chapter|topic|heading)\s*\d*\s*[:\-–—]\s*/i, '')
      .replace(/\s*(?:[:\-–—.;,]+)\s*$/, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!cleaned || cleaned.length < 3 || cleaned.length > 90) return;
    if (cleaned.split(/\s+/).length > 10) return;
    if (isInstructionOnlyHeading(cleaned)) return;
    if (INSTRUCTION_NOISE_RE.test(cleaned) && !CONCLUSION_HEADING_RE.test(cleaned)) {
      if (!/^(design|build|architecture|security|testing|deployment|performance)\b/i.test(cleaned) || cleaned.split(/\s+/).length > 5) {
        return;
      }
    }
    if (/^(?:and|or|etc|more|others?)$/i.test(cleaned)) return;
    if (/\b(?:pages?|pdf|docx|words?|diagram|mind\s*map|font|margin)\s*(?:limit|only|max|maximum)?$/i.test(cleaned) && cleaned.split(/\s+/).length <= 3) {
      return;
    }
    if (found.some((existing) => areHeadingsSemanticallyDuplicate(existing, cleaned))) {
      return;
    }
    found.push(cleaned);
  };

  // 1. Line-based lists & markdown headings (numbered, bulleted, ## Headings)
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const listMatch = trimmed.match(/^(?:\d+[.)]|[-*•–—]|#{1,4})\s+(.+)$/);
    if (listMatch) {
      let itemText = listMatch[1].trim();
      const colonSplit = itemText.match(/^([^:]{3,60}):\s+.+$/);
      if (colonSplit && !/^https?$/i.test(colonSplit[1].trim())) {
        itemText = colonSplit[1].trim();
      }
      addCandidate(itemText);
    }
  }

  // 2. Only fall back to fuzzy inline clause extraction when no explicit list of >=2 sections was supplied
  if (found.length < 2) {
    const inlineClauseRe = /\b(?:sections?|headings?|topics?|chapters?|must\s+include|include\s+(?:the\s+following\s+)?(?:sections?|headings?|topics?)?|covering|covers)\s*(?:are|on|about|such\s+as)?\s*[:\-–—]?\s*([^\n.?!]{4,280})/gi;
    let match;
    while ((match = inlineClauseRe.exec(raw)) !== null) {
      const clause = match[1].trim();
      if (!/[,;]|(?:\s+and\s+)/i.test(clause)) continue;
      const parts = clause
        .split(/\s*(?:,|;|\band\b|&)\s*/i)
        .map((p) => p.replace(/^(?:a|an|the)\s+/i, '').trim())
        .filter(Boolean);
      if (parts.length >= 2) {
        for (const p of parts) {
          addCandidate(p);
        }
      }
    }
  }

  return found.slice(0, 40);
}

/**
 * Return true if any section represents a Conclusion / final summary.
 */
export function hasConclusionSection(sections = []) {
  return (Array.isArray(sections) ? sections : []).some((s) =>
    CONCLUSION_HEADING_RE.test(String(s?.heading || s || ''))
  );
}

/**
 * Ensure the outline ends with a Conclusion section unless the user requested a different ending.
 */
export function ensureMandatoryConclusionPlan(plans = [], instructions = '') {
  const list = Array.isArray(plans) ? plans.map((p) => ({ ...p })) : [];
  if (hasCustomEndingRequest(instructions)) return list;

  const idx = list.findIndex((s) => CONCLUSION_HEADING_RE.test(String(s?.heading || '')));
  if (idx !== -1) {
    // Move standalone Conclusion to the end if it appeared earlier
    if (idx !== list.length - 1) {
      const [conc] = list.splice(idx, 1);
      list.push(conc);
    }
    return list;
  }

  list.push({
    heading: 'Conclusion',
    purpose: 'Summarize the main points and key takeaways covered across the document.',
    keyPoints: ['Synthesis of core themes', 'Practical next steps or closing insight'],
    diagramType: 'none',
    isMandatoryConclusion: true,
  });
  return list;
}

/**
 * Verify that every explicitly requested section appears in the generated sections.
 * Matches primarily on normalized heading overlap/substring, with strict fallback to heading+summary.
 */
export function verifySectionCoverage(sections = [], requiredSections = []) {
  const reqs = Array.isArray(requiredSections)
    ? requiredSections.map((r) => String(r || '').trim()).filter(Boolean)
    : [];
  if (reqs.length === 0) {
    return {
      requiredCount: 0,
      covered: [],
      missing: [],
      coverageRatio: 1,
      allCovered: true,
    };
  }

  // Evaluate coverage on deduplicated headings only so duplicates never inflate coverage
  const uniqueSections = deduplicateSections(sections, { moveConclusionLast: false });
  const normalizedSections = uniqueSections.map((s) => {
    const headingRaw = stripLeadingSectionNumber(String(s?.heading || ''));
    const summaryRaw = String(s?.summary || '');
    return {
      headingRaw,
      headingNorm: normalizePhrase(headingRaw),
      headingTokens: new Set(normalizeTextTokens(headingRaw)),
      combinedNorm: normalizePhrase(`${headingRaw} ${summaryRaw}`),
      combinedTokens: new Set(normalizeTextTokens(`${headingRaw} ${summaryRaw}`)),
    };
  });

  const covered = [];
  const missing = [];

  for (const req of reqs) {
    const reqClean = stripLeadingSectionNumber(req);
    const reqNorm = normalizePhrase(reqClean);
    const reqTokens = normalizeTextTokens(reqClean);
    if (!reqNorm) continue;

    const isMatch = normalizedSections.some((sec) => {
      if (areHeadingsSemanticallyDuplicate(sec.headingRaw, reqClean)) return true;
      if (sec.headingNorm && (sec.headingNorm.includes(reqNorm) || reqNorm.includes(sec.headingNorm))) {
        return true;
      }
      if (reqTokens.length > 0) {
        let headingHits = 0;
        for (const t of reqTokens) {
          if (sec.headingTokens.has(t)) headingHits += 1;
        }
        if (headingHits / reqTokens.length >= 0.6) return true;

        // Strict fallback to heading + summary for compound requested subtopics
        let combinedHits = 0;
        for (const t of reqTokens) {
          if (sec.combinedTokens.has(t)) combinedHits += 1;
        }
        if (reqTokens.length >= 2 && combinedHits / reqTokens.length >= 0.8) return true;
      }
      if (reqNorm.length >= 6 && sec.combinedNorm.includes(reqNorm)) return true;
      return false;
    });

    if (isMatch) covered.push(req);
    else missing.push(req);
  }

  return {
    requiredCount: reqs.length,
    covered,
    missing,
    coverageRatio: reqs.length > 0 ? Number((covered.length / reqs.length).toFixed(3)) : 1,
    allCovered: missing.length === 0,
  };
}

/**
 * Compute dynamic per-section word and paragraph budgets so requested sections fit within the
 * requested maximum page limit (removing the old 240-word floor that forced overflow).
 */
export function computeDynamicWordBudget({
  requestedPages = 5,
  sectionCount = 5,
  detailLevel = 'detailed',
  diagramCount = 0,
  hasDedicatedToc = false,
} = {}) {
  const pages = Math.max(1, Number(requestedPages) || 5);
  const count = Math.max(1, Number(sectionCount) || 1);
  const cfg = getDetailConfig(detailLevel);

  // Dedicated cover page occupies Page 1; account for it in content budget
  const coverPages = 1.0;
  const tocPages = hasDedicatedToc ? 1.0 : count >= 3 ? 0.28 : 0;
  const visualPages = Math.max(0, Number(diagramCount) || 0) * 0.35;
  const structuralPages = count * 0.08;
  const availableProsePages = Math.max(0.55, pages - coverPages - tocPages - visualPages - structuralPages);

  // 8% safety margin so prose doesn't spill by a couple of lines onto an extra page
  const maxTotalWords = Math.max(count * 45, Math.floor(availableProsePages * cfg.wordsPerPage * 0.92));
  const rawWordsPerSection = Math.floor(maxTotalWords / count);
  const wordsPerSection = Math.max(45, Math.min(cfg.maxWordsPerSection, rawWordsPerSection));

  let paragraphsPerSection;
  if (wordsPerSection < 80) paragraphsPerSection = '1 concise';
  else if (wordsPerSection < 140) paragraphsPerSection = '1-2 concise';
  else if (wordsPerSection < 230) paragraphsPerSection = '2-3';
  else if (wordsPerSection < 340) paragraphsPerSection = '3-4';
  else paragraphsPerSection = cfg.paragraphsPerSection;

  const tightBudget = pages <= 5 && count >= 7 || wordsPerSection < 140;
  const maxRecommendedDiagrams = tightBudget
    ? Math.max(0, Math.min(2, Math.floor(pages / 2.5)))
    : Math.max(1, Math.min(8, Math.floor(pages * 0.6)));

  return {
    targetPages: pages,
    sectionCount: count,
    availableProsePages: Number(availableProsePages.toFixed(2)),
    maxTotalWords,
    wordsPerSection,
    paragraphsPerSection,
    tightBudget,
    maxRecommendedDiagrams,
  };
}

function computeSectionPlanCount(requestedPages = 5, detailLevel = 'detailed', requiredCount = 0) {
  const pages = Math.max(1, Number(requestedPages) || 5);
  const cfg = getDetailConfig(detailLevel);
  let baseline;
  if (pages <= 2) baseline = 3;
  else if (pages <= 5) baseline = Math.max(4, Math.min(7, Math.round(pages * cfg.sectionFactor)));
  else baseline = Math.max(6, Math.round(pages * cfg.sectionFactor));

  // Never drop user-requested sections to fit an arbitrary fixed count
  if (requiredCount > 0) {
    return Math.max(requiredCount, Math.min(baseline, Math.max(requiredCount, Math.ceil(pages * 1.4))));
  }
  return baseline;
}

async function measureRenderedPdfPages(docData, densityProfile = 'standard') {
  if (!findChromeExecutable()) return null;
  try {
    const html = await buildDocumentHtml(docData, { allowExternalPortrait: false, densityProfile });
    const buf = await renderHtmlToPdfWithChrome(html);
    const pdf = await PDFDocument.load(buf);
    return pdf.getPageCount();
  } catch {
    return null;
  }
}

async function measureRenderedPdfOccupancy(docData, densityProfile = 'standard', targetOccupancyPct = 80) {
  if (!findChromeExecutable()) return null;
  try {
    const html = await buildDocumentHtml(docData, { allowExternalPortrait: false, densityProfile });
    const buf = await renderHtmlToPdfWithChrome(html);
    return await measurePdfPageOccupancy(buf, { densityProfile, targetOccupancyPct });
  } catch {
    return null;
  }
}

function allowedDiagramTypesFromOptions({
  includeDiagrams = true,
  includeMindMaps = true,
  includeRoadmaps = true,
  includeIllustrations = true,
  designProfile,
}) {
  const allowed = new Set();
  if (includeDiagrams) {
    ['cycle', 'flowchart', 'architecture', 'timeline', 'hierarchy', 'comparison', 'bar_chart', 'pie_chart'].forEach(
      (t) => allowed.add(t)
    );
  }
  if (includeMindMaps) allowed.add('mindmap');
  if (includeRoadmaps) allowed.add('roadmap');
  if (includeIllustrations) allowed.add('infographic');
  if (allowed.size === 0) return [];
  // Prioritize recommended visuals for the detected category
  const ordered = (designProfile.recommendedVisuals || []).filter((t) => allowed.has(t));
  for (const t of allowed) {
    if (!ordered.includes(t)) ordered.push(t);
  }
  return ordered;
}

function buildLanguageInstruction(language = 'auto') {
  const lang = String(language || 'auto').trim().toLowerCase();
  if (lang === 'tamil') return 'Write the entire document content in clear Tamil (தமிழ்) while keeping code syntax and technical identifiers in English.';
  if (lang === 'tanglish') return 'Write explanations in natural Tanglish (Tamil in English letters) while keeping code syntax and technical terms in English.';
  if (lang === 'english') return 'Write the entire document in clear, professional English.';
  return 'Match the language of the user prompt (English, Tamil, or Tanglish), keeping technical identifiers accurate.';
}

/**
 * Optional, free, zero-key Wikipedia factual extract grounding for biographies/historical topics.
 * Offline-safe (4s timeout); returns '' if unavailable.
 */
async function fetchBiographicalGrounding(instructions = '', fetchImpl = fetch) {
  const cleaned = String(instructions || '')
    .replace(/^(create|write|generate|make)\s+(a|an|the)?\s*/i, '')
    .replace(/\b(complete|detailed|biography|life story|document|report|about|of|on|including|covering|from|until|death)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);

  if (!cleaned || cleaned.length < 3) return '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);

  try {
    const wikiHeaders = { 'User-Agent': 'GnaneshAI-DocumentStudio/1.0 (local-personal-assistant)' };
    const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
      cleaned
    )}&srlimit=1&format=json`;
    const searchRes = await fetchAllowedWikiResource(searchUrl, controller.signal, wikiHeaders, fetchImpl);
    if (!searchRes || !searchRes.ok) return '';
    const searchData = await searchRes.json();
    const pageTitle = searchData?.query?.search?.[0]?.title;
    if (!pageTitle) return '';

    const extractUrl = `https://en.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&exchars=4500&titles=${encodeURIComponent(
      pageTitle
    )}&format=json`;
    const extRes = await fetchAllowedWikiResource(extractUrl, controller.signal, wikiHeaders, fetchImpl);
    if (!extRes || !extRes.ok) return '';
    const extData = await extRes.json();
    const pages = extData?.query?.pages || {};
    const firstPage = Object.values(pages)[0];
    const extract = String(firstPage?.extract || '').trim();
    if (!extract) return '';

    return `\nVERIFIED REFERENCE FACTS (use these accurate dates, institutions, and milestones; do NOT invent contradictory facts):\n${extract.slice(0, 4200)}\n`;
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

export { fetchBiographicalGrounding };

/**
 * Generate a complete, multi-section, visually designed document with SVG diagrams.
 */
export async function generateAdvancedDocument({
  instructions,
  documentType = 'auto',
  requestedPages = 5,
  language = 'auto',
  detailLevel = 'detailed',
  designStyle = 'auto',
  includeDiagrams = true,
  includeMindMaps = true,
  includeRoadmaps = true,
  includeIllustrations = true,
  settings = {},
  requestedModel,
  signal,
  onProgress,
  _aiCaller = null,
  _measurePagesFn = null,
  _measureOccupancyFn = null,
}) {
  const rawInvokeAi = _aiCaller || callAiWithFallback;
  const rawMeasurePages = _measurePagesFn || measureRenderedPdfPages;
  const perfStart = Date.now();
  const perfStats = {
    aiCallCount: 0,
    retryCount: 0,
    batchCount: 0,
    outlineMs: 0,
    sectionsMs: 0,
    enrichmentMs: 0,
    pdfMeasureMs: 0,
    concurrencyLimit: SECTION_GENERATION_CONCURRENCY,
  };
  const invokeAi = async (params) => {
    perfStats.aiCallCount += 1;
    if (/retry/i.test(String(params?.stageLabel || ''))) {
      perfStats.retryCount += 1;
    }
    return rawInvokeAi(params);
  };
  const measurePages = async (candidateDoc, densityProfile) => {
    const t = Date.now();
    try {
      return await rawMeasurePages(candidateDoc, densityProfile);
    } finally {
      perfStats.pdfMeasureMs += Date.now() - t;
    }
  };
  const rawMeasureOccupancy =
    _measureOccupancyFn ||
    (_measurePagesFn
      ? async (candidateDoc, densityProfile) => {
          const pCount = await _measurePagesFn(candidateDoc, densityProfile);
          if (pCount === null) return null;
          const pages = Array.from({ length: pCount }, (_, i) => ({
            pageNumber: i + 1,
            isCover: false,
            bottomFillPct: 85,
            bandFillPct: 75,
            occupancyPct: 85,
          }));
          return {
            pageCount: pCount,
            coverExcluded: false,
            targetOccupancyPct: 80,
            densityProfile,
            pages,
            contentPages: pages,
            underfilledPages: [],
            minContentOccupancyPct: pCount > 0 ? 85 : 0,
            lastContentOccupancyPct: pCount > 0 ? 85 : 0,
            allContentPagesFilled80: pCount > 0,
          };
        }
      : measureRenderedPdfOccupancy);
  const measureOccupancy = async (candidateDoc, densityProfile, targetPct = 80) => {
    const t = Date.now();
    try {
      return await rawMeasureOccupancy(candidateDoc, densityProfile, targetPct);
    } finally {
      perfStats.pdfMeasureMs += Date.now() - t;
    }
  };
  const emit = (stage, message, percent, extra = {}) => {
    onProgress?.({ stage, message, percent, ...extra });
  };

  // Step 1: Analyze topic, extract mandatory requested sections & select design profile
  emit('analyzing', 'Analyzing topic, required sections, and page limit...', 8);
  const categoryId = detectDocumentCategory(instructions, documentType);
  const designProfile = getDesignProfile(categoryId, designStyle);
  const targetPages = Math.max(1, Number(requestedPages) || 5);
  const detailCfg = getDetailConfig(detailLevel);
  const requiredSections = extractRequestedSections(instructions);
  const needsConclusion = !hasCustomEndingRequest(instructions);
  const targetSections = computeSectionPlanCount(targetPages, detailLevel, requiredSections.length);
  const hasDedicatedToc = targetPages > 5 && targetSections >= 8;
  const initialBudget = computeDynamicWordBudget({
    requestedPages: targetPages,
    sectionCount: targetSections + (needsConclusion ? 1 : 0),
    detailLevel,
    diagramCount: Math.min(2, Math.floor(targetPages / 2.5)),
    hasDedicatedToc,
  });
  const allowedVisuals = allowedDiagramTypesFromOptions({
    includeDiagrams,
    includeMindMaps,
    includeRoadmaps,
    includeIllustrations,
    designProfile,
  });
  const langRule = buildLanguageInstruction(language);
  const groundingContext =
    categoryId === 'biography' && !_aiCaller ? await fetchBiographicalGrounding(instructions) : '';

  const biographyRule =
    categoryId === 'biography'
      ? `\nBIOGRAPHY COVERAGE RULE: Cover the COMPLETE life chronologically from birth, childhood, education, early career, peak leadership/achievements, post-retirement/post-presidency teaching & writings, up to final years and death (never stop mid-career!).`
      : '';

  const mandatoryChecklistRule =
    requiredSections.length > 0
      ? `\nMANDATORY USER-REQUESTED SECTIONS (EVERY SINGLE ONE MUST appear as a distinct section heading; NEVER omit, merge away, or drop any):\n${requiredSections.map((s, idx) => `  ${idx + 1}. ${s}`).join('\n')}`
      : '';

  const conclusionRule = needsConclusion
    ? `\nMANDATORY CONCLUSION RULE: End the document with a dedicated "Conclusion" section summarizing the actual main points covered.`
    : '';

  const pageLimitRule = `\nHARD MAXIMUM PAGE LIMIT: ${targetPages} pages MAXIMUM (treat ${targetPages} pages as a strict ceiling, NOT a target to pad with filler). If the topic naturally fits in fewer pages, keep it concise and complete.`;

  // Step 2: Generate detailed outline (hierarchical Chapter -> Subsection for >10 pages)
  emit('planning', `Planning ${targetSections}-section ${designProfile.categoryName} structure (max ${targetPages} pages)...`, 16, {
    categoryId,
    categoryName: designProfile.categoryName,
    requiredSectionsCount: requiredSections.length,
  });

  const outlinePhaseStart = Date.now();
  let docTitle = 'Untitled Document';
  let docSubtitle = '';
  let executiveSummary = '';
  let plannedSections = [];

  if (targetPages > 10) {
    const chapterCount = Math.min(12, Math.max(4, Math.ceil(targetPages / 3.5)));
    const subsPerChapter = Math.max(2, Math.min(8, Math.ceil(targetSections / chapterCount)));

    const chapterOutlinePrompt = `You are Gnanesh AI Document Architect.
${langRule}
Document Category: ${designProfile.categoryName}
Layout Focus: ${designProfile.layoutNotes}
Target Maximum Length: ${targetPages} pages (HARD MAX) organized into ${chapterCount} major chapters.${pageLimitRule}${mandatoryChecklistRule}${conclusionRule}${biographyRule}${groundingContext}

Return ONLY valid JSON:
{
  "title": "Specific Document Title",
  "subtitle": "Concise descriptive subtitle",
  "executiveSummary": "3-4 sentence overview of the entire document",
  "chapters": [
    { "heading": "Chapter Title", "focus": "Key scope of this chapter" }
  ]
}
Create up to ${chapterCount} distinct, chronological/logical chapters covering all requested topics without filler. Output ONLY JSON.`;

    const chapterOutlineMaxTokens = computeOutlineMaxTokens(
      Math.max(chapterCount, requiredSections.length) + (needsConclusion ? 1 : 0)
    );
    const { parsed: chOutline } = await callOutlineJsonWithRetry({
      label: 'Chapter outline',
      invokeAi,
      instructionsText: instructions,
      baseParams: {
        settings,
        requestedModel,
        temperature: 0.25,
        maxTokens: chapterOutlineMaxTokens,
        stageLabel: 'chapter outline generation',
        signal,
        messages: [
          { role: 'system', content: chapterOutlinePrompt },
          { role: 'user', content: instructions },
        ],
      },
    });
    const chapters = Array.isArray(chOutline.chapters) ? chOutline.chapters : [];
    if (chapters.length === 0) {
      throw new Error('AI returned an empty chapter outline. Please refine your prompt and retry.');
    }
    docTitle = String(chOutline.title || 'Untitled Document').trim();
    docSubtitle = String(chOutline.subtitle || '').trim();
    executiveSummary = String(chOutline.executiveSummary || '').trim();

    for (let cIdx = 0; cIdx < chapters.length; cIdx += 1) {
      const ch = chapters[cIdx];
      emit('planning', `Expanding Chapter ${cIdx + 1}/${chapters.length}: ${ch.heading}`, 16 + Math.round(((cIdx + 1) / chapters.length) * 6));
      const subPrompt = `Expand Chapter ${cIdx + 1} ("${ch.heading}" — ${ch.focus || ''}) of "${docTitle}" into ${subsPerChapter} distinct, non-overlapping sections.
Allowed Diagram Types: ${allowedVisuals.length > 0 ? allowedVisuals.join(', ') : 'none'}.${mandatoryChecklistRule}${groundingContext}
Return ONLY valid JSON:
{
  "sections": [
    {
      "heading": "Specific Section Heading",
      "purpose": "What this section explains in depth",
      "keyPoints": ["Point 1", "Point 2", "Point 3"],
      "diagramType": "none or one of [${allowedVisuals.join(', ')}]"
    }
  ]
}
IMPORTANT: Return up to ${subsPerChapter} distinct, concise sections in the "sections" array without repetition or filler.`;
      const subUserText = `Topic: ${instructions}\nExpand chapter: ${ch.heading}`;
      const subOutlineMaxTokens = computeOutlineMaxTokens(
        Math.max(subsPerChapter, requiredSections.length)
      );
      const { parsed: parsedSubs } = await callOutlineJsonWithRetry({
        label: `Sub-outline for chapter ${cIdx + 1}`,
        invokeAi,
        instructionsText: subUserText,
        baseParams: {
          settings,
          requestedModel,
          temperature: 0.25,
          maxTokens: subOutlineMaxTokens,
          stageLabel: `sub-outline generation (chapter ${cIdx + 1})`,
          signal,
          messages: [
            { role: 'system', content: subPrompt },
            { role: 'user', content: subUserText },
          ],
        },
      });
      if (Array.isArray(parsedSubs.sections)) {
        plannedSections.push(...parsedSubs.sections);
      }
    }
  } else {
    const outlinePrompt = `You are Gnanesh AI Document Architect.
${langRule}
Document Category: ${designProfile.categoryName}
Layout Focus: ${designProfile.layoutNotes}
Maximum Page Limit: ${targetPages} pages (HARD MAXIMUM — NEVER pad with filler). Plan ~${targetSections} focused sections (~${initialBudget.wordsPerSection} words each).
Allowed Diagram Types: ${allowedVisuals.length > 0 ? allowedVisuals.join(', ') : 'none'}.${pageLimitRule}${mandatoryChecklistRule}${conclusionRule}${biographyRule}${groundingContext}

Return ONLY valid JSON with this schema:
{
  "title": "Specific Document Title",
  "subtitle": "Concise descriptive subtitle",
  "executiveSummary": "2-3 sentence overview of what this document covers",
  "sections": [
    {
      "heading": "Unique Section Heading",
      "purpose": "What this section teaches or establishes",
      "keyPoints": ["Point 1", "Point 2", "Point 3"],
      "diagramType": "none or one of [${allowedVisuals.join(', ')}]"
    }
  ]
}
RULES:
1. Create distinct, non-overlapping sections tailored specifically to the user's topic, keeping the exact order of any user-requested sections.
2. Every mandatory user-requested section listed above MUST appear in "sections" using a clear matching heading (never add a duplicate Introduction or duplicate wrapper section).
3. NEVER repeat topics or add filler sections just to reach ${targetPages} pages.
4. Assign diagramType values sparingly where visuals clarify the topic (at most ${initialBudget.maxRecommendedDiagrams} diagrams so the document fits within ${targetPages} pages).
5. Output ONLY JSON.`;

    const mainOutlineMaxTokens = computeOutlineMaxTokens(
      Math.max(targetSections, requiredSections.length) + (needsConclusion ? 1 : 0)
    );
    const { parsed: outline } = await callOutlineJsonWithRetry({
      label: 'Document outline',
      invokeAi,
      instructionsText: instructions,
      baseParams: {
        settings,
        requestedModel,
        temperature: 0.25,
        maxTokens: mainOutlineMaxTokens,
        stageLabel: 'document outline generation',
        signal,
        messages: [
          { role: 'system', content: outlinePrompt },
          { role: 'user', content: instructions },
        ],
      },
    });

    plannedSections = Array.isArray(outline.sections) ? outline.sections : [];
    docTitle = String(outline.title || 'Untitled Document').trim();
    docSubtitle = String(outline.subtitle || '').trim();
    executiveSummary = String(outline.executiveSummary || '').trim();
  }

  if (plannedSections.length === 0) {
    throw new Error('AI returned an empty document outline. Please refine your prompt and retry.');
  }
  perfStats.outlineMs = Date.now() - outlinePhaseStart;

  // Deduplicate outline semantically, repair missing mandatory sections without duplicates,
  // respect requested order, and guarantee Conclusion is strictly last.
  plannedSections = deduplicateSections(plannedSections, { moveConclusionLast: false });
  const outlineCoverage = verifySectionCoverage(plannedSections, requiredSections);
  for (const missingHeading of outlineCoverage.missing) {
    if (plannedSections.some((p) => areHeadingsSemanticallyDuplicate(p.heading, missingHeading))) {
      continue;
    }
    plannedSections.push({
      heading: stripLeadingSectionNumber(missingHeading),
      purpose: `Provide clear, accurate coverage of "${missingHeading}" as explicitly requested by the user.`,
      keyPoints: [`Core aspects of ${missingHeading}`, 'Relevant facts and practical takeaways'],
      diagramType: 'none',
      isMandatoryRequested: true,
    });
  }
  plannedSections = deduplicateSections(plannedSections, { moveConclusionLast: false });
  if (requiredSections.length > 0) {
    const ordered = [];
    const remaining = [...plannedSections];
    for (const req of requiredSections) {
      const idx = remaining.findIndex(
        (p) =>
          areHeadingsSemanticallyDuplicate(p.heading, req) ||
          verifySectionCoverage([p], [req]).allCovered
      );
      if (idx !== -1) {
        ordered.push(remaining.splice(idx, 1)[0]);
      }
    }
    plannedSections = [...ordered, ...remaining];
  }
  plannedSections = ensureMandatoryConclusionPlan(plannedSections, instructions);

  // Assign useful pure-SVG diagrams/charts without requiring raster image generation (FLUX)
  let plannedDiagrams = 0;
  const maxDiagramBudget = Math.max(initialBudget.maxRecommendedDiagrams, Math.min(4, Math.floor(targetPages * 0.8)));

  plannedSections = plannedSections.map((p) => {
    const existingDiag =
      p.diagramType &&
      p.diagramType !== 'none' &&
      SUPPORTED_DIAGRAM_TYPES.includes(p.diagramType) &&
      allowedVisuals.includes(p.diagramType)
        ? p.diagramType
        : null;

    if (existingDiag && plannedDiagrams < maxDiagramBudget) {
      plannedDiagrams += 1;
      const isQuantChart = existingDiag === 'bar_chart' || existingDiag === 'pie_chart';
      return {
        ...p,
        diagramType: existingDiag,
        illustrativeData: isQuantChart,
      };
    }

    const strategy = selectVisualStrategyForSection(p, { allowedVisuals });
    if (strategy.kind === 'diagram' && strategy.diagramType && plannedDiagrams < maxDiagramBudget) {
      plannedDiagrams += 1;
      return {
        ...p,
        diagramType: strategy.diagramType,
        illustrativeData:
          Boolean(strategy.illustrativeData) ||
          strategy.diagramType === 'bar_chart' ||
          strategy.diagramType === 'pie_chart',
      };
    }

    return { ...p, diagramType: 'none' };
  });

  const sectionBudget = computeDynamicWordBudget({
    requestedPages: targetPages,
    sectionCount: plannedSections.length,
    detailLevel,
    diagramCount: plannedDiagrams,
    hasDedicatedToc: targetPages > 5 && plannedSections.length >= 8,
  });

  // Step 3 & 4: Generate sections sequentially with continuity, tight budget awareness & diagrams
  const generatedSections = [];
  const providersUsed = new Set();
  let modelsUsed = resolveModelForProvider(requestedModel, settings?.defaultModel);
  let previousSummary = executiveSummary || docTitle;

  // Helper to convert one raw AI section JSON object into a normalized section with optional SVG diagram
  const buildSectionObject = (parsedSec, plan, idx) => {
    const requestedDiagram =
      plan.diagramType && plan.diagramType !== 'none' && SUPPORTED_DIAGRAM_TYPES.includes(plan.diagramType) && allowedVisuals.includes(plan.diagramType)
        ? plan.diagramType
        : null;
    let diagram = null;
    if (requestedDiagram && parsedSec?.diagramSpec && typeof parsedSec.diagramSpec === 'object') {
      const spec = { ...parsedSec.diagramSpec, type: requestedDiagram };
      const svg = renderDiagramSvg(spec, designProfile.palette);
      if (svg) {
        let cleanCaption = stripLeadingFigureLabel(parsedSec.diagramCaption || spec.title || plan.heading);
        if (isPlaceholderText(cleanCaption)) {
          cleanCaption = stripLeadingFigureLabel(spec.title || plan.heading);
        }
        if (
          plan.illustrativeData &&
          cleanCaption &&
          !/illustrative|assumption/i.test(cleanCaption)
        ) {
          cleanCaption = `${cleanCaption} (Illustrative Assumption)`;
        }
        diagram = {
          type: requestedDiagram,
          title: spec.title || stripLeadingSectionNumber(plan.heading),
          caption: cleanCaption || stripLeadingSectionNumber(plan.heading),
          explanation: isPlaceholderText(parsedSec.diagramExplanation)
            ? ''
            : String(parsedSec.diagramExplanation || '').trim(),
          spec,
          svg,
        };
      }
    }

    return {
      id: `sec-${idx + 1}-${crypto.randomUUID().slice(0, 6)}`,
      heading: stripLeadingSectionNumber(String(parsedSec?.heading || plan.heading)),
      summary: isPlaceholderText(parsedSec?.summary) ? '' : String(parsedSec?.summary || '').trim(),
      paragraphs: Array.isArray(parsedSec?.paragraphs)
        ? parsedSec.paragraphs.map(String).filter((p) => !isPlaceholderText(p))
        : [],
      bullets: Array.isArray(parsedSec?.bullets)
        ? parsedSec.bullets.map(String).filter((b) => !isPlaceholderText(b))
        : [],
      callout:
        parsedSec?.callout?.text && !isPlaceholderText(parsedSec.callout.text)
          ? parsedSec.callout
          : null,
      codeBlock: parsedSec?.codeBlock?.code ? parsedSec.codeBlock : null,
      table: parsedSec?.table?.headers?.length ? parsedSec.table : null,
      diagram,
      image: null,
    };
  };

  // Single-section generator (used for missing-section repair & per-section fallback if a batch misses one)
  const generateOneSection = async (plan, idx, totalCount, budgetOverride = sectionBudget) => {
    const requestedDiagram =
      plan.diagramType && plan.diagramType !== 'none' && SUPPORTED_DIAGRAM_TYPES.includes(plan.diagramType) && allowedVisuals.includes(plan.diagramType)
        ? plan.diagramType
        : null;

    const optionalBlockGuidance = budgetOverride.tightBudget
      ? `COMPACT BUDGET RULE: Because the document has a strict ${targetPages}-page maximum with ${totalCount} sections, keep this section tight (~${budgetOverride.wordsPerSection} words), set "table": null, "codeBlock": null, and "callout": null unless strictly necessary.`
      : `Include optional callout, codeBlock, or table only when they add genuine clarity and still fit comfortably within the page budget.`;

    const diagramSchemaLine = requestedDiagram && DIAGRAM_SCHEMAS[requestedDiagram]
      ? `\nDiagram schema:\n- ${DIAGRAM_SCHEMAS[requestedDiagram]}`
      : '';

    const sectionPrompt = `You are writing Section ${idx + 1} of ${totalCount} for "${docTitle}" (${designProfile.categoryName}).
${langRule}
Detail Level: ${detailLevel}. Target Length: ${budgetOverride.paragraphsPerSection} focused paragraphs (~${budgetOverride.wordsPerSection} words TOTAL for this section — DO NOT exceed this budget). No filler or repetition.
${optionalBlockGuidance}
Previous Section Context (do NOT repeat this, build forward from it): ${previousSummary}
${groundingContext}

Current Section Plan:
- Heading: ${plan.heading}
- Purpose: ${plan.purpose || ''}
- Key Points: ${(plan.keyPoints || []).join('; ')}
- Diagram Requested: ${requestedDiagram || 'none'}

Return ONLY valid JSON with real, direct educational prose (NEVER output placeholder text, meta-instructions, or template wording like "Concise substantive paragraph explaining..."):
{
  "heading": "${String(stripLeadingSectionNumber(plan.heading) || `Section ${idx + 1}`).replace(/"/g, '\\"')}",
  "summary": "Write 1 direct factual sentence summarizing this section.",
  "paragraphs": ["Write real factual content explaining the topic directly to the reader."],
  "bullets": ["Write a specific actionable takeaway or fact."],
  "callout": ${budgetOverride.tightBudget ? 'null' : '{ "type": "tip|note|warning|highlight|quote", "title": "Short title", "text": "Direct useful insight" }'},
  "codeBlock": null,
  "table": null${
    requestedDiagram
      ? `,
  "diagramCaption": "Descriptive title only (do NOT prefix with 'Figure:' or 'Figure 1:')",
  "diagramExplanation": "Explain directly how the diagram clarifies this section.",
  "diagramSpec": { "type": "${requestedDiagram}", "title": "Diagram Title", ...structured fields for ${requestedDiagram} }`
      : ''
  }
}${diagramSchemaLine}
Output ONLY valid JSON. Escape all double quotes (\\") and newlines (\\n) inside string values; no trailing commas.`;

    const sectionMaxTokens = Math.max(detailCfg.maxTokens || 3072, 4096);
    let secRes = await invokeAi({
      settings,
      requestedModel,
      temperature: 0.3,
      maxTokens: sectionMaxTokens,
      jsonMode: true,
      stageLabel: `section ${idx + 1} (${String(plan.heading || '').slice(0, 40)})`,
      signal,
      messages: [
        { role: 'system', content: sectionPrompt },
        { role: 'user', content: `Topic: ${instructions}\nWrite section: ${plan.heading}` },
      ],
    });
    providersUsed.add(secRes.provider);
    modelsUsed = secRes.model;

    let parsedSec;
    try {
      parsedSec = sanitizeJson(secRes.text);
    } catch {
      secRes = await invokeAi({
        settings,
        requestedModel,
        temperature: 0.15,
        maxTokens: Math.min(8192, sectionMaxTokens + 1536),
        jsonMode: true,
        stageLabel: `section ${idx + 1} JSON retry (${String(plan.heading || '').slice(0, 32)})`,
        signal,
        messages: [
          { role: 'system', content: sectionPrompt },
          {
            role: 'user',
            content: `Topic: ${instructions}\nWrite section: ${plan.heading}\nIMPORTANT: Your previous response was not valid JSON. Return ONLY strictly valid RFC 8259 JSON with properly escaped quotes and no trailing commas.`,
          },
        ],
      });
      try {
        parsedSec = sanitizeJson(secRes.text);
      } catch {
        throw new Error(
          `Section ${idx + 1} ("${plan.heading}") returned invalid JSON. Aborting to prevent an incomplete document.`
        );
      }
    }

    return buildSectionObject(parsedSec, plan, idx);
  };

  // Multi-section batch generator: writes up to SECTION_BATCH_SIZE independent sections in 1 call
  // while falling back per-section ONLY if a section is missing or invalid.
  const allPlannedHeadings = plannedSections.map((p) => stripLeadingSectionNumber(p.heading));
  const generateSectionBatch = async (batchEntries) => {
    if (batchEntries.length === 1) {
      const { plan, idx } = batchEntries[0];
      return [await generateOneSection(plan, idx, plannedSections.length)];
    }

    const neededSchemas = Array.from(
      new Set(
        batchEntries
          .map(({ plan }) => plan.diagramType)
          .filter((t) => t && t !== 'none' && allowedVisuals.includes(t) && DIAGRAM_SCHEMAS[t])
      )
    );
    const schemaHint = neededSchemas.length > 0
      ? `\nDiagram schemas:\n${neededSchemas.map((t) => `- ${DIAGRAM_SCHEMAS[t]}`).join('\n')}`
      : '';

    const optionalBlockGuidance = sectionBudget.tightBudget
      ? `COMPACT BUDGET RULE: Strict ${targetPages}-page max with ${plannedSections.length} sections — keep each section ~${sectionBudget.wordsPerSection} words; omit optional tables/codeBlocks/callouts unless strictly essential.`
      : `Include optional callout, codeBlock, or table only when they add genuine clarity and fit comfortably within the page budget.`;

    const batchSpecText = batchEntries
      .map(
        ({ plan, idx }) =>
          `${idx + 1}. Heading: "${stripLeadingSectionNumber(plan.heading)}" | Purpose: ${plan.purpose || ''} | Key Points: ${(plan.keyPoints || []).join('; ')} | Diagram: ${plan.diagramType && plan.diagramType !== 'none' && allowedVisuals.includes(plan.diagramType) ? plan.diagramType : 'none'}`
      )
      .join('\n');

    const batchPrompt = `BATCH SECTION WRITER — You are writing ${batchEntries.length} sections in parallel for "${docTitle}" (${designProfile.categoryName}).
${langRule}
Document Overview: ${executiveSummary || docTitle}
All Planned Document Sections (do NOT repeat topics belonging to other sections): ${allPlannedHeadings.join(' | ')}
Detail Level: ${detailLevel}. Target Length per section: ${sectionBudget.paragraphsPerSection} focused paragraphs (~${sectionBudget.wordsPerSection} words TOTAL per section).
${optionalBlockGuidance}${groundingContext}
FINANCIAL ACCURACY RULE: Never invent real-world financial facts. Label any projected or estimated monetary figures explicitly as "(Illustrative assumption)".

Write these EXACT ${batchEntries.length} sections in this EXACT order:
${batchSpecText}

Return ONLY valid JSON with direct factual prose (NEVER output placeholder instructions, template echoes, or duplicate bullets):
{
  "sections": [
    {
      "heading": "Exact Heading",
      "summary": "1 factual sentence summarizing this section.",
      "paragraphs": ["Direct factual content paragraph."],
      "bullets": ["Specific actionable takeaway."],
      "callout": null,
      "codeBlock": null,
      "table": null,
      "diagramCaption": "Descriptive title only when diagram requested (no 'Figure:' prefix)",
      "diagramExplanation": "Explain how the diagram clarifies this section (omit if no diagram).",
      "diagramSpec": null
    }
  ]
}${schemaHint}
Output ONLY valid JSON.`;

    const batchMaxTokens = Math.min(8192, Math.max(4096, batchEntries.length * 2048));
    let parsedBatch = null;
    try {
      const batchRes = await invokeAi({
        settings,
        requestedModel,
        temperature: 0.3,
        maxTokens: batchMaxTokens,
        jsonMode: true,
        stageLabel: `sections batch ${batchEntries[0].idx + 1}-${batchEntries[batchEntries.length - 1].idx + 1}`,
        signal,
        messages: [
          { role: 'system', content: batchPrompt },
          { role: 'user', content: `Topic: ${instructions}\nWrite all ${batchEntries.length} requested sections as JSON.` },
        ],
      });
      providersUsed.add(batchRes.provider);
      modelsUsed = batchRes.model;
      const parsed = sanitizeJson(batchRes.text);
      if (Array.isArray(parsed?.sections) && parsed.sections.length > 0) {
        parsedBatch = parsed.sections;
      }
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) throw err;
      // Fall back cleanly per-section only if this batch failed
      parsedBatch = null;
    }

    const out = [];
    for (let bIdx = 0; bIdx < batchEntries.length; bIdx += 1) {
      const { plan, idx } = batchEntries[bIdx];
      const matchCandidate =
        parsedBatch?.[bIdx] &&
        areHeadingsSemanticallyDuplicate(parsedBatch[bIdx].heading || '', plan.heading)
          ? parsedBatch[bIdx]
          : parsedBatch?.find((s) =>
              areHeadingsSemanticallyDuplicate(s?.heading || '', plan.heading)
            );
      if (matchCandidate) {
        out.push(buildSectionObject(matchCandidate, plan, idx));
      } else {
        // Recover only the missing/invalid section without regenerating valid siblings
        out.push(await generateOneSection(plan, idx, plannedSections.length));
      }
    }
    return out;
  };

  // Step 3 & 4: Generate sections in bounded parallel batches (preserving exact planned order)
  const sectionsPhaseStart = Date.now();
  const sectionBatches = [];
  for (let i = 0; i < plannedSections.length; i += SECTION_BATCH_SIZE) {
    sectionBatches.push(
      plannedSections.slice(i, i + SECTION_BATCH_SIZE).map((plan, offset) => ({
        plan,
        idx: i + offset,
      }))
    );
  }
  perfStats.batchCount = sectionBatches.length;

  let completedSections = 0;
  emit(
    'generating',
    `Generating ${plannedSections.length} sections in ${sectionBatches.length} parallel batch(es)...`,
    25,
    { currentSection: 0, totalSections: plannedSections.length }
  );

  const batchResults = await runWithBoundedConcurrency(
    sectionBatches,
    SECTION_GENERATION_CONCURRENCY,
    async (batchEntries) => {
      const built = await generateSectionBatch(batchEntries);
      completedSections += built.length;
      const pct = 25 + Math.round((completedSections / plannedSections.length) * 53);
      emit(
        'generating',
        `Generated ${completedSections} of ${plannedSections.length} sections...`,
        pct,
        { currentSection: completedSections, totalSections: plannedSections.length }
      );
      return built;
    },
    signal
  );

  for (const batchList of batchResults) {
    generatedSections.push(...batchList);
  }
  perfStats.sectionsMs = Date.now() - sectionsPhaseStart;

  emit('designing', 'Validating content consistency, required section coverage, and diagrams...', 82);
  let validation = validateAndSanitizeDocument(
    { sections: generatedSections, designProfile, categoryId },
    groundingContext
  );
  let cleanSections = validation.sections;

  // Step 4b: Verify mandatory section coverage + Conclusion; regenerate ONLY any truly missing section(s)
  let coverage = verifySectionCoverage(cleanSections, requiredSections);
  const missingToRepair = coverage.missing.filter(
    (h) => !cleanSections.some((s) => areHeadingsSemanticallyDuplicate(s.heading, h))
  );
  if (needsConclusion && !hasConclusionSection(cleanSections)) {
    missingToRepair.push('Conclusion');
  }
  if (missingToRepair.length > 0) {
    emit(
      'generating',
      `Adding ${missingToRepair.length} missing required section(s)...`,
      85
    );
    const repairBudget = computeDynamicWordBudget({
      requestedPages: targetPages,
      sectionCount: cleanSections.length + missingToRepair.length,
      detailLevel,
      diagramCount: cleanSections.filter((s) => Boolean(s.diagram)).length,
      hasDedicatedToc: targetPages > 5 && cleanSections.length + missingToRepair.length >= 8,
    });
    for (const heading of missingToRepair) {
      const cleanRepairHeading = stripLeadingSectionNumber(heading);
      const repairPlan = {
        heading: cleanRepairHeading,
        purpose: cleanRepairHeading === 'Conclusion'
          ? 'Summarize the main points and key takeaways covered in the document.'
          : `Cover "${cleanRepairHeading}" clearly and accurately as requested by the user.`,
        keyPoints: cleanRepairHeading === 'Conclusion' ? ['Main takeaways', 'Closing reflection'] : [`Essential details of ${cleanRepairHeading}`],
        diagramType: 'none',
      };
      const repairedSec = await generateOneSection(
        repairPlan,
        generatedSections.length,
        cleanSections.length + missingToRepair.length,
        repairBudget
      );
      generatedSections.push(repairedSec);
    }
    validation = validateAndSanitizeDocument(
      { sections: generatedSections, designProfile, categoryId },
      groundingContext
    );
    cleanSections = validation.sections;
    coverage = verifySectionCoverage(cleanSections, requiredSections);
  }

  // Guarantee unique sections & Conclusion strictly last before page-count check and TOC assembly
  cleanSections = deduplicateSections(cleanSections, {
    notes: validation.notes,
    moveConclusionLast: needsConclusion,
  });
  coverage = verifySectionCoverage(cleanSections, requiredSections);

  // Automatic raster image generation (FLUX) is intentionally disabled in Document Studio;
  // retain pure-SVG charts, tables, flowcharts, and architecture diagrams only.

  // Step 5: Actual PDF Page-Count & Minimum 80% Page-Fill Validation Loop
  const buildCandidateDoc = (sectionsArr, densityProfile = 'standard') => ({
    title: docTitle,
    subtitle: docSubtitle,
    executiveSummary,
    categoryId,
    categoryName: designProfile.categoryName,
    designProfile,
    sections: sectionsArr,
    metadata: { densityProfile, maxPages: targetPages, requestedPages: targetPages },
  });

  let activeDensityProfile = 'standard';
  let pageOccupancy = await measureOccupancy(
    buildCandidateDoc(cleanSections, activeDensityProfile),
    activeDensityProfile,
    80
  );
  let actualPages = pageOccupancy ? pageOccupancy.pageCount : await measurePages(buildCandidateDoc(cleanSections, activeDensityProfile), activeDensityProfile);
  let compressionAttempts = 0;
  let enrichmentAttempts = 0;
  let limitWarning = null;

  // Allow bounded incremental enrichment unless user selected "brief" (stops once all pages reach >=80%)
  const allowEnrichment = String(detailLevel || '').toLowerCase() !== 'brief';
  const needsEnrichment = (occ, pages) => {
    if (!allowEnrichment || !occ || pages === null) return false;
    if (occ.allContentPagesFilled80 && occ.lastContentOccupancyPct >= 80) return false;
    return pages <= targetPages;
  };

  // Phase 5a: First try deterministic zero-token page-aware redistribution when <= targetPages and last page < 80%
  if (
    actualPages !== null &&
    actualPages <= targetPages &&
    pageOccupancy &&
    pageOccupancy.lastContentOccupancyPct < 80
  ) {
    const balanced = await balanceUnderfilledFinalPage({
      sections: cleanSections,
      buildCandidateDoc,
      measureOccupancy,
      targetPages,
      densityProfile: activeDensityProfile,
      currentOccupancy: pageOccupancy,
      targetOccupancyPct: 80,
    });
    if (balanced.applied) {
      cleanSections = balanced.sections;
      pageOccupancy = balanced.occupancy;
      actualPages = balanced.occupancy.pageCount;
      validation.notes.push(
        `Redistributed "${balanced.movedSectionHeading}" onto Page ${actualPages} to balance final-page occupancy.`
      );
    }
  }

  const runEnrichmentPass = async (maxRounds = 2) => {
    for (
      let round = 0;
      round < maxRounds && actualPages !== null && actualPages <= targetPages && needsEnrichment(pageOccupancy, actualPages);
      round += 1
    ) {
      enrichmentAttempts += 1;
      const lastPct = pageOccupancy?.lastContentOccupancyPct ?? 0;
      const plan = computeIncrementalEnrichmentPlan({
        pageCount: actualPages,
        targetPages,
        lastContentOccupancyPct: lastPct,
        targetOccupancyPct: 80,
      });

      const eligibleIdxs = cleanSections
        .map((s, idx) => ({ s, idx }))
        .filter(({ s }) => !CONCLUSION_HEADING_RE.test(s.heading))
        .sort((a, b) => countWordsInSection(a.s) - countWordsInSection(b.s))
        .slice(0, plan.maxSections)
        .map(({ idx }) => idx);
      if (eligibleIdxs.length === 0) break;

      emit(
        'generating',
        `Page fill is ${lastPct}% (${actualPages}/${targetPages} pages). Incrementally deepening ${eligibleIdxs.length} section(s) (+~${plan.targetTotalWords} words, pass ${enrichmentAttempts})...`,
        89 + Math.min(4, enrichmentAttempts * 2)
      );

      const enrichTargets = eligibleIdxs.map((idx) => ({
        index: idx,
        heading: cleanSections[idx].heading,
        existingParagraphs: cleanSections[idx].paragraphs,
        existingBullets: cleanSections[idx].bullets,
      }));

      const enrichPrompt = `You are Gnanesh AI Document Editor performing SMALL, INCREMENTAL enrichment for "${docTitle}" (target ${targetPages} pages, aim for 80-95% fill per content page without overflowing onto page ${targetPages + 1}).
${langRule}
Add roughly ~${plan.perSectionWords} words of CONCRETE, USEFUL value (practical mechanisms, implementation steps, tradeoffs, or clearly labeled illustrative assumptions) to EACH target section below. Do NOT exceed this small budget.

STRICT RULES:
1. Keep the exact same section indices and headings. NEVER add duplicate sections or instruction headings.
2. NEVER repeat existing sentences, bullets, or invent fake factual data (label illustrative numbers as "Illustrative assumption").
3. Return ONLY direct, substantive prose (NO placeholder instructions or meta-text).

Return ONLY valid JSON:
{
  "updates": [
    {
      "index": 0,
      "addParagraphs": ["Direct factual paragraph adding real depth..."],
      "addBullets": ["Concrete takeaway or example"],
      "callout": null
    }
  ]
}`;

      try {
        const enRes = await invokeAi({
          settings,
          requestedModel,
          temperature: 0.25,
          maxTokens: 4096,
          jsonMode: true,
          stageLabel: `content enrichment pass ${enrichmentAttempts}`,
          signal,
          messages: [
            { role: 'system', content: enrichPrompt },
            { role: 'user', content: JSON.stringify({ targets: enrichTargets }) },
          ],
        });
        const enParsed = sanitizeJson(enRes.text);
        const updates = Array.isArray(enParsed.updates) ? enParsed.updates : [];
        if (updates.length === 0) break;

        // Apply and re-measure ONE section update at a time to prevent unexpected overflow onto targetPages + 1
        let anyAccepted = false;
        let overflowHit = false;
        for (const u of updates) {
          const targetIdx = Number(u?.index);
          if (!Number.isInteger(targetIdx) || !cleanSections[targetIdx]) continue;
          if (CONCLUSION_HEADING_RE.test(cleanSections[targetIdx].heading)) continue;

          const candidateSections = cleanSections.map((s) => ({
            ...s,
            paragraphs: [...(s.paragraphs || [])],
            bullets: [...(s.bullets || [])],
          }));
          const target = candidateSections[targetIdx];
          let modified = false;

          for (const p of Array.isArray(u.addParagraphs) ? u.addParagraphs : []) {
            const t = String(p || '').trim();
            if (t && !isPlaceholderText(t)) {
              target.paragraphs.push(t);
              modified = true;
            }
          }
          for (const b of Array.isArray(u.addBullets) ? u.addBullets : []) {
            const t = String(b || '').trim();
            if (t && !isPlaceholderText(t)) {
              target.bullets.push(t);
              modified = true;
            }
          }
          if (!target.callout && u.callout?.text && !isPlaceholderText(u.callout.text)) {
            target.callout = u.callout;
            modified = true;
          }
          if (!modified) continue;

          const enVal = validateAndSanitizeDocument(
            { sections: candidateSections, designProfile, categoryId },
            groundingContext
          );
          const enDedup = deduplicateSections(enVal.sections, {
            notes: enVal.notes,
            moveConclusionLast: needsConclusion,
          });
          const enOcc = await measureOccupancy(
            buildCandidateDoc(enDedup, activeDensityProfile),
            activeDensityProfile,
            80
          );

          if (!enOcc || enOcc.pageCount > targetPages) {
            // Hard guard: immediately roll back this single update so page targetPages + 1 is NEVER created
            overflowHit = true;
            break;
          }
          if (enOcc.pageCount > actualPages && enOcc.lastContentOccupancyPct < 60) {
            // Avoid spilling a well-filled shorter document onto a sparsely filled extra page
            overflowHit = true;
            break;
          }

          const improved =
            enOcc.pageCount > actualPages ||
            enOcc.lastContentOccupancyPct > (pageOccupancy?.lastContentOccupancyPct ?? 0) ||
            enOcc.minContentOccupancyPct > (pageOccupancy?.minContentOccupancyPct ?? 0);

          if (improved) {
            cleanSections = enDedup;
            validation = enVal;
            pageOccupancy = enOcc;
            actualPages = enOcc.pageCount;
            anyAccepted = true;
            if (enOcc.allContentPagesFilled80 && enOcc.pageCount === targetPages) {
              break;
            }
          }
        }

        if (overflowHit || !anyAccepted) break;
      } catch {
        break;
      }
    }
  };

  const enrichStart1 = Date.now();
  await runEnrichmentPass(2);
  perfStats.enrichmentMs += Date.now() - enrichStart1;

  // Post-enrichment zero-token redistribution check (e.g., 96/97/98/77% -> balanced 4-page layout)
  if (
    actualPages !== null &&
    actualPages <= targetPages &&
    pageOccupancy &&
    pageOccupancy.lastContentOccupancyPct < 80
  ) {
    const postEnrichBalanced = await balanceUnderfilledFinalPage({
      sections: cleanSections,
      buildCandidateDoc,
      measureOccupancy,
      targetPages,
      densityProfile: activeDensityProfile,
      currentOccupancy: pageOccupancy,
      targetOccupancyPct: 80,
    });
    if (postEnrichBalanced.applied) {
      cleanSections = postEnrichBalanced.sections;
      pageOccupancy = postEnrichBalanced.occupancy;
      actualPages = postEnrichBalanced.occupancy.pageCount;
      validation.notes.push(
        `Redistributed "${postEnrichBalanced.movedSectionHeading}" onto Page ${actualPages} to balance final-page occupancy.`
      );
    }
  }

  // Phase 5b: Gentle readable layout compaction ('comfortable' -> 'balanced' -> 'tight') if overflowing targetPages
  if (actualPages !== null && actualPages > targetPages) {
    for (const densityStep of ['comfortable', 'balanced', 'tight']) {
      compressionAttempts += 1;
      emit(
        'designing',
        `Rendered ${actualPages} pages (max ${targetPages}). Adjusting readable layout spacing (${densityStep})...`,
        92
      );
      const compactOcc = await measureOccupancy(
        buildCandidateDoc(cleanSections, densityStep),
        densityStep,
        80
      );
      activeDensityProfile = densityStep;
      if (compactOcc) {
        pageOccupancy = compactOcc;
        actualPages = compactOcc.pageCount;
      } else {
        const candidatePages = await measurePages(buildCandidateDoc(cleanSections, densityStep), densityStep);
        if (candidatePages !== null) actualPages = candidatePages;
      }
      if (actualPages <= targetPages) break;
    }

    // Phase 5c: Re-try zero-token page-aware redistribution first, then incremental enrichment if still < 80%
    if (
      actualPages !== null &&
      actualPages === targetPages &&
      pageOccupancy &&
      pageOccupancy.lastContentOccupancyPct < 80
    ) {
      const postCompactBalance = await balanceUnderfilledFinalPage({
        sections: cleanSections,
        buildCandidateDoc,
        measureOccupancy,
        targetPages,
        densityProfile: activeDensityProfile,
        currentOccupancy: pageOccupancy,
        targetOccupancyPct: 80,
      });
      if (postCompactBalance.applied) {
        cleanSections = postCompactBalance.sections;
        pageOccupancy = postCompactBalance.occupancy;
        actualPages = postCompactBalance.occupancy.pageCount;
        validation.notes.push(
          `Redistributed "${postCompactBalance.movedSectionHeading}" onto Page ${targetPages} to balance final-page occupancy.`
        );
      }
    }

    if (
      actualPages !== null &&
      actualPages <= targetPages &&
      enrichmentAttempts < 2 &&
      needsEnrichment(pageOccupancy, actualPages)
    ) {
      const enrichStart2 = Date.now();
      await runEnrichmentPass(2 - enrichmentAttempts);
      perfStats.enrichmentMs += Date.now() - enrichStart2;
    }
  }

  // Phase 5b: Bounded AI prose compression (up to 2 passes) while locking ALL mandatory headings & Conclusion
  for (let round = 0; round < 2 && actualPages !== null && actualPages > targetPages; round += 1) {
    compressionAttempts += 1;
    const currentWords = cleanSections.reduce((sum, s) => sum + countWordsInSection(s), 0);
    const ratio = Math.max(0.42, Math.min(0.85, (targetPages / actualPages) * 0.86));
    const targetCompressedWords = Math.max(cleanSections.length * 40, Math.floor(currentWords * ratio));
    const perSecTarget = Math.max(40, Math.floor(targetCompressedWords / Math.max(1, cleanSections.length)));

    emit(
      'generating',
      `Rendered ${actualPages} pages (max ${targetPages}). Tightening prose while keeping all ${cleanSections.length} sections (pass ${round + 1})...`,
      90 + round * 3
    );

    const lockedHeadings = cleanSections.map((s) => s.heading);
    const compressPrompt = `You are Gnanesh AI Document Editor performing STRICT LOSSLESS COMPRESSION.
${langRule}
The document "${docTitle}" rendered to ${actualPages} PDF pages, exceeding the hard maximum of ${targetPages} pages.
Tighten EVERY section concisely so the total prose is roughly ~${targetCompressedWords} words (~${perSecTarget} words per section).

STRICT LOCK RULES:
1. Keep ALL ${lockedHeadings.length} sections in the EXACT same order with these EXACT headings:
${lockedHeadings.map((h, i) => `   ${i + 1}. ${h}`).join('\n')}
2. NEVER delete, merge, skip, or rename any section heading.
3. Preserve key facts, numbers, dates, and the Conclusion.
4. Remove verbosity, redundant phrasing, and repetitive bullets instead of removing topics.
5. Set optional tables/callouts to null if they bloat length; keep essential content intact.

Return ONLY valid JSON:
{
  "sections": [
    {
      "heading": "Exact Heading",
      "summary": "1 brief sentence",
      "paragraphs": ["Tight, informative paragraph..."],
      "bullets": ["Concise key point"]
    }
  ]
}`;

    try {
      const compRes = await invokeAi({
        settings,
        requestedModel,
        temperature: 0.2,
        maxTokens: 4096,
        stageLabel: `document compression pass ${round + 1}`,
        signal,
        messages: [
          { role: 'system', content: compressPrompt },
          {
            role: 'user',
            content: JSON.stringify({
              sections: cleanSections.map((s) => ({
                heading: s.heading,
                summary: s.summary,
                paragraphs: s.paragraphs,
                bullets: s.bullets,
              })),
            }),
          },
        ],
      });
      const compParsed = sanitizeJson(compRes.text);
      const rawCompSections = Array.isArray(compParsed.sections) ? compParsed.sections : [];
      if (rawCompSections.length !== cleanSections.length) {
        // Reject partial output that drops sections
        break;
      }

      const mergedSections = cleanSections.map((orig, i) => {
        const c = rawCompSections[i] || {};
        return {
          ...orig,
          heading: orig.heading, // strictly preserve original heading
          summary: String(c.summary || orig.summary || ''),
          paragraphs: Array.isArray(c.paragraphs) && c.paragraphs.length > 0
            ? c.paragraphs.map(String)
            : orig.paragraphs,
          bullets: Array.isArray(c.bullets) ? c.bullets.map(String) : [],
          callout: round >= 0 ? null : orig.callout,
          table: round >= 1 ? null : orig.table,
          // Preserve diagrams on pass 1 if possible; keep them unless still overflowing on pass 2
          diagram: round >= 1 && actualPages > targetPages + 1 ? null : orig.diagram,
        };
      });

      const compValidation = validateAndSanitizeDocument(
        { sections: mergedSections, designProfile, categoryId },
        groundingContext
      );
      const compCoverage = verifySectionCoverage(compValidation.sections, requiredSections);
      const compHasConclusion = !needsConclusion || hasConclusionSection(compValidation.sections);

      // Only accept compression if mandatory coverage & Conclusion are NOT degraded
      if (compCoverage.missing.length <= coverage.missing.length && compHasConclusion) {
        const compOcc = await measureOccupancy(
          buildCandidateDoc(compValidation.sections, activeDensityProfile),
          activeDensityProfile,
          80
        );
        const compPages = compOcc
          ? compOcc.pageCount
          : await measurePages(buildCandidateDoc(compValidation.sections, activeDensityProfile), activeDensityProfile);
        if (compPages === null || compPages < actualPages) {
          cleanSections = compValidation.sections;
          validation = compValidation;
          coverage = compCoverage;
          if (compOcc) pageOccupancy = compOcc;
          if (compPages !== null) actualPages = compPages;
        }
      } else {
        break;
      }
    } catch {
      break;
    }
  }

  // Final deduplication & Conclusion ordering immediately before TOC construction
  cleanSections = deduplicateSections(cleanSections, {
    notes: validation.notes,
    moveConclusionLast: needsConclusion,
  });
  coverage = verifySectionCoverage(cleanSections, requiredSections);

  const finalHasConclusion = hasConclusionSection(cleanSections);
  const pageLimitVerified = actualPages !== null;
  const pageLimitExceeded = pageLimitVerified && actualPages > targetPages;
  const pageLimitSatisfied = pageLimitVerified ? actualPages <= targetPages : null;
  const minContentOccupancyPct = pageOccupancy?.minContentOccupancyPct ?? null;
  const lastContentOccupancyPct = pageOccupancy?.lastContentOccupancyPct ?? null;
  const underfilledPages = pageOccupancy?.underfilledPages || [];
  const pageFillSatisfied = pageOccupancy
    ? pageOccupancy.allContentPagesFilled80 && actualPages <= targetPages
    : null;

  if (pageLimitExceeded) {
    limitWarning = `Generated PDF is ${actualPages} pages, exceeding the requested ${targetPages}-page maximum. All ${cleanSections.length} sections${finalHasConclusion ? ' including the Conclusion' : ''} were preserved without unreadable shrinking. Reduce the number of requested sections or increase the page limit for an exact fit.`;
  } else if (coverage.missing.length > 0) {
    limitWarning = `Could not verify the following requested section(s) in the final document: ${coverage.missing.join(', ')}.`;
  } else if (allowEnrichment && pageOccupancy && underfilledPages.length > 0) {
    const desc = underfilledPages
      .map((p) => `Page ${p.pageNumber} (${p.occupancyPct}%)`)
      .join(', ');
    limitWarning = `Minimum 80% content-page fill was not reached without filler on: ${desc}. Consider requesting fewer pages or supplying more detail.`;
  }

  const totalWords = cleanSections.reduce((sum, s) => sum + countWordsInSection(s), 0);
  const diagramCount = cleanSections.filter((s) => Boolean(s.diagram)).length;
  const imageCount = cleanSections.filter((s) => Boolean(s.image?.dataUrl)).length;
  const estimatedPages = actualPages || Math.max(
    1,
    Math.ceil(totalWords / detailCfg.wordsPerPage + diagramCount * 0.35 + (targetPages > 6 && cleanSections.length >= 8 ? 1.25 : 0.5))
  );

  emit('assembling', 'Preparing final document structure...', 96);
  const finalToc = cleanSections.map((s, idx) => ({
    index: idx + 1,
    id: s.id,
    heading: stripLeadingSectionNumber(s.heading),
    hasDiagram: Boolean(s.diagram),
    hasImage: Boolean(s.image?.dataUrl),
  }));
  const assembled = {
    title: docTitle,
    subtitle: docSubtitle,
    executiveSummary,
    categoryId,
    categoryName: designProfile.categoryName,
    designProfile,
    tableOfContents: finalToc,
    sections: cleanSections,
    validationNotes: validation.notes,
    metadata: {
      requestedPages: targetPages,
      maxPages: targetPages,
      actualPages,
      estimatedPages,
      pageLimitSatisfied,
      pageLimitExceeded,
      pageLimitVerified,
      pageFillTargetPct: 80,
      pageFillSatisfied,
      minContentOccupancyPct,
      lastContentOccupancyPct,
      underfilledPages,
      pageOccupancy,
      densityProfile: activeDensityProfile,
      requiredSections,
      missingSections: coverage.missing,
      sectionCoverage: coverage,
      hasConclusion: finalHasConclusion,
      compressionAttempts,
      enrichmentAttempts,
      limitWarning,
      totalSections: cleanSections.length,
      totalWords,
      diagramCount,
      imageCount,
      language,
      detailLevel,
      provider: Array.from(providersUsed).join(', '),
      model: modelsUsed,
      performance: {
        ...perfStats,
        totalMs: Date.now() - perfStart,
      },
      generatedAt: new Date().toISOString(),
    },
  };

  emit('ready', limitWarning ? 'Document ready with page-limit notice.' : 'Document ready for preview and download.', 100);
  return assembled;
}

function isPlaceholderValue(val) {
  const s = String(val ?? '').trim();
  if (!s) return true;
  return /^(-+|n\/?a|none|null|undefined|tbd|unknown|\?)$/i.test(s);
}

/**
 * Compute small, incremental word-count enrichment steps scaled strictly to the actual
 * measured PDF occupancy deficit so enrichment never jumps unexpectedly onto an extra page.
 */
export function computeIncrementalEnrichmentPlan({
  pageCount = 1,
  targetPages = 5,
  lastContentOccupancyPct = 0,
  targetOccupancyPct = 80,
} = {}) {
  const pageDeficit = Math.max(0, Number(targetPages) - Number(pageCount));
  const fillDeficitPct = Math.max(0, targetOccupancyPct + 6 - Number(lastContentOccupancyPct));

  if (pageDeficit === 0 && fillDeficitPct <= 15) {
    return { targetTotalWords: 60, maxSections: 1, perSectionWords: 60 };
  }
  if (pageDeficit === 0 && fillDeficitPct <= 35) {
    return { targetTotalWords: 115, maxSections: 2, perSectionWords: 58 };
  }
  if (pageDeficit === 0) {
    return { targetTotalWords: 180, maxSections: 2, perSectionWords: 90 };
  }
  return {
    targetTotalWords: Math.min(260, pageDeficit * 190 + Math.round(fillDeficitPct * 1.5)),
    maxSections: 3,
    perSectionWords: 75,
  };
}

/**
 * Page-aware content redistribution: when the final content page is underfilled (< targetOccupancyPct)
 * at the exact target page count, test moving a single cohesive non-first section onto the final page
 * via pageBreakBefore: true (keeping headings + visuals intact and exact section order).
 * Accepts the best candidate ONLY if pageCount stays strictly === targetPages and minimum/final
 * content-page occupancy strictly improves.
 */
export async function balanceUnderfilledFinalPage({
  sections = [],
  buildCandidateDoc,
  measureOccupancy,
  targetPages,
  densityProfile = 'standard',
  currentOccupancy = null,
  targetOccupancyPct = 80,
} = {}) {
  if (
    !Array.isArray(sections) ||
    sections.length < 3 ||
    !currentOccupancy ||
    currentOccupancy.pageCount > targetPages ||
    currentOccupancy.lastContentOccupancyPct >= targetOccupancyPct
  ) {
    return { applied: false, sections, occupancy: currentOccupancy };
  }

  const fixedPageCount = currentOccupancy.pageCount;
  const baseMin = currentOccupancy.minContentOccupancyPct ?? 0;
  const baseLast = currentOccupancy.lastContentOccupancyPct ?? 0;
  let best = { applied: false, sections, occupancy: currentOccupancy, score: baseMin * 2 + baseLast };

  // Test moving candidate sections from near the end backward (never index 0; skip Conclusion-only break)
  const startIdx = Math.max(1, sections.length - 2);
  const minIdx = Math.max(1, sections.length - 4);
  for (let idx = startIdx; idx >= minIdx; idx -= 1) {
    if (CONCLUSION_HEADING_RE.test(String(sections[idx]?.heading || ''))) continue;
    const candidateSections = sections.map((s, i) => ({
      ...s,
      pageBreakBefore: i === idx ? true : Boolean(s.pageBreakBefore),
    }));
    const occ = await measureOccupancy(
      buildCandidateDoc(candidateSections, densityProfile),
      densityProfile,
      targetOccupancyPct
    );
    if (!occ || occ.pageCount !== fixedPageCount) continue;

    // Never accept a redistribution that drops another content page below target or increases underfilled count
    if (occ.minContentOccupancyPct < Math.min(baseMin, targetOccupancyPct)) continue;
    if ((occ.underfilledPages?.length ?? 0) > (currentOccupancy.underfilledPages?.length ?? 0)) {
      continue;
    }

    const score = occ.minContentOccupancyPct * 2 + occ.lastContentOccupancyPct;
    const improved = occ.allContentPagesFilled80 || score > best.score;

    if (improved && score > best.score) {
      best = {
        applied: true,
        sections: candidateSections,
        occupancy: occ,
        movedSectionIndex: idx,
        movedSectionHeading: sections[idx].heading,
        score,
      };
      if (occ.allContentPagesFilled80) break;
    }
  }

  return best;
}

/**
 * Global pre-render validation stage applied to every document type:
 * - Removes empty / placeholder table rows ("-", "N/A", empty cells)
 * - Removes invalid timeline entries & empty diagrams
 * - Deduplicates repeated paragraphs across sections
 * - Flags/filters out-of-range chronological events when grounding bounds exist
 */
export function validateAndSanitizeDocument(docData, groundingContext = '') {
  const notes = [];
  const palette = docData.designProfile?.palette;
  const seenParagraphs = new Set();
  const seenBullets = new Set();

  // Extract optional chronological bounds from grounding text (e.g., "1931" .. "2015")
  let minBoundYear = null;
  let maxBoundYear = null;
  if (groundingContext) {
    const years = Array.from(groundingContext.matchAll(/\b(1[6-9]\d{2}|20[0-2]\d)\b/g)).map((m) =>
      Number(m[1])
    );
    if (years.length >= 2) {
      minBoundYear = Math.min(...years);
      maxBoundYear = Math.max(...years);
    }
  }

  const sanitizedSections = (docData.sections || []).map((sec) => {
    // 1. Deduplicate paragraphs across sections & strip internal AI placeholder instructions
    const cleanParagraphs = [];
    for (const p of sec.paragraphs || []) {
      const trimmed = String(p || '').trim();
      if (!trimmed) continue;
      if (isPlaceholderText(trimmed)) {
        notes.push(`Removed placeholder instruction in "${sec.heading}".`);
        continue;
      }
      const norm = trimmed.toLowerCase().replace(/\s+/g, ' ');
      if (seenParagraphs.has(norm)) {
        notes.push(`Removed duplicate paragraph in "${sec.heading}".`);
        continue;
      }
      seenParagraphs.add(norm);
      cleanParagraphs.push(trimmed);
    }

    // 2. Clean & deduplicate bullets across sections, plus summary
    const cleanBullets = [];
    for (const b of sec.bullets || []) {
      const trimmed = String(b || '').trim();
      if (!trimmed || isPlaceholderText(trimmed)) continue;
      const normB = trimmed.toLowerCase().replace(/\s+/g, ' ');
      if (seenBullets.has(normB)) {
        notes.push(`Removed duplicate bullet in "${sec.heading}".`);
        continue;
      }
      seenBullets.add(normB);
      cleanBullets.push(trimmed);
    }
    const cleanSummary = isPlaceholderText(sec.summary) ? '' : String(sec.summary || '').trim();

    // 2b. Ensure unlabelled monetary projections in financial sections carry an explicit assumption notice
    const isFinancialSection = /\b(financial|revenue|budget|funding|investment|valuation|forecast|projection|break-?even|roi|pricing|monetization|cost|arr|mrr|profit|margin)\b/i.test(
      String(sec.heading || '')
    );
    const sectionTextAll = [cleanSummary, ...cleanParagraphs, ...cleanBullets, sec.callout?.text || ''].join(' ');
    const hasMonetaryProjection =
      /(?:[$₹€£¥]\s?\d[\d.,]*\s*(?:k|m|b|million|billion|thousand|lakh|crore|\/mo|\/month|per month|annually|annual|yr|year)?|\b\d+(?:\.\d+)?\s*(?:million|billion|lakh|crore)\b)/i.test(
        sectionTextAll
      );
    const hasAssumptionLabel =
      /\b(?:illustrative\s+assumption|illustrative\s+estimate|hypothetical|for\s+illustrative\s+purposes|assumptions?\s*:)/i.test(
        sectionTextAll
      );
    if (isFinancialSection && hasMonetaryProjection && !hasAssumptionLabel) {
      const disclaimer =
        'Note: Monetary figures and financial projections in this section are illustrative assumptions rather than verified real-world data.';
      cleanParagraphs.push(disclaimer);
      notes.push(`Labeled illustrative financial assumptions in "${sec.heading}".`);
    }

    // 3. Clean callouts
    const cleanCallout =
      sec.callout?.text && !isPlaceholderText(sec.callout.text) ? sec.callout : null;

    // 4. Clean tables: remove placeholder-only rows, omit empty tables
    let cleanTable = null;
    if (sec.table?.headers?.length) {
      const validHeaders = sec.table.headers.map((h) => String(h ?? '').trim());
      const validRows = (sec.table.rows || []).filter(
        (row) =>
          Array.isArray(row) &&
          validHeaders.some((_, idx) => !isPlaceholderValue(row[idx]))
      );
      if (validHeaders.length >= 2 && validRows.length > 0) {
        cleanTable = {
          ...sec.table,
          headers: validHeaders,
          rows: validRows.map((r) => validHeaders.map((_, idx) => (isPlaceholderValue(r[idx]) ? '' : String(r[idx]).trim()))),
        };
      } else {
        notes.push(`Omitted empty or placeholder-only table in "${sec.heading}".`);
      }
    }

    // 5. Clean diagrams, duplicate captions & timelines
    let cleanDiagram = null;
    if (sec.diagram?.spec) {
      const spec = { ...sec.diagram.spec };
      if (spec.type === 'timeline' && Array.isArray(spec.events)) {
        spec.events = spec.events.filter((ev) => {
          if (!ev || isPlaceholderValue(ev.date) || isPlaceholderValue(ev.title)) return false;
          if (minBoundYear !== null && maxBoundYear !== null) {
            const yrMatch = String(ev.date).match(/\b(1[6-9]\d{2}|20[0-2]\d)\b/);
            if (yrMatch) {
              const yr = Number(yrMatch[1]);
              if (yr < minBoundYear - 1 || yr > maxBoundYear + 1) {
                notes.push(`Removed out-of-bounds timeline event (${ev.date}) in "${sec.heading}".`);
                return false;
              }
            }
          }
          return true;
        });
      }
      const svg = renderDiagramSvg(spec, palette);
      if (svg) {
        let cleanCaption = stripLeadingFigureLabel(sec.diagram.caption || spec.title || sec.heading);
        if (isPlaceholderText(cleanCaption)) {
          cleanCaption = stripLeadingFigureLabel(spec.title || sec.heading);
        }
        const cleanExplanation = isPlaceholderText(sec.diagram.explanation)
          ? ''
          : String(sec.diagram.explanation || '').trim();
        cleanDiagram = {
          ...sec.diagram,
          caption: cleanCaption || stripLeadingSectionNumber(sec.heading),
          explanation: cleanExplanation,
          spec,
          svg,
        };
      } else {
        notes.push(`Omitted empty/insufficient ${spec.type || 'diagram'} in "${sec.heading}".`);
      }
    }

    // Drop empty/broken raster image placeholders (Document Studio uses pure-SVG visuals)
    const cleanImage =
      sec.image?.dataUrl &&
      /^data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(String(sec.image.dataUrl).trim())
        ? sec.image
        : null;
    if (sec.image && !cleanImage) {
      notes.push(`Removed empty or invalid image placeholder in "${sec.heading}".`);
    }

    return {
      ...sec,
      heading: stripLeadingSectionNumber(sec.heading),
      summary: cleanSummary,
      paragraphs: cleanParagraphs,
      bullets: cleanBullets,
      callout: cleanCallout,
      table: cleanTable,
      diagram: cleanDiagram,
      image: cleanImage,
    };
  });

  // 6. Deduplicate semantically overlapping section headings (keep Conclusion strictly last)
  const dedupedSections = deduplicateSections(sanitizedSections, {
    notes,
    moveConclusionLast: true,
  });

  return { sections: dedupedSections, notes };
}

/**
 * Regenerate a single section without modifying any other sections or their diagrams.
 */
export async function regenerateDocumentSection({
  documentData,
  sectionIndex,
  customInstruction = '',
  settings,
  requestedModel,
  signal,
}) {
  if (!documentData || !Array.isArray(documentData.sections)) {
    const err = new Error('Valid documentData with sections array is required.');
    err.status = 400;
    throw err;
  }
  const idx = Number(sectionIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx >= documentData.sections.length) {
    const err = new Error('Invalid sectionIndex.');
    err.status = 400;
    throw err;
  }

  const target = documentData.sections[idx];
  const prev = idx > 0 ? documentData.sections[idx - 1] : null;
  const next = idx < documentData.sections.length - 1 ? documentData.sections[idx + 1] : null;
  const palette = documentData.designProfile?.palette || getDesignProfile(documentData.categoryId).palette;
  const langRule = buildLanguageInstruction(documentData.metadata?.language || 'auto');

  const prompt = `You are regenerating ONLY Section ${idx + 1} ("${target.heading}") of "${documentData.title}".
${langRule}
Previous section: ${prev ? prev.heading : 'None (first section)'}
Next section: ${next ? next.heading : 'None (final section)'}
${customInstruction ? `User refinement instruction: ${customInstruction}` : 'Improve clarity, depth, and examples while staying consistent with surrounding sections.'}

Return ONLY valid JSON:
{
  "heading": "${String(target.heading).replace(/"/g, '\\"')}",
  "summary": "1-2 sentence summary",
  "paragraphs": ["..."],
  "bullets": ["..."],
  "callout": { "type": "tip|note|warning|highlight", "title": "...", "text": "..." },
  "table": { "title": "...", "headers": ["..."], "rows": [["..."]] }
}
Output ONLY JSON.`;

  let res = await callAiWithFallback({
    settings,
    requestedModel,
    temperature: 0.35,
    maxTokens: 2048,
    signal,
    messages: [
      { role: 'system', content: prompt },
      { role: 'user', content: `Regenerate section: ${target.heading}` },
    ],
  });

  let parsed;
  try {
    parsed = sanitizeJson(res.text);
  } catch {
    res = await callAiWithFallback({
      settings,
      requestedModel,
      temperature: 0.15,
      maxTokens: 2048,
      signal,
      messages: [
        { role: 'system', content: prompt },
        {
          role: 'user',
          content: `Regenerate section: ${target.heading}\nIMPORTANT: Return ONLY strictly valid RFC 8259 JSON with properly escaped quotes and newlines, and no trailing commas.`,
        },
      ],
    });
    parsed = sanitizeJson(res.text);
  }
  // Preserve existing diagram untouched unless explicitly absent
  const updatedSection = {
    ...target,
    heading: String(parsed.heading || target.heading),
    summary: String(parsed.summary || target.summary || ''),
    paragraphs: Array.isArray(parsed.paragraphs) ? parsed.paragraphs.map(String) : target.paragraphs,
    bullets: Array.isArray(parsed.bullets) ? parsed.bullets.map(String) : target.bullets,
    callout: parsed.callout?.text ? parsed.callout : target.callout,
    table: parsed.table?.headers?.length ? parsed.table : target.table,
    diagram: target.diagram
      ? {
          ...target.diagram,
          svg: target.diagram.spec ? renderDiagramSvg(target.diagram.spec, palette) : target.diagram.svg,
        }
      : null,
  };

  return {
    sectionIndex: idx,
    section: updatedSection,
    provider: res.provider,
    model: res.model,
  };
}
