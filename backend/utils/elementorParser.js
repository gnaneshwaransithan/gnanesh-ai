/**
 * Deterministic Elementor JSON parser and analyzer.
 * Extracts widget IDs, types, actual configured CSS classes (_css_classes / css_classes),
 * custom CSS, typography, colors, responsive settings, and nested hierarchy.
 */

const WIDGET_SELECTOR_HINTS = {
  heading: '.elementor-heading-title',
  'text-editor': '.elementor-text-editor',
  button: '.elementor-button',
  image: 'img',
  icon: '.elementor-icon',
  'icon-box': '.elementor-icon-box-wrapper',
  'image-box': '.elementor-image-box-wrapper',
  divider: '.elementor-divider-separator',
  spacer: '.elementor-spacer-inner',
  form: '.elementor-form',
};

function stripHtml(html = '') {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

/**
 * Extract candidate JSON blocks from raw text (fenced ```json blocks or raw { ... } / [ ... ]).
 */
export function extractJsonCandidates(text = '') {
  const candidates = [];
  const str = String(text || '');

  // 1. Fenced code blocks
  const fencedRe = /```(?:json)?\s*\n([\s\S]*?)```/gi;
  let match;
  while ((match = fencedRe.exec(str)) !== null) {
    candidates.push(match[1].trim());
  }

  // 2. Raw JSON object/array in message
  const firstBrace = str.indexOf('{');
  const lastBrace = str.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(str.slice(firstBrace, lastBrace + 1));
  }

  const firstBracket = str.indexOf('[');
  const lastBracket = str.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    candidates.push(str.slice(firstBracket, lastBracket + 1));
  }

  return candidates;
}

function looksLikeElementorNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'elementor' && Array.isArray(node.content)) return true;
  if (Array.isArray(node.elements)) return true;
  if (node.elType && (node.id || node.widgetType || node.settings)) return true;
  if (Array.isArray(node) && node.some((item) => item && typeof item === 'object' && item.elType)) {
    return true;
  }
  return false;
}

function collectStyleSummary(settings = {}) {
  const interestingKeys = [
    'title_color',
    'color',
    'text_color',
    'button_text_color',
    'background_color',
    'button_background_hover_color',
    'typography_font_family',
    'typography_font_size',
    'typography_font_size_tablet',
    'typography_font_size_mobile',
    'typography_font_weight',
    'align',
    'align_mobile',
    '_padding',
    '_margin',
  ];

  const styles = {};
  for (const key of interestingKeys) {
    if (settings[key] !== undefined && settings[key] !== '' && settings[key] !== null) {
      styles[key] = settings[key];
    }
  }
  return styles;
}

function walkElementorTree(nodes, depth = 0, parentId = null, out = []) {
  const list = Array.isArray(nodes) ? nodes : [nodes];

  for (const node of list) {
    if (!node || typeof node !== 'object') continue;

    if (node.type === 'elementor' && Array.isArray(node.content)) {
      walkElementorTree(node.content, depth, parentId, out);
      continue;
    }

    const settings = node.settings && typeof node.settings === 'object' ? node.settings : {};
    const rawClasses = [settings._css_classes, settings.css_classes]
      .filter((c) => typeof c === 'string' && c.trim())
      .join(' ')
      .trim();
    const cssClasses = rawClasses ? rawClasses.split(/\s+/).filter(Boolean) : [];

    const widgetType = node.widgetType || null;
    const elType = node.elType || (widgetType ? 'widget' : 'unknown');
    const id = node.id || null;

    const textPreview =
      stripHtml(settings.title || settings.text || settings.editor || settings.heading_title || '') ||
      null;

    const innerSelector = widgetType ? WIDGET_SELECTOR_HINTS[widgetType] || null : null;
    const recommendedClassSelectors = cssClasses.map((cls) =>
      innerSelector ? `.${cls} ${innerSelector}` : `.${cls}`
    );

    if (id || widgetType || cssClasses.length > 0 || settings.custom_css) {
      out.push({
        depth,
        parentId,
        id,
        elType,
        widgetType,
        cssClasses,
        innerSelector,
        recommendedClassSelectors,
        textPreview,
        hasCustomCss: Boolean(settings.custom_css && String(settings.custom_css).trim()),
        customCss: settings.custom_css ? String(settings.custom_css).trim() : null,
        styles: collectStyleSummary(settings),
      });
    }

    if (Array.isArray(node.elements) && node.elements.length > 0) {
      walkElementorTree(node.elements, depth + 1, id, out);
    }
  }

  return out;
}

/**
 * Parse text (or attachments) for Elementor JSON.
 * Returns { isElementor: boolean, parseError: string|null, nodes: Array, summaryText: string }
 */
export function parseElementorFromInput(text = '', attachments = []) {
  const sources = [String(text || '')];
  if (Array.isArray(attachments)) {
    for (const att of attachments) {
      if (att?.content) sources.push(String(att.content));
    }
  }

  let sawJsonLike = false;
  let lastParseError = null;

  for (const src of sources) {
    const candidates = extractJsonCandidates(src);
    for (const candidate of candidates) {
      if (
        candidate.includes('"elType"') ||
        candidate.includes('"widgetType"') ||
        candidate.includes('"type": "elementor"') ||
        candidate.includes('"type":"elementor"')
      ) {
        sawJsonLike = true;
      }

      try {
        const parsed = JSON.parse(candidate);
        if (looksLikeElementorNode(parsed)) {
          const nodes = walkElementorTree(parsed);
          return {
            isElementor: true,
            parseError: null,
            nodes,
            summaryText: formatElementorSummary(nodes),
          };
        }
      } catch (err) {
        if (sawJsonLike) {
          lastParseError = err.message;
        }
      }
    }
  }

  if (sawJsonLike && lastParseError) {
    return {
      isElementor: true,
      parseError: lastParseError,
      nodes: [],
      summaryText: `ELEMENTOR JSON PARSE ERROR: The supplied JSON appears to be Elementor data but failed to parse (${lastParseError}). Ask the user to check for missing brackets/quotes or truncated JSON.`,
    };
  }

  return {
    isElementor: false,
    parseError: null,
    nodes: [],
    summaryText: '',
  };
}

/**
 * Find the most recent valid Elementor JSON in conversation history if the current message has none.
 */
export function findElementorInHistory(historyRows = []) {
  for (let i = historyRows.length - 1; i >= 0; i -= 1) {
    const row = historyRows[i];
    if (row.role !== 'user') continue;
    let attachments = [];
    if (row.attachments_json) {
      try {
        attachments = JSON.parse(row.attachments_json);
      } catch {
        attachments = [];
      }
    }
    const parsed = parseElementorFromInput(row.content, attachments);
    if (parsed.isElementor && !parsed.parseError && parsed.nodes.length > 0) {
      return parsed;
    }
  }
  return null;
}

export function formatElementorSummary(nodes = []) {
  if (!nodes.length) return 'Elementor JSON detected, but no widgets/containers were found.';

  const lines = [
    `DETERMINISTIC ELEMENTOR JSON ANALYSIS (${nodes.length} element(s) extracted from actual JSON — USE THESE EXACT IDs AND CLASSES ONLY):`,
  ];

  for (const n of nodes.slice(0, 40)) {
    const indent = '  '.repeat(Math.min(n.depth, 4));
    const kind = n.widgetType ? `widget:${n.widgetType}` : n.elType;
    const classesPart =
      n.cssClasses.length > 0
        ? `configuredClasses=[${n.cssClasses.map((c) => `.${c}`).join(', ')}]`
        : 'configuredClasses=[NONE]';
    const selectorPart =
      n.recommendedClassSelectors.length > 0
        ? `exactSelectors=[${n.recommendedClassSelectors.join(', ')}]`
        : n.innerSelector
          ? `elementorSelector="selector ${n.innerSelector}"`
          : 'elementorSelector="selector"';
    const textPart = n.textPreview ? `text="${n.textPreview}"` : '';
    const styleKeys = Object.keys(n.styles);
    const stylesPart = styleKeys.length > 0 ? `styles=${JSON.stringify(n.styles)}` : '';
    const customCssPart = n.hasCustomCss ? `existingCustomCss=${JSON.stringify(n.customCss)}` : '';

    lines.push(
      `${indent}- [${kind}] id="${n.id || 'none'}" ${classesPart} ${selectorPart} ${textPart} ${stylesPart} ${customCssPart}`.trim()
    );
  }

  return lines.join('\n');
}
