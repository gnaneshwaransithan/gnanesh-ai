/**
 * Deterministic local prompt director for Cloudflare Workers AI Leonardo Phoenix 1.0.
 * Zero external/paid API calls (never calls Gemini).
 * Preserves original prompts verbatim, supports English/Tamil/Tanglish, keeps negative
 * prompts strictly separate, and adds conservative subject/composition safeguards.
 */

export const DEFAULT_PHOENIX_NEGATIVE_PROMPT =
  'duplicate faces, extra limbs, malformed hands, distorted anatomy, blurry details, unwanted text, watermark, signature';

export const MAX_PHOENIX_NEGATIVE_PROMPT_CHARS = 1024;

const TAMIL_SCRIPT_RE = /[\u0B80-\u0BFF]/;
const TANGLISH_CUE_RE =
  /\b(murugan|murugar|valli|deivanai|devayanai|kadavul|kovil|mayil|vel|theivam|padam|oru|udan|nadu|alagu|saami|swamy|amman|shiva|sivan|ganesha|vinayagar|pillaiyar|lakshmi|saraswati|hanuman|rama|krishna|seetha|sita|amma|appa|thiru|thiruvizha|deepam|vilakku|poojai)\b/i;

const MURUGAN_RE = /(?:\b(?:murugan|murugar|subramanya|subramanian|kartikeya|karthikeya|skanda|shanmuga|arugam|velavan|kanda)\b|முருகன்|முருகர்)/i;
const VALLI_RE = /(?:\bvalli\b|வள்ளி)/i;
const DEIVANAI_RE = /(?:\b(?:deivanai|devayanai|deivayanai|devasena)\b|தெய்வானை|தெவயானை)/i;

const STYLE_ENHANCEMENTS = Object.freeze({
  Photorealistic: 'photorealistic rendering, natural skin and material textures, crisp focus',
  '3D Render': 'clean 3D render, physically based lighting, refined materials',
  'Anime / Manga': 'crisp anime illustration, clean line art, balanced cel shading',
  'Concept Art': 'detailed concept art illustration, cohesive atmospheric depth',
  'Digital Painting': 'refined digital painting, expressive controlled brushwork',
  Minimalist: 'minimalist composition, clean negative space, balanced visual hierarchy',
  Cinematic: 'cinematic framing, balanced dramatic lighting, sharp focal clarity',
});

export function detectPromptLanguageHint(prompt) {
  const text = String(prompt || '');
  if (TAMIL_SCRIPT_RE.test(text)) return 'tamil';
  if (TANGLISH_CUE_RE.test(text)) return 'tanglish';
  return 'english';
}

export function mergeNegativePrompts(userNegativePrompt = '', defaultNegativePrompt = DEFAULT_PHOENIX_NEGATIVE_PROMPT) {
  const parts = [];
  const seen = new Set();
  const pushUnique = (raw) => {
    for (const token of String(raw || '').split(',')) {
      const clean = token.trim();
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      parts.push(clean);
    }
  };
  pushUnique(userNegativePrompt);
  pushUnique(defaultNegativePrompt);
  // Join whole tokens only — never slice mid-word so negative instructions stay meaningful.
  const out = [];
  let len = 0;
  for (const part of parts) {
    const nextLen = len === 0 ? part.length : len + 2 + part.length;
    if (nextLen > MAX_PHOENIX_NEGATIVE_PROMPT_CHARS) break;
    out.push(part);
    len = nextLen;
  }
  return out.join(', ');
}

function appendIfMissing(base, addition, guardTerms = []) {
  const lower = base.toLowerCase();
  if (guardTerms.some((t) => lower.includes(t.toLowerCase()))) return base;
  return base ? `${base}, ${addition}` : addition;
}

/**
 * Deterministically compose a Phoenix prompt while strictly preserving the user's
 * original prompt, language, character count, positions, attributes, and composition.
 */
export function directPhoenixPrompt({
  prompt,
  negativePrompt = '',
  stylePreset = '',
  aspectRatio = '1:1',
  maxPromptChars = 2048,
} = {}) {
  const originalPrompt = String(prompt || '').trim();
  const languageHint = detectPromptLanguageHint(originalPrompt);
  const additions = [];
  const safeguardsApplied = [];

  const hasMurugan = MURUGAN_RE.test(originalPrompt);
  const hasValli = VALLI_RE.test(originalPrompt);
  const hasDeivanai = DEIVANAI_RE.test(originalPrompt);

  if (hasMurugan && hasValli && hasDeivanai) {
    safeguardsApplied.push('murugan_valli_deivanai_trinity');
    additions.push(
      'strictly three principal figures total: Lord Murugan, Goddess Valli, and Goddess Deivanai standing as three distinct separate individuals',
      'keep Lord Murugan as the central figure if specified, with Valli and Deivanai positioned distinctly on separate sides without merging or swapping identities',
      'faithfully preserve all user-requested attire, crowns, ornaments, expressions, Vel, peacock, and temple setting without adding extra people or unrelated deities'
    );
  } else if (hasMurugan && (hasValli || hasDeivanai)) {
    safeguardsApplied.push('devotional_two_figure_preservation');
    additions.push(
      'strictly preserve the exact requested deities as distinct separate individuals without replacing identities or inventing extra figures'
    );
  }

  const normalizedStyle = String(stylePreset || '').trim();
  if (normalizedStyle && Object.hasOwn(STYLE_ENHANCEMENTS, normalizedStyle)) {
    const stylePhrase = STYLE_ENHANCEMENTS[normalizedStyle];
    if (!originalPrompt.toLowerCase().includes(normalizedStyle.toLowerCase())) {
      additions.push(stylePhrase);
    }
  }

  let composed = originalPrompt;
  let safeguardsSkippedReason = null;
  for (const clause of additions) {
    const candidate = appendIfMissing(composed, clause, [clause.slice(0, 28)]);
    if (candidate.length <= maxPromptChars) {
      composed = candidate;
    } else {
      safeguardsSkippedReason = 'prompt_length_limit';
    }
  }

  // Keep negative prompt strictly separate from positive prompt.
  const effectiveNegativePrompt = mergeNegativePrompts(negativePrompt);

  const enhanced = composed !== originalPrompt;

  return {
    originalPrompt,
    enhancedPrompt: composed,
    negativePrompt: effectiveNegativePrompt,
    enhanced,
    languageHint,
    aspectRatio: String(aspectRatio || '1:1'),
    safeguardsApplied,
    ...(safeguardsSkippedReason ? { safeguardsSkippedReason } : {}),
    directorModel: 'local-phoenix-deterministic-v1',
  };
}
