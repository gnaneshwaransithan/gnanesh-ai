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
  findChromeExecutable,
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
 * Call active AI provider (Gemini or Ollama) with safe fallback to local Ollama ONLY
 * when Gemini returns a 429 quota error and a local Ollama model is already available.
 */
async function callAiWithFallback({
  settings,
  requestedModel,
  messages,
  temperature = 0.3,
  maxTokens = 2048,
  signal,
}) {
  if (signal?.aborted) {
    const err = new Error('Document generation was cancelled.');
    err.name = 'AbortError';
    throw err;
  }

  const model = resolveModelForProvider(requestedModel, settings.defaultModel);
  try {
    const text = await completeAIChat({
      ollamaUrl: settings.ollamaUrl,
      model,
      messages,
      temperature,
      maxTokens,
      signal,
    });
    return { text, provider: getActiveProvider(), model };
  } catch (err) {
    if (err.name === 'AbortError' || signal?.aborted) throw err;

    if (isQuotaError(err) && getActiveProvider() === 'gemini') {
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
          maxTokens,
          signal,
        });
        return { text, provider: 'ollama-fallback', model: fallbackModel };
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
  brief: { wordsPerPage: 260, paragraphsPerSection: '2-3', maxTokens: 2048, sectionFactor: 0.9 },
  concise: { wordsPerPage: 260, paragraphsPerSection: '2-3', maxTokens: 2048, sectionFactor: 0.9 },
  standard: { wordsPerPage: 340, paragraphsPerSection: '3-4', maxTokens: 3072, sectionFactor: 1.05 },
  detailed: { wordsPerPage: 420, paragraphsPerSection: '4-5', maxTokens: 4096, sectionFactor: 1.2 },
  comprehensive: { wordsPerPage: 500, paragraphsPerSection: '5-6', maxTokens: 4096, sectionFactor: 1.45 },
};

function getDetailConfig(detailLevel = 'detailed') {
  return DETAIL_LEVEL_CONFIG[String(detailLevel || 'detailed').toLowerCase()] || DETAIL_LEVEL_CONFIG.detailed;
}

function computeSectionPlanCount(requestedPages = 5, detailLevel = 'detailed') {
  const pages = Math.max(1, Number(requestedPages) || 5);
  const cfg = getDetailConfig(detailLevel);
  if (pages <= 2) return 3;
  if (pages <= 5) return Math.max(5, Math.round(pages * cfg.sectionFactor));
  return Math.max(8, Math.round(pages * cfg.sectionFactor));
}

async function measureRenderedPdfPages(docData) {
  if (!findChromeExecutable()) return null;
  try {
    const html = await buildDocumentHtml(docData, { allowExternalPortrait: false });
    const buf = await renderHtmlToPdfWithChrome(html);
    const pdf = await PDFDocument.load(buf);
    return pdf.getPageCount();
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
async function fetchBiographicalGrounding(instructions = '') {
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
    const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
      cleaned
    )}&srlimit=1&format=json`;
    const searchRes = await fetch(searchUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': 'GnaneshAI-DocumentStudio/1.0 (local-personal-assistant)' },
    });
    if (!searchRes.ok) return '';
    const searchData = await searchRes.json();
    const pageTitle = searchData?.query?.search?.[0]?.title;
    if (!pageTitle) return '';

    const extractUrl = `https://en.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&exchars=4500&titles=${encodeURIComponent(
      pageTitle
    )}&format=json`;
    const extRes = await fetch(extractUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': 'GnaneshAI-DocumentStudio/1.0 (local-personal-assistant)' },
    });
    if (!extRes.ok) return '';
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
  settings,
  requestedModel,
  signal,
  onProgress,
}) {
  const emit = (stage, message, percent, extra = {}) => {
    onProgress?.({ stage, message, percent, ...extra });
  };

  // Step 1: Analyze topic & select design profile
  emit('analyzing', 'Analyzing topic and detecting document category...', 8);
  const categoryId = detectDocumentCategory(instructions, documentType);
  const designProfile = getDesignProfile(categoryId, designStyle);
  const targetPages = Math.max(1, Number(requestedPages) || 5);
  const detailCfg = getDetailConfig(detailLevel);
  const targetSections = computeSectionPlanCount(targetPages, detailLevel);
  const wordsPerSection = Math.max(240, Math.round((targetPages * detailCfg.wordsPerPage) / targetSections));
  const allowedVisuals = allowedDiagramTypesFromOptions({
    includeDiagrams,
    includeMindMaps,
    includeRoadmaps,
    includeIllustrations,
    designProfile,
  });
  const langRule = buildLanguageInstruction(language);
  const groundingContext =
    categoryId === 'biography' ? await fetchBiographicalGrounding(instructions) : '';

  const biographyRule =
    categoryId === 'biography'
      ? `\nBIOGRAPHY COVERAGE RULE: Cover the COMPLETE life chronologically from birth, childhood, education, early career, peak leadership/achievements, post-retirement/post-presidency teaching & writings, up to final years and death (never stop mid-career!).`
      : '';

  // Step 2: Generate detailed outline (hierarchical Chapter -> Subsection for >10 pages)
  emit('planning', `Planning ${targetSections}-section ${designProfile.categoryName} structure (${targetPages} target pages)...`, 16, {
    categoryId,
    categoryName: designProfile.categoryName,
  });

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
Target Length: ${targetPages} pages organized into ${chapterCount} major chapters.${biographyRule}${groundingContext}

Return ONLY valid JSON:
{
  "title": "Specific Document Title",
  "subtitle": "Concise descriptive subtitle",
  "executiveSummary": "3-4 sentence overview of the entire document",
  "chapters": [
    { "heading": "Chapter Title", "focus": "Key scope of this chapter" }
  ]
}
Create exactly ${chapterCount} distinct, chronological/logical chapters. Output ONLY JSON.`;

    const chRes = await callAiWithFallback({
      settings,
      requestedModel,
      temperature: 0.25,
      maxTokens: 2048,
      signal,
      messages: [
        { role: 'system', content: chapterOutlinePrompt },
        { role: 'user', content: instructions },
      ],
    });
    const chOutline = sanitizeJson(chRes.text);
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
Allowed Diagram Types: ${allowedVisuals.length > 0 ? allowedVisuals.join(', ') : 'none'}.${groundingContext}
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
IMPORTANT: Return EXACTLY ${subsPerChapter} distinct sections in the "sections" array.`;
      const subRes = await callAiWithFallback({
        settings,
        requestedModel,
        temperature: 0.25,
        maxTokens: 2048,
        signal,
        messages: [
          { role: 'system', content: subPrompt },
          { role: 'user', content: `Topic: ${instructions}\nExpand chapter: ${ch.heading}` },
        ],
      });
      const parsedSubs = sanitizeJson(subRes.text);
      if (Array.isArray(parsedSubs.sections)) {
        plannedSections.push(...parsedSubs.sections);
      }
    }
  } else {
    const outlinePrompt = `You are Gnanesh AI Document Architect.
${langRule}
Document Category: ${designProfile.categoryName}
Layout Focus: ${designProfile.layoutNotes}
Target Page Count: ${targetPages} pages (~${targetSections} distinct sections, ~${wordsPerSection} words each).
Allowed Diagram Types: ${allowedVisuals.length > 0 ? allowedVisuals.join(', ') : 'none'}.${biographyRule}${groundingContext}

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
1. Create exactly ${targetSections} distinct, non-overlapping sections tailored specifically to the user's topic.
2. NEVER repeat topics across sections.
3. Assign relevant diagramType values only where visuals genuinely clarify the topic (at least 1–3 diagrams when allowedVisuals is non-empty).
4. Output ONLY JSON.`;

    const outlineRes = await callAiWithFallback({
      settings,
      requestedModel,
      temperature: 0.25,
      maxTokens: 2048,
      signal,
      messages: [
        { role: 'system', content: outlinePrompt },
        { role: 'user', content: instructions },
      ],
    });

    let outline;
    try {
      outline = sanitizeJson(outlineRes.text);
    } catch {
      throw new Error('Failed to parse document outline from AI response. Please try again.');
    }

    plannedSections = Array.isArray(outline.sections) ? outline.sections : [];
    docTitle = String(outline.title || 'Untitled Document').trim();
    docSubtitle = String(outline.subtitle || '').trim();
    executiveSummary = String(outline.executiveSummary || '').trim();
  }

  if (plannedSections.length === 0) {
    throw new Error('AI returned an empty document outline. Please refine your prompt and retry.');
  }

  // Step 3 & 4: Generate sections sequentially with continuity & diagrams
  const generatedSections = [];
  const providersUsed = new Set();
  let modelsUsed = resolveModelForProvider(requestedModel, settings.defaultModel);
  let previousSummary = executiveSummary || docTitle;

  const generateOneSection = async (plan, idx, totalCount) => {
    const requestedDiagram =
      plan.diagramType && plan.diagramType !== 'none' && SUPPORTED_DIAGRAM_TYPES.includes(plan.diagramType) && allowedVisuals.includes(plan.diagramType)
        ? plan.diagramType
        : null;

    const sectionPrompt = `You are writing Section ${idx + 1} of ${totalCount} for "${docTitle}" (${designProfile.categoryName}).
${langRule}
Detail Level: ${detailLevel}. Write ${detailCfg.paragraphsPerSection} substantive paragraphs (~${wordsPerSection} words total) with concrete explanations, real facts, and practical examples—never filler or repetition.
Previous Section Context (do NOT repeat this, build forward from it): ${previousSummary}
${groundingContext}

Current Section Plan:
- Heading: ${plan.heading}
- Purpose: ${plan.purpose || ''}
- Key Points: ${(plan.keyPoints || []).join('; ')}
- Diagram Requested: ${requestedDiagram || 'none'}

Return ONLY valid JSON:
{
  "heading": "${String(plan.heading || `Section ${idx + 1}`).replace(/"/g, '\\"')}",
  "summary": "1-2 sentence summary for continuity",
  "paragraphs": ["Substantive paragraph 1...", "Substantive paragraph 2...", "Substantive paragraph 3...", "Substantive paragraph 4..."],
  "bullets": ["Actionable point 1", "Actionable point 2", "Actionable point 3"],
  "callout": { "type": "tip|note|warning|highlight|quote", "title": "Callout Title", "text": "Concise key insight" },
  "codeBlock": { "language": "javascript|php|html|css|python", "caption": "Optional code example caption", "code": "Optional concise code snippet if relevant" },
  "table": { "title": "Optional Table Title", "headers": ["Col 1", "Col 2"], "rows": [["Val 1", "Val 2"]] }${
    requestedDiagram
      ? `,
  "diagramCaption": "Figure caption explaining what the diagram illustrates",
  "diagramExplanation": "2-3 sentence explanation connecting the diagram to this section",
  "diagramSpec": { "type": "${requestedDiagram}", "title": "Diagram Title", ...structured fields for ${requestedDiagram} }`
      : ''
  }
}
Diagram schemas:
- cycle: { "type": "cycle", "title": "...", "center": "...", "stages": [{ "step": "1", "label": "Seed", "detail": "Dormant embryo" }] }
- roadmap: { "type": "roadmap", "title": "...", "stages": [{ "phase": "...", "title": "...", "items": ["..."] }] }
- mindmap: { "type": "mindmap", "title": "...", "center": "...", "branches": [{ "label": "...", "children": ["..."] }] }
- flowchart: { "type": "flowchart", "title": "...", "nodes": [{ "id": "1", "label": "...", "type": "start|process|decision|end" }], "edges": [{ "from": "1", "to": "2", "label": "" }] }
- architecture: { "type": "architecture", "title": "...", "layers": [{ "name": "...", "components": ["..."] }] }
- timeline: { "type": "timeline", "title": "...", "events": [{ "date": "...", "title": "...", "description": "..." }] }
- hierarchy: { "type": "hierarchy", "title": "...", "root": { "label": "...", "children": [{ "label": "...", "children": ["..."] }] } }
- comparison: { "type": "comparison", "title": "...", "columns": ["A", "B"], "rows": [{ "feature": "...", "values": ["...", "..."] }] }
- bar_chart: { "type": "bar_chart", "title": "...", "unit": "", "bars": [{ "label": "...", "value": 42 }] }
- pie_chart: { "type": "pie_chart", "title": "...", "slices": [{ "label": "...", "value": 60 }] }
- infographic: { "type": "infographic", "title": "...", "cards": [{ "metric": "...", "label": "...", "detail": "..." }] }
Output ONLY valid JSON. Escape all double quotes (\\") and newlines (\\n) inside string values; no trailing commas.`;

    let secRes = await callAiWithFallback({
      settings,
      requestedModel,
      temperature: 0.3,
      maxTokens: detailCfg.maxTokens,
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
      secRes = await callAiWithFallback({
        settings,
        requestedModel,
        temperature: 0.15,
        maxTokens: detailCfg.maxTokens,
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

    let diagram = null;
    if (requestedDiagram && parsedSec.diagramSpec && typeof parsedSec.diagramSpec === 'object') {
      const spec = { ...parsedSec.diagramSpec, type: requestedDiagram };
      const svg = renderDiagramSvg(spec, designProfile.palette);
      if (svg) {
        diagram = {
          type: requestedDiagram,
          title: spec.title || plan.heading,
          caption: String(parsedSec.diagramCaption || spec.title || plan.heading),
          explanation: String(parsedSec.diagramExplanation || ''),
          spec,
          svg,
        };
      }
    }

    return {
      id: `sec-${idx + 1}-${crypto.randomUUID().slice(0, 6)}`,
      heading: String(parsedSec.heading || plan.heading),
      summary: String(parsedSec.summary || ''),
      paragraphs: Array.isArray(parsedSec.paragraphs) ? parsedSec.paragraphs.map(String) : [],
      bullets: Array.isArray(parsedSec.bullets) ? parsedSec.bullets.map(String) : [],
      callout: parsedSec.callout?.text ? parsedSec.callout : null,
      codeBlock: parsedSec.codeBlock?.code ? parsedSec.codeBlock : null,
      table: parsedSec.table?.headers?.length ? parsedSec.table : null,
      diagram,
    };
  };

  for (let i = 0; i < plannedSections.length; i += 1) {
    const plan = plannedSections[i];
    const pct = 22 + Math.round(((i + 1) / plannedSections.length) * 58);
    emit(
      'generating',
      `Generating section ${i + 1} of ${plannedSections.length}: ${plan.heading}`,
      pct,
      { currentSection: i + 1, totalSections: plannedSections.length }
    );

    const sectionObj = await generateOneSection(plan, i, plannedSections.length);
    generatedSections.push(sectionObj);
    previousSummary = sectionObj.summary || `${sectionObj.heading}: ${(sectionObj.paragraphs[0] || '').slice(0, 160)}`;
  }

  emit('designing', 'Validating content consistency, tables, and diagrams...', 84);
  let validation = validateAndSanitizeDocument(
    { sections: generatedSections, designProfile, categoryId },
    groundingContext
  );
  let cleanSections = validation.sections;

  // Step 5: Actual rendered PDF page-count check & non-repetitive continuation loop (up to 2 rounds)
  let actualPages = await measureRenderedPdfPages({
    title: docTitle,
    subtitle: docSubtitle,
    executiveSummary,
    categoryId,
    categoryName: designProfile.categoryName,
    designProfile,
    sections: cleanSections,
  });

  for (let round = 0; round < 2; round += 1) {
    if (!(targetPages >= 5 && actualPages !== null && actualPages < Math.floor(targetPages * 0.9))) {
      break;
    }
    const deficit = targetPages - actualPages;
    const extraCount = Math.min(10, Math.max(3, Math.ceil(deficit * 1.15)));
    emit(
      'generating',
      `Rendered ${actualPages} pages (target ${targetPages}). Adding ${extraCount} deep-dive sections (pass ${round + 1})...`,
      86 + round * 4
    );

    const existingHeadings = cleanSections.map((s) => s.heading).join('; ');
    const continuationPrompt = `The current document "${docTitle}" rendered to ${actualPages} pages, below the requested ${targetPages} pages.
Plan EXACTLY ${extraCount} NEW, non-overlapping sections (detailed case studies, historical/technical deep dives, practical applications, or reference analyses) that are NOT already covered in: [${existingHeadings}].
Allowed Diagram Types: ${allowedVisuals.length > 0 ? allowedVisuals.join(', ') : 'none'}.${groundingContext}
Return ONLY valid JSON:
{ "sections": [{ "heading": "...", "purpose": "...", "keyPoints": ["..."], "diagramType": "none" }] }`;

    try {
      const contRes = await callAiWithFallback({
        settings,
        requestedModel,
        temperature: 0.25,
        maxTokens: 2048,
        signal,
        messages: [
          { role: 'system', content: continuationPrompt },
          { role: 'user', content: `Topic: ${instructions}` },
        ],
      });
      const contParsed = sanitizeJson(contRes.text);
      const extraPlans = Array.isArray(contParsed.sections) ? contParsed.sections.slice(0, extraCount) : [];
      if (extraPlans.length === 0) break;
      for (let eIdx = 0; eIdx < extraPlans.length; eIdx += 1) {
        const extraSec = await generateOneSection(
          extraPlans[eIdx],
          cleanSections.length + eIdx,
          cleanSections.length + extraPlans.length
        );
        generatedSections.push(extraSec);
        previousSummary = extraSec.summary || previousSummary;
      }
      validation = validateAndSanitizeDocument(
        { sections: generatedSections, designProfile, categoryId },
        groundingContext
      );
      cleanSections = validation.sections;
      actualPages = await measureRenderedPdfPages({
        title: docTitle,
        subtitle: docSubtitle,
        executiveSummary,
        categoryId,
        categoryName: designProfile.categoryName,
        designProfile,
        sections: cleanSections,
      });
    } catch {
      break;
    }
  }

  const totalWords = cleanSections.reduce((sum, s) => sum + countWordsInSection(s), 0);
  const diagramCount = cleanSections.filter((s) => Boolean(s.diagram)).length;
  const estimatedPages = actualPages || Math.max(
    1,
    Math.ceil(totalWords / detailCfg.wordsPerPage + diagramCount * 0.45 + 1)
  );

  emit('assembling', 'Preparing final document structure...', 96);
  const assembled = {
    title: docTitle,
    subtitle: docSubtitle,
    executiveSummary,
    categoryId,
    categoryName: designProfile.categoryName,
    designProfile,
    tableOfContents: cleanSections.map((s, idx) => ({
      index: idx + 1,
      id: s.id,
      heading: s.heading,
      hasDiagram: Boolean(s.diagram),
    })),
    sections: cleanSections,
    validationNotes: validation.notes,
    metadata: {
      requestedPages: targetPages,
      actualPages,
      estimatedPages,
      totalSections: cleanSections.length,
      totalWords,
      diagramCount,
      language,
      detailLevel,
      provider: Array.from(providersUsed).join(', '),
      model: modelsUsed,
      generatedAt: new Date().toISOString(),
    },
  };

  emit('ready', 'Document ready for preview and download.', 100);
  return assembled;
}

function isPlaceholderValue(val) {
  const s = String(val ?? '').trim();
  if (!s) return true;
  return /^(-+|n\/?a|none|null|undefined|tbd|unknown|\?)$/i.test(s);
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
    // 1. Deduplicate paragraphs across sections
    const cleanParagraphs = [];
    for (const p of sec.paragraphs || []) {
      const trimmed = String(p || '').trim();
      if (!trimmed) continue;
      const norm = trimmed.toLowerCase().replace(/\s+/g, ' ');
      if (seenParagraphs.has(norm)) {
        notes.push(`Removed duplicate paragraph in "${sec.heading}".`);
        continue;
      }
      seenParagraphs.add(norm);
      cleanParagraphs.push(trimmed);
    }

    // 2. Clean bullets
    const cleanBullets = (sec.bullets || []).map((b) => String(b || '').trim()).filter((b) => !isPlaceholderValue(b));

    // 3. Clean tables: remove placeholder-only rows, omit empty tables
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

    // 4. Clean diagrams & timelines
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
        cleanDiagram = { ...sec.diagram, spec, svg };
      } else {
        notes.push(`Omitted empty/insufficient ${spec.type || 'diagram'} in "${sec.heading}".`);
      }
    }

    return {
      ...sec,
      paragraphs: cleanParagraphs,
      bullets: cleanBullets,
      table: cleanTable,
      diagram: cleanDiagram,
    };
  });

  return { sections: sanitizedSections, notes };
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
