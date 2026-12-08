import { completeOllamaChat } from '../services/ollamaService.js';

const CODING_TERMS_RE =
  /\b(css|html|javascript|js|jsx|ts|tsx|php|python|sql|react|wordpress|elementor|shortcode|flexbox|grid|code|snippet|function|script|api|error|bug|query|style|stylesheet|tag|img\s+tag|src=|alt=)\b/i;

const IMAGE_SUBJECT_RE =
  /\b(image|photo|picture|pic|banner|hero\s*banner|logo|poster|illustration|artwork|wallpaper|background\s*image|icon|thumbnail|avatar|portrait|scene|turbine)\b/i;

const IMAGE_VERB_RE =
  /\b(create|generate|genarate|draw|paint|render|make|design|venum|pannu|panu|kudu|modify|edit|change|update)\b/i;

const EXPLICIT_IMAGE_PHRASE_RE =
  /\b(ai\s*image|generate\s+(?:an?\s+)?image|create\s+(?:an?\s+)?image|make\s+(?:an?\s+)?image|image\s+create|image\s+generate|logo\s+(?:create|generate)|hero\s*banner\s+(?:design|create|generate|venum)|background\s+image\s+venum|business\s+poster|indha\s+image\s+ah\s+modify)\b/i;

/**
 * Determine whether a message is a coding request, an image-generation request, or both.
 * Returns: { isImageRequest: boolean, isBoth: boolean, isEdit: boolean, width: number, height: number }
 */
export function detectImageIntent(message = '', attachments = []) {
  const text = String(message || '').trim();
  const hasUploadedImage =
    Array.isArray(attachments) && attachments.some((a) => a.type === 'uploaded-image');

  const hasCodingTerms = CODING_TERMS_RE.test(text);
  const hasImageSubject = IMAGE_SUBJECT_RE.test(text);
  const hasImageVerb = IMAGE_VERB_RE.test(text);
  const hasExplicitPhrase = EXPLICIT_IMAGE_PHRASE_RE.test(text);

  // Pure coding question about images (e.g. "website hero banner ku CSS code kudu")
  if (hasCodingTerms && !hasExplicitPhrase) {
    // Only treat as 'both' if user explicitly asks to both generate an image AND write code
    const asksBoth =
      /\b(image\s+create|image\s+generate|logo\s+create|banner\s+generate)\b/i.test(text) &&
      /\b(css|html|code|js)\b/i.test(text);
    if (!asksBoth) {
      return { isImageRequest: false, isBoth: false, isEdit: false, width: 1024, height: 1024 };
    }
    return { isImageRequest: true, isBoth: true, isEdit: hasUploadedImage, width: 1024, height: 576 };
  }

  const isEdit =
    hasUploadedImage &&
    (/\b(modify|edit|change|update|make|convert|style|background|add|remove|pannu|panu)\b/i.test(
      text
    ) ||
      hasImageSubject);

  const isImageRequest =
    isEdit || hasExplicitPhrase || (hasImageSubject && hasImageVerb && !hasCodingTerms);

  if (!isImageRequest) {
    return { isImageRequest: false, isBoth: false, isEdit: false, width: 1024, height: 1024 };
  }

  // Choose sensible aspect ratio for banners vs logos/posters
  const isWide = /\b(banner|hero|background|wallpaper|landscape|header|cover)\b/i.test(text);
  const width = 1024;
  const height = isWide ? 576 : 1024;

  const isBoth = hasCodingTerms && hasExplicitPhrase;
  return { isImageRequest: true, isBoth, isEdit, width, height };
}

/**
 * Use local Ollama to combine conversation context + latest Tanglish/Tamil/English request
 * into a clean, detailed English prompt for image generation.
 */
export async function buildImagePromptFromContext({
  ollamaUrl,
  model,
  historyRows = [],
  latestMessage = '',
  isEdit = false,
}) {
  const recentContext = historyRows
    .slice(-6)
    .map((r) => `${r.role === 'user' ? 'User' : 'Assistant'}: ${r.content}`)
    .join('\n');

  const instruction = `Convert the user's latest image ${isEdit ? 'modification' : 'generation'} request (and any relevant earlier context) into ONE concise, vivid English image-generation prompt (max 60 words).
Rules:
- Understand Tamil and Tanglish naturally (e.g. "oru simple nature image create pannu", "wind turbine background irukanum", "professional ah create pannu").
- Combine prior context (e.g., Greentech website hero banner + wind turbine + professional) into one cohesive visual description.
- Include subject, style, lighting, and composition.
- Output ONLY the final English image prompt text, with no quotes, labels, or explanation.`;

  try {
    const prompt = await completeOllamaChat({
      ollamaUrl,
      model,
      temperature: 0.2,
      maxTokens: 140,
      messages: [
        { role: 'system', content: instruction },
        {
          role: 'user',
          content: `Conversation context:\n${recentContext || '(none)'}\n\nLatest request:\n${latestMessage}`,
        },
      ],
    });
    const cleaned = String(prompt || '')
      .replace(/^["']|["']$/g, '')
      .trim();
    if (cleaned.length >= 8) {
      return cleaned;
    }
  } catch {
    // Fallback to raw message if Ollama is unavailable
  }

  return String(latestMessage || 'modern digital illustration').trim();
}
