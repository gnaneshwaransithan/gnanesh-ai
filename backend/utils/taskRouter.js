import { detectImageIntent } from './imageIntent.js';
import { findElementorInHistory, parseElementorFromInput } from './elementorParser.js';
import { extractUrlsFromMessage } from '../services/webFetchService.js';

/**
 * Classify the user's request into a specific task type and extract deterministic Elementor context.
 */
export function routeTask({ message = '', attachments = [], historyRows = [] }) {
  const text = String(message || '').trim();

  // 1. Check Elementor JSON in current message/attachments, or in recent conversation history
  const currentElementor = parseElementorFromInput(text, attachments);
  const historyElementor = !currentElementor.isElementor
    ? findElementorInHistory(historyRows)
    : null;
  const elementor = currentElementor.isElementor ? currentElementor : historyElementor;

  // 2. Check Image Generation / Editing (strictly separated from CSS/Elementor analysis)
  const isElementorAnalysisAsk =
    /\b(elementor|widget\s+analyse|json\s+(?:full\s+ah\s+)?analyse|class\s+name|css\s+kudu|hover\s+effect|font\s+size)\b/i.test(
      text
    );
  const imageIntent = isElementorAnalysisAsk
    ? { isImageRequest: false, isBoth: false, isEdit: false, width: 1024, height: 1024 }
    : detectImageIntent(text, attachments);

  if (imageIntent.isImageRequest) {
    return {
      taskType: imageIntent.isEdit ? 'image_edit' : 'image_generation',
      imageIntent,
      elementor,
      fromHistory: Boolean(historyElementor && !currentElementor.isElementor),
    };
  }

  // 3. Elementor Analysis / Elementor CSS
  if (elementor && elementor.isElementor) {
    return {
      taskType: 'elementor_analysis',
      imageIntent,
      elementor,
      fromHistory: Boolean(historyElementor && !currentElementor.isElementor),
    };
  }

  // 3b. Website URL Analysis (outside code/JSON blocks)
  const urls = extractUrlsFromMessage(text);
  if (urls.length > 0) {
    return {
      taskType: 'url_analysis',
      urls,
      imageIntent,
      elementor: null,
      fromHistory: false,
    };
  }

  // 4. Debugging / Error Logs
  if (
    /\b(bug|error|exception|stack\s*trace|work\s+aagala|work\s+agala|thappu|problem\s+iruku|fix\s+pannu|correct\s+panni)\b/i.test(
      text
    )
  ) {
    return { taskType: 'code_debug', imageIntent, elementor: null, fromHistory: false };
  }

  // 5. WordPress / PHP
  if (/\b(wordpress|wp|woocommerce|elementor|php|shortcode|hook|filter|functions\.php)\b/i.test(text)) {
    return { taskType: 'wordpress_php', imageIntent, elementor: null, fromHistory: false };
  }

  // 6. CSS / Styling / Responsive
  if (
    /\b(css|style|colour|color|hover|font\s*size|responsive|mobile\s+la|flexbox|grid|margin|padding)\b/i.test(
      text
    )
  ) {
    return { taskType: 'css_generation', imageIntent, elementor: null, fromHistory: false };
  }

  // 7. Optimization
  if (/\b(optimi[sz]e|fast\s+ah|performance|refactor|slow|improve\s+pannu)\b/i.test(text)) {
    return { taskType: 'code_optimization', imageIntent, elementor: null, fromHistory: false };
  }

  // 8. Explanation
  if (/\b(explain|na\s+enna|epdi\s+work|puriyura\s+mari|simple\s+ah\s+sollu)\b/i.test(text)) {
    return { taskType: 'code_explanation', imageIntent, elementor: null, fromHistory: false };
  }

  // 9. General Code Generation
  if (
    /\b(html|javascript|js|react|node|express|python|sql|query|api|function|component|code|script|website)\b/i.test(
      text
    ) ||
    /```/.test(text)
  ) {
    return { taskType: 'code_generation', imageIntent, elementor: null, fromHistory: false };
  }

  // 10. Conversational Chat
  return { taskType: 'conversation', imageIntent, elementor: null, fromHistory: false };
}
