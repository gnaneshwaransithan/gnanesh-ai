import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import { inspectPageWithBrowser } from './browserRenderService.js';
import {
  checkLinkStatusSecure,
  fetchRawHtmlSecure,
  validateAndResolveUrl,
} from './webFetchService.js';
import {
  fetchRobotsRules,
  fetchSitemapUrls,
  isDisallowedByRobots,
  normalizeCrawlUrl,
} from './websiteAuditorService.js';

export const DESIGN_VIEWPORTS = Object.freeze([
  { id: 'desktop', label: 'Desktop', width: 1440, height: 900, mobile: false },
  { id: 'laptop', label: 'Laptop', width: 1280, height: 800, mobile: false },
  { id: 'tablet', label: 'Tablet', width: 768, height: 1024, mobile: true },
  { id: 'mobile', label: 'Mobile', width: 390, height: 844, mobile: true },
  { id: 'small_mobile', label: 'Small Mobile', width: 360, height: 800, mobile: true },
]);

const SENSITIVE_PATH_PATTERNS = [
  /^\/(login|signin|sign-in|signup|sign-up|register|logout|auth|oauth|sso)(?:\/|$)/i,
  /^\/(admin|wp-admin|wp-login|dashboard|account|profile|settings|billing|payment|checkout|cart)(?:\/|$)/i,
  /^\/(api|graphql|_next\/data|internal|private)(?:\/|$)/i,
];

export function isSensitiveOrAuthPath(rawUrl) {
  try {
    const { pathname } = new URL(rawUrl);
    return SENSITIVE_PATH_PATTERNS.some((re) => re.test(pathname));
  } catch {
    return true;
  }
}

function clampScore(n) {
  return Math.max(0, Math.min(100, Math.round(n)));
}

function cleanText(val = '') {
  return String(val || '').replace(/\s+/g, ' ').trim();
}

function extractInternalLinksFromHtml(html, pageUrl, origin) {
  const $ = cheerio.load(html || '');
  const title = cleanText($('head title').first().text()) || null;
  const links = [];
  const seen = new Set();
  $('a[href]').each((_, el) => {
    const href = cleanText($(el).attr('href'));
    if (
      !href ||
      href.startsWith('#') ||
      href.startsWith('mailto:') ||
      href.startsWith('tel:') ||
      href.startsWith('javascript:')
    ) {
      return;
    }
    const norm = normalizeCrawlUrl(href, origin);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      links.push(norm);
    }
  });
  return { title, links };
}

/**
 * Discover public same-origin pages using sitemap.xml and internal links while respecting robots.txt
 * and excluding private/authenticated paths.
 */
export async function discoverDesignInspectorPages(rawUrl, options = {}, signal) {
  const maxPages = Math.max(1, Math.min(30, Number(options.maxPages) || 15));
  const maxDepth = Math.max(0, Math.min(3, Number(options.maxDepth) ?? 2));
  const deadlineMs = Number(options.deadlineMs) > 0 ? Math.min(60000, Number(options.deadlineMs)) : 30000;
  const deadlineAt = Date.now() + deadlineMs;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const validateUrlImpl = options.validateUrlImpl || validateAndResolveUrl;
  const fetchHtmlImpl = options.fetchRawHtmlImpl || fetchRawHtmlSecure;

  onProgress({ phase: 'validating', message: 'Validating target URL…', discoveredCount: 0 });
  await validateUrlImpl(rawUrl);

  const initialFetch = await fetchHtmlImpl(rawUrl, signal);
  const canonicalOrigin = new URL(initialFetch.finalUrl).origin;
  const startNorm = normalizeCrawlUrl(initialFetch.finalUrl, canonicalOrigin) || initialFetch.finalUrl;
  const initialParsed = extractInternalLinksFromHtml(initialFetch.html, initialFetch.finalUrl, canonicalOrigin);

  const [robots, sitemap] = await Promise.all([
    fetchRobotsRules(canonicalOrigin, signal, fetchHtmlImpl),
    fetchSitemapUrls(canonicalOrigin, signal, fetchHtmlImpl),
  ]);

  const pages = [
    {
      url: startNorm,
      title: initialParsed.title,
      source: 'entry',
      depth: 0,
      selectedByDefault: true,
    },
  ];
  const visited = new Set([startNorm]);
  const queue = [];
  let excludedCount = 0;

  const tryEnqueue = (candidateUrl, source, depth) => {
    if (depth > maxDepth) return;
    const norm = normalizeCrawlUrl(candidateUrl, canonicalOrigin);
    if (!norm || visited.has(norm)) return;
    if (isSensitiveOrAuthPath(norm) || isDisallowedByRobots(norm, robots.rules)) {
      visited.add(norm);
      excludedCount += 1;
      return;
    }
    visited.add(norm);
    queue.push({ url: norm, source, depth });
  };

  for (const link of initialParsed.links) tryEnqueue(link, 'internal_link', 1);
  for (const smUrl of sitemap.urls) tryEnqueue(smUrl, 'sitemap', 1);

  while (queue.length > 0 && pages.length < maxPages) {
    if (signal?.aborted || Date.now() >= deadlineAt) break;
    const batch = queue.splice(0, Math.min(3, maxPages - pages.length));
    onProgress({
      phase: 'discovering',
      message: `Discovering public pages (${pages.length}/${maxPages})…`,
      discoveredCount: pages.length,
    });

    await Promise.all(
      batch.map(async (item) => {
        if (signal?.aborted || Date.now() >= deadlineAt) return;
        try {
          const res = await fetchHtmlImpl(item.url, signal, { maxBytes: 1024 * 1024 });
          const finalNorm = normalizeCrawlUrl(res.finalUrl, canonicalOrigin);
          if (!finalNorm || isSensitiveOrAuthPath(finalNorm)) {
            excludedCount += 1;
            return;
          }
          if (finalNorm !== item.url && pages.some((p) => p.url === finalNorm)) return;
          const parsed = extractInternalLinksFromHtml(res.html, finalNorm, canonicalOrigin);
          pages.push({
            url: finalNorm,
            title: parsed.title,
            source: item.source,
            depth: item.depth,
            selectedByDefault: pages.length < 5,
          });
          if (item.depth < maxDepth) {
            for (const nextLink of parsed.links) {
              tryEnqueue(nextLink, 'internal_link', item.depth + 1);
            }
          }
        } catch {
          // skip unreachable candidate during discovery
        }
      })
    );
  }

  return {
    startUrl: startNorm,
    origin: canonicalOrigin,
    robotsStatus: robots.status,
    sitemapStatus: sitemap.sitemapStatus,
    excludedCount,
    pages: pages.slice(0, maxPages),
  };
}

function inferPageName(pageUrl, title = '') {
  if (title && cleanText(title)) return cleanText(title).slice(0, 60);
  if (!pageUrl || pageUrl === 'Site-wide') return 'Site-wide';
  try {
    const { pathname } = new URL(pageUrl);
    if (!pathname || pathname === '/') return 'Home Page';
    const seg = pathname.split('/').filter(Boolean).pop() || 'Page';
    return seg
      .replace(/[-_]+/g, ' ')
      .replace(/\.[a-z0-9]+$/i, '')
      .replace(/\b\w/g, (c) => c.toUpperCase());
  } catch {
    return String(pageUrl).slice(0, 60);
  }
}

function inferDesignAspect(category, title = '', selector = '') {
  const t = `${title} ${selector}`.toLowerCase();
  if (/cross-page|across pages|home page|vs home|inconsistent.*across/.test(t)) return 'crossPageConsistency';
  if (/header|footer|nav|logo/.test(t) && !/overflow/.test(t)) return 'headerFooterConsistency';
  if (/contrast|aria|skip link|alt|unlabeled|wcag|accessibility/.test(t)) return 'accessibility';
  if (/color|hex|palette|gradient/.test(t)) return 'colorConsistency';
  if (/font|h1|h2|h3|h4|typography|heading|line-height|small body text/.test(t)) return 'typographyConsistency';
  if (/padding|margin|spacing|container|card|border-radius|shadow|clipped|layout|whitespace|alignment/.test(t)) return 'layoutSpacing';
  if (category === 'responsive' || /overflow|viewport|mobile|tablet|oversized/.test(t)) return 'responsiveDesign';
  return 'visualDesign';
}

const ASPECT_LABELS = {
  visualDesign: 'Visual Design Quality',
  colorConsistency: 'Colour Consistency',
  typographyConsistency: 'Typography Consistency',
  layoutSpacing: 'Layout & Spacing',
  crossPageConsistency: 'Cross-Page Consistency',
  responsiveDesign: 'Responsive Design',
  accessibility: 'Accessibility',
  headerFooterConsistency: 'Header & Footer Consistency',
};

function expectedImpactText(aspect, severity) {
  const pts = severity === 'critical' ? 5 : severity === 'high' ? 3 : severity === 'medium' ? 2 : 1;
  return `${ASPECT_LABELS[aspect] || 'Design Quality'} +${pts} point${pts > 1 ? 's' : ''}`;
}

export function getScoreGrade(score) {
  if (typeof score !== 'number') return 'Unavailable';
  if (score >= 90) return 'Excellent';
  if (score >= 80) return 'Very Good';
  if (score >= 70) return 'Good';
  if (score >= 60) return 'Needs Improvement';
  if (score >= 40) return 'Poor';
  return 'Critical';
}

function inferIssueDomain(category, designAspect, title = '', selector = '', evidence = '') {
  const t = `${title} ${selector} ${evidence}`.toLowerCase();
  if (/unlabeled|aria-label|accessible name|skip link|contrast/.test(t) || designAspect === 'accessibility') {
    return 'accessibility';
  }
  if (category === 'functionality' || /favicon\.ico|network resource|javascript runtime|console error|broken image|empty\/placeholder href/.test(t)) {
    return 'technical';
  }
  if (category === 'responsive' || designAspect === 'responsiveDesign') {
    return 'responsive';
  }
  return 'design';
}

function makeIssue({
  category,
  designAspect = null,
  issueDomain = null,
  severity,
  pageUrl,
  pageName = null,
  sectionName = null,
  viewport,
  selector = '',
  causeKey = null,
  title,
  expectedBehavior = '',
  observedBehavior,
  currentStyle = '',
  recommendedStyle = '',
  explanation,
  whyProblem = '',
  recommendation,
  suggestedHexValues = [],
  suggestedFontSizes = [],
  expectedScoreImpact = '',
  evidence = '',
  verificationStatus = 'verified', // 'verified' | 'likely' | 'unverified'
}) {
  const resolvedAspect = designAspect || inferDesignAspect(category, title, selector);
  const resolvedDomain = issueDomain || inferIssueDomain(category, resolvedAspect, title, selector, evidence);
  return {
    id: `dsn_${crypto.randomUUID().slice(0, 8)}`,
    category, // 'responsive' | 'consistency' | 'functionality'
    designAspect: resolvedAspect,
    issueDomain: resolvedDomain, // 'design' | 'accessibility' | 'responsive' | 'technical'
    severity, // 'critical' | 'high' | 'medium' | 'low'
    pageUrl,
    pageName: pageName || inferPageName(pageUrl),
    sectionName: sectionName || (selector ? selector.split(',')[0].trim() : 'General Layout'),
    viewport,
    selector,
    causeKey: causeKey || `${category}:${title}`,
    title,
    expectedBehavior,
    observedBehavior,
    currentStyle,
    recommendedStyle,
    explanation,
    whyProblem: whyProblem || explanation,
    recommendation,
    suggestedHexValues: Array.isArray(suggestedHexValues) ? suggestedHexValues : [],
    suggestedFontSizes: Array.isArray(suggestedFontSizes) ? suggestedFontSizes : [],
    expectedScoreImpact: expectedScoreImpact || expectedImpactText(resolvedAspect, severity),
    evidence,
    verificationStatus,
  };
}

/**
 * Group identical root causes across viewports and pages while preserving all affected URLs,
 * viewports, selectors, and individual occurrences.
 */
export function groupDesignIssues(rawIssues = []) {
  const groups = new Map();
  const sevRank = { critical: 0, high: 1, medium: 2, low: 3 };
  const verRank = { verified: 0, likely: 1, unverified: 2 };

  for (const item of rawIssues) {
    const key = `${item.category}|${item.causeKey || item.title}`;
    let grp = groups.get(key);
    if (!grp) {
      grp = {
        ...item,
        affectedUrls: item.pageUrl ? [item.pageUrl] : [],
        affectedViewports: item.viewport ? [item.viewport] : [],
        affectedSelectors: item.selector ? [item.selector] : [],
        occurrenceCount: 1,
        occurrences: [
          {
            pageUrl: item.pageUrl,
            viewport: item.viewport,
            selector: item.selector,
            observedBehavior: item.observedBehavior,
            currentStyle: item.currentStyle,
            evidence: item.evidence,
          },
        ],
      };
      groups.set(key, grp);
      continue;
    }

    grp.occurrenceCount += 1;
    if (item.pageUrl && !grp.affectedUrls.includes(item.pageUrl)) grp.affectedUrls.push(item.pageUrl);
    if (item.viewport && !grp.affectedViewports.includes(item.viewport)) grp.affectedViewports.push(item.viewport);
    if (item.selector && !grp.affectedSelectors.includes(item.selector)) grp.affectedSelectors.push(item.selector);
    if ((sevRank[item.severity] ?? 9) < (sevRank[grp.severity] ?? 9)) grp.severity = item.severity;
    if ((verRank[item.verificationStatus] ?? 9) < (verRank[grp.verificationStatus] ?? 9)) {
      grp.verificationStatus = item.verificationStatus;
    }
    if (grp.occurrences.length < 25) {
      grp.occurrences.push({
        pageUrl: item.pageUrl,
        viewport: item.viewport,
        selector: item.selector,
        observedBehavior: item.observedBehavior,
        currentStyle: item.currentStyle,
        evidence: item.evidence,
      });
    }
  }

  return Array.from(groups.values()).sort(
    (a, b) =>
      (verRank[a.verificationStatus] ?? 9) - (verRank[b.verificationStatus] ?? 9) ||
      (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9)
  );
}

function analyzeStaticFallbackPage(fetched, pageUrl, linkChecks) {
  const $ = cheerio.load(fetched.html || '');
  const issues = [];
  const viewportMeta = cleanText($('meta[name="viewport"]').attr('content'));
  if (!viewportMeta) {
    issues.push(
      makeIssue({
        category: 'responsive',
        severity: 'high',
        pageUrl,
        viewport: 'mobile',
        selector: 'head > meta[name="viewport"]',
        title: 'Missing mobile viewport meta tag (static HTML check)',
        observedBehavior: 'No <meta name="viewport"> tag present in document <head>.',
        currentStyle: 'No viewport meta tag',
        recommendedStyle: '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
        explanation: 'Without a viewport meta tag, mobile browsers zoom out desktop layouts and cause tiny text and horizontal scrolling.',
        recommendation: 'Add <meta name="viewport" content="width=device-width, initial-scale=1.0"> inside <head>.',
      })
    );
  }

  $('[style*="width:"]').each((_, el) => {
    const style = $(el).attr('style') || '';
    const m = style.match(/(?:^|;)\s*width\s*:\s*(\d+)px/i);
    if (m && Number(m[1]) > 420) {
      issues.push(
        makeIssue({
          category: 'responsive',
          severity: 'medium',
          pageUrl,
          viewport: 'mobile',
          selector: el.tagName?.toLowerCase() || 'element',
          title: `Fixed inline width (${m[1]}px) may overflow mobile viewports`,
          observedBehavior: `Inline style sets width: ${m[1]}px.`,
          currentStyle: `width: ${m[1]}px`,
          recommendedStyle: 'width: 100%; max-width: 100%;',
          explanation: 'Fixed pixel widths wider than 360px–390px overflow mobile screens.',
          recommendation: 'Replace fixed pixel width with responsive percentages or max-width: 100%.',
        })
      );
    }
  });

  for (const broken of linkChecks.filter((l) => !l.ok)) {
    issues.push(
      makeIssue({
        category: 'functionality',
        severity: 'high',
        pageUrl,
        viewport: 'all',
        selector: `a[href="${broken.url}"]`,
        title: `Broken or unreachable internal/navigation link (${broken.statusCode || 'network error'})`,
        expectedBehavior: 'Link destination should return HTTP 2xx/3xx.',
        observedBehavior: `Returned ${broken.statusCode || broken.error || 'error'}.`,
        explanation: 'Visitors clicking this link encounter an error or dead page.',
        recommendation: 'Update or remove the broken destination URL.',
        evidence: `${broken.url} -> ${broken.statusCode || broken.error}`,
      })
    );
  }

  return issues;
}

function evaluateBrowserPageFindings(pageUrl, browserRes, linkChecks) {
  const issues = [];
  const screenshots = [];
  const typographySamples = [];
  const buttonSamples = [];
  const unverifiedNotes = [];

  for (const vpRes of browserRes.viewports || []) {
    const vp = vpRes.viewport;
    const m = vpRes.metrics;
    if (vpRes.screenshotDataUrl) {
      screenshots.push({
        pageUrl,
        viewportId: vp.id,
        viewportLabel: `${vp.label} (${vp.width}×${vp.height})`,
        width: vp.width,
        height: vp.height,
        simulated: true,
        dataUrl: vpRes.screenshotDataUrl,
      });
    }
    if (!m) continue;

    if (m.hasHorizontalOverflow) {
      const topEl = m.overflowElements?.[0];
      issues.push(
        makeIssue({
          category: 'responsive',
          severity: vp.width <= 420 ? 'critical' : 'high',
          pageUrl,
          viewport: vp.id,
          selector: topEl?.selector || 'html, body',
          causeKey: `overflow:${topEl?.selector || 'document'}`,
          title: `Horizontal overflow detected (${topEl?.selector || 'document'})`,
          observedBehavior: `Document scrollWidth (${m.scrollWidth}px) exceeds viewport width (${m.viewportWidth}px).`,
          currentStyle: topEl ? `${topEl.selector} width=${topEl.rectWidth}px (right=${topEl.right}px)` : `scrollWidth: ${m.scrollWidth}px`,
          recommendedStyle: 'max-width: 100%; overflow-x: clip; box-sizing: border-box;',
          explanation: 'Elements extending past the viewport force horizontal scrolling and degrade usability on smaller screens.',
          recommendation: 'Constrain overflowing containers/elements with max-width: 100% and responsive flex/grid wrapping.',
          evidence: `scrollWidth=${m.scrollWidth}px vs innerWidth=${m.viewportWidth}px`,
        })
      );
    }

    if (m.clippedElements?.length > 0) {
      const c = m.clippedElements[0];
      issues.push(
        makeIssue({
          category: 'responsive',
          severity: 'medium',
          pageUrl,
          viewport: vp.id,
          selector: c.selector,
          causeKey: `clipped:${c.selector}`,
          title: `Clipped content inside overflow-hidden container (${c.selector})`,
          observedBehavior: `${c.selector} scrollWidth (${c.scrollWidth}px) exceeds clientWidth (${c.clientWidth}px).`,
          currentStyle: `overflow-x: hidden; clientWidth: ${c.clientWidth}px`,
          recommendedStyle: 'flex-wrap: wrap; overflow-wrap: anywhere;',
          explanation: 'Content is silently cut off by overflow: hidden instead of wrapping or scrolling cleanly.',
          recommendation: 'Allow text/items to wrap cleanly or use responsive sizing.',
        })
      );
    }

    if (m.oversizedImages?.length > 0) {
      const img = m.oversizedImages[0];
      issues.push(
        makeIssue({
          category: 'responsive',
          severity: 'medium',
          pageUrl,
          viewport: vp.id,
          selector: img.selector,
          causeKey: `oversized_img:${img.selector}`,
          title: `Image exceeds parent container width (${img.selector})`,
          observedBehavior: `${img.selector} rendered at ${img.imgWidth}px inside ${img.containerWidth}px container.`,
          currentStyle: `width: ${img.imgWidth}px`,
          recommendedStyle: 'max-width: 100%; height: auto;',
          explanation: 'Oversized images break container boundaries and trigger horizontal overflow.',
          recommendation: 'Apply max-width: 100%; height: auto; to responsive images.',
        })
      );
    }

    if (m.interactiveControls?.navOverflows) {
      issues.push(
        makeIssue({
          category: 'responsive',
          severity: 'high',
          pageUrl,
          viewport: vp.id,
          selector: 'nav, header nav',
          causeKey: 'nav_overflow',
          title: 'Navigation menu overflows container or viewport',
          observedBehavior: `Navigation bar exceeds its container or viewport width (${vp.width}px).`,
          currentStyle: 'Single-row nav overflowing viewport',
          recommendedStyle: 'display: flex; flex-wrap: wrap; (or collapsible mobile drawer)',
          explanation: 'Visitors cannot reach clipped navigation links on smaller screens.',
          recommendation: 'Wrap nav items or switch to a mobile toggle menu below 768px.',
        })
      );
    }

    if (m.smallTextElements?.length > 0) {
      const st = m.smallTextElements[0];
      issues.push(
        makeIssue({
          category: 'consistency',
          severity: 'low',
          pageUrl,
          viewport: vp.id,
          selector: st.selector,
          causeKey: `small_text:${st.selector}:${st.fontSize}`,
          title: `Small body text (${st.fontSize}px) may reduce readability`,
          observedBehavior: `Computed font-size is ${st.fontSize}px on prose copy ("${st.sample}").`,
          currentStyle: `font-size: ${st.fontSize}px`,
          recommendedStyle: 'font-size: clamp(14px, 1rem, 16px);',
          explanation: 'Prose text smaller than 12px is hard to read on mobile devices without zooming.',
          recommendation: 'Increase minimum body/paragraph font sizes to at least 12px–14px.',
        })
      );
    }

    for (const c of (m.contrastIssues || []).slice(0, 3)) {
      issues.push(
        makeIssue({
          category: 'consistency',
          severity: c.ratio < 3 ? 'high' : 'medium',
          pageUrl,
          viewport: vp.id,
          selector: c.selector,
          causeKey: `contrast:${c.color}:${c.backgroundColor}:${c.minRequired}`,
          title: `Low text/background contrast (${c.ratio}:1 vs ${c.minRequired}:1 WCAG AA)`,
          observedBehavior: `Text ${c.color} on ${c.backgroundColor} has contrast ratio ${c.ratio}:1${c.hasBgImage ? ' (over background image — verify visually)' : ''}.`,
          currentStyle: `color: ${c.color}; background: ${c.backgroundColor}`,
          recommendedStyle: 'Adjust text or surface color tokens to reach >= 4.5:1 (3.0:1 large text)',
          explanation: 'Low contrast reduces legibility for all users and fails WCAG AA accessibility.',
          recommendation: 'Test accessible foreground/background combinations (darken text or lighten/tint surface) while preserving brand palette.',
          verificationStatus: c.hasBgImage ? 'likely' : 'verified',
        })
      );
    }

    if (m.typography) {
      typographySamples.push({
        pageUrl,
        viewport: vp.id,
        ...m.typography,
      });
    }
    for (const b of m.buttons || []) {
      buttonSamples.push({ pageUrl, viewport: vp.id, ...b });
      if (b.overflowsViewport) {
        issues.push(
          makeIssue({
            category: 'responsive',
            severity: 'high',
            pageUrl,
            viewport: vp.id,
            selector: b.selector,
            title: `Button overflows viewport at ${vp.label}`,
            observedBehavior: `Button "${b.label || b.selector}" extends past ${vp.width}px.`,
            currentStyle: `padding: ${b.padding}; font-size: ${b.fontSize}`,
            recommendedStyle: 'max-width: 100%; white-space: normal;',
            explanation: 'Overflowing buttons can become untappable or cut off on mobile screens.',
            recommendation: 'Allow button text wrapping and constrain width with max-width: 100%.',
          })
        );
      }
    }

    for (const f of m.forms || []) {
      if (f.overflowsViewport) {
        issues.push(
          makeIssue({
            category: 'responsive',
            severity: 'high',
            pageUrl,
            viewport: vp.id,
            selector: f.selector,
            title: `Form overflows viewport at ${vp.label}`,
            observedBehavior: `Form ${f.selector} extends beyond ${vp.width}px.`,
            currentStyle: 'Fixed or oversized form width',
            recommendedStyle: 'width: 100%; max-width: 100%;',
            explanation: 'Users on mobile screens cannot easily complete overflowing form inputs.',
            recommendation: 'Make form containers and inputs width: 100% with box-sizing: border-box.',
          })
        );
      }
    }

    // Functionality checks (run once on desktop to avoid duplicate noise)
    if (vp.id === 'desktop') {
      for (const bi of m.brokenImages || []) {
        issues.push(
          makeIssue({
            category: 'functionality',
            severity: 'high',
            pageUrl,
            viewport: vp.id,
            selector: bi.selector,
            title: 'Broken image failed to load',
            expectedBehavior: 'Image resource should load with naturalWidth > 0.',
            observedBehavior: `Image ${bi.src || bi.selector} failed to load (naturalWidth=0).`,
            explanation: 'Broken images leave missing visuals and hurt perceived quality.',
            recommendation: 'Verify the image URL, asset path, or CORS headers.',
            evidence: bi.src || bi.selector,
          })
        );
      }
      for (const emptyLink of m.interactiveControls?.emptyHrefLinks || []) {
        issues.push(
          makeIssue({
            category: 'functionality',
            severity: 'medium',
            pageUrl,
            viewport: vp.id,
            selector: emptyLink.selector,
            title: 'Link uses placeholder or empty href ("#" or empty)',
            expectedBehavior: 'Navigation links should point to a valid destination or use a <button> for actions.',
            observedBehavior: `Anchor "${emptyLink.text || emptyLink.selector}" has an empty/placeholder href.`,
            explanation: 'Placeholder links do not navigate anywhere and confuse keyboard/screen-reader users.',
            recommendation: 'Provide a real destination URL or replace with a semantic <button type="button">.',
          })
        );
      }
      for (const ub of m.interactiveControls?.unlabeledButtons || []) {
        issues.push(
          makeIssue({
            category: 'functionality',
            severity: 'medium',
            pageUrl,
            viewport: vp.id,
            selector: ub,
            title: 'Interactive button lacks visible text or aria-label',
            expectedBehavior: 'Every button should expose an accessible name.',
            observedBehavior: `Button ${ub} has no innerText, aria-label, or title.`,
            explanation: 'Unlabeled icon buttons are unusable for screen-reader users and unclear in function.',
            recommendation: 'Add descriptive text or aria-label="..." to the button.',
          })
        );
      }
      for (const f of m.forms || []) {
        if (f.inputs > 0 && f.requiredFields === 0 && !f.noValidate) {
          unverifiedNotes.push(
            `Form ${f.selector} on ${pageUrl} has ${f.inputs} field(s) without HTML required attributes (Needs manual verification — form was not submitted to avoid real-world side effects).`
          );
        }
      }
      if ((m.interactiveControls?.tabsCount || 0) > 0 || (m.interactiveControls?.modalsCount || 0) > 0 || (m.interactiveControls?.searchInputsCount || 0) > 0) {
        unverifiedNotes.push(
          `Interactive widgets detected on ${pageUrl} (tabs: ${m.interactiveControls.tabsCount}, accordions: ${m.interactiveControls.accordionsCount}, modals: ${m.interactiveControls.modalsCount}, search inputs: ${m.interactiveControls.searchInputsCount}) — Needs manual verification for full end-to-end stateful behavior.`
        );
      }

      // Section-by-section layout & spacing checks
      for (const sec of (m.layout?.sections || []).slice(0, 12)) {
        const pt = parseFloat(sec.paddingTop) || 0;
        const pb = parseFloat(sec.paddingBottom) || 0;
        if (pt > 160 || pb > 160) {
          issues.push(
            makeIssue({
              category: 'consistency',
              designAspect: 'layoutSpacing',
              severity: 'low',
              pageUrl,
              sectionName: sec.heading || sec.selector,
              viewport: vp.id,
              selector: sec.selector,
              causeKey: `excess_pad:${pageUrl}:${sec.selector}`,
              title: `Excessive vertical padding in section (${Math.round(pt)}px / ${Math.round(pb)}px)`,
              observedBehavior: `Section "${sec.heading || sec.selector}" has padding-top ${sec.paddingTop} and padding-bottom ${sec.paddingBottom}.`,
              currentStyle: `padding-top: ${sec.paddingTop}; padding-bottom: ${sec.paddingBottom}`,
              recommendedStyle: 'padding-block: clamp(48px, 6vw, 96px);',
              explanation: 'Excessive vertical padding creates awkward whitespace and pushes key content below the fold.',
              recommendation: 'Standardize section vertical rhythm using spacing tokens (48px–96px).',
            })
          );
        }
      }

      // Card border-radius consistency within page
      const cardRadii = new Set((m.layout?.cardStyles || []).map((c) => c.borderRadius).filter(Boolean));
      if (cardRadii.size > 2) {
        issues.push(
          makeIssue({
            category: 'consistency',
            designAspect: 'layoutSpacing',
            severity: 'medium',
            pageUrl,
            sectionName: 'Cards / Grid Items',
            viewport: vp.id,
            selector: '[class*="card"], article',
            causeKey: `card_radii:${pageUrl}`,
            title: `Inconsistent card border-radius styles on page (${cardRadii.size} variants)`,
            observedBehavior: `Detected ${cardRadii.size} distinct card border-radius values: ${[...cardRadii].slice(0, 4).join(', ')}.`,
            currentStyle: [...cardRadii].slice(0, 4).join(', '),
            recommendedStyle: 'border-radius: var(--radius-card, 12px);',
            explanation: 'Mixing multiple card corner radii on the same page weakens visual unity.',
            recommendation: 'Standardize all card containers on one --radius-card token.',
          })
        );
      }

      // Colour proliferation check
      const fgHexes = m.palette?.foregroundHexes || [];
      if (fgHexes.length > 6) {
        issues.push(
          makeIssue({
            category: 'consistency',
            designAspect: 'colorConsistency',
            severity: 'medium',
            pageUrl,
            sectionName: 'Global Colour Palette',
            viewport: vp.id,
            selector: 'body',
            causeKey: `color_prolif:${pageUrl}`,
            title: `Too many foreground colour variations (${fgHexes.length} HEX values)`,
            observedBehavior: `Detected ${fgHexes.length} distinct foreground HEX colours: ${fgHexes.slice(0, 6).join(', ')}.`,
            currentStyle: fgHexes.slice(0, 6).join(', '),
            recommendedStyle: 'Consolidate onto primary, secondary, accent, and neutral text tokens',
            explanation: 'Excessive colour variations dilute brand identity and make hierarchy harder to scan.',
            recommendation: 'Reduce foreground colours to 1 primary, 1 accent, and 2–3 neutral shades.',
            suggestedHexValues: fgHexes.slice(0, 3),
          })
        );
      }

      // Header & Footer presence checks
      if (m.headerFooter && m.headerFooter.hasHeader === false) {
        issues.push(
          makeIssue({
            category: 'consistency',
            designAspect: 'headerFooterConsistency',
            severity: 'medium',
            pageUrl,
            sectionName: 'Site Header',
            viewport: vp.id,
            selector: 'header',
            causeKey: `missing_header:${pageUrl}`,
            title: 'No semantic <header> or navigation landmark detected',
            observedBehavior: 'Document lacks a visible <header> or [role="banner"] landmark.',
            explanation: 'Consistent header landmarks help users navigate and orient across pages.',
            recommendation: 'Wrap primary navigation and brand logo in a shared <header> component.',
          })
        );
      }
      if (m.headerFooter && m.headerFooter.hasFooter === false) {
        issues.push(
          makeIssue({
            category: 'consistency',
            designAspect: 'headerFooterConsistency',
            severity: 'low',
            pageUrl,
            sectionName: 'Site Footer',
            viewport: vp.id,
            selector: 'footer',
            causeKey: `missing_footer:${pageUrl}`,
            title: 'No semantic <footer> landmark detected',
            observedBehavior: 'Document lacks a visible <footer> or [role="contentinfo"] landmark.',
            explanation: 'A consistent footer anchors legal, contact, and secondary navigation links across pages.',
            recommendation: 'Include the shared site <footer> component on all public pages.',
          })
        );
      }
    }
  }

  for (const jsErr of browserRes.jsExceptions || []) {
    issues.push(
      makeIssue({
        category: 'functionality',
        severity: 'critical',
        pageUrl,
        viewport: 'desktop',
        selector: 'window',
        title: 'Uncaught JavaScript runtime exception',
        expectedBehavior: 'Page should load and execute without uncaught runtime errors.',
        observedBehavior: jsErr.message,
        explanation: 'Uncaught exceptions can break interactive UI controls, menus, and rendering.',
        recommendation: 'Inspect the browser stack trace and fix the failing script or null guard.',
        evidence: jsErr.lineNumber !== null ? `Line ${jsErr.lineNumber}: ${jsErr.message}` : jsErr.message,
      })
    );
  }

  for (const reqErr of (browserRes.failedRequests || []).slice(0, 6)) {
    const isAborted = Boolean(reqErr.aborted || /ERR_ABORTED/i.test(String(reqErr.reason || '')));
    issues.push(
      makeIssue({
        category: 'functionality',
        severity: isAborted ? 'low' : reqErr.status >= 500 ? 'high' : 'medium',
        pageUrl,
        viewport: 'desktop',
        selector: reqErr.url,
        causeKey: `network:${reqErr.status || (isAborted ? 'aborted' : 'failed')}:${reqErr.url}`,
        title: isAborted
          ? `Aborted network resource (${reqErr.reason || 'net::ERR_ABORTED'})`
          : `Failed network resource (${reqErr.status || reqErr.reason || 'blocked'})`,
        expectedBehavior: isAborted
          ? 'Verify whether this resource was intentionally cancelled (prefetch/navigation) or failed to load.'
          : 'All page subresources should return HTTP 2xx/3xx.',
        observedBehavior: `Request to ${reqErr.url} ${isAborted ? 'aborted' : 'failed'} (${reqErr.status || reqErr.reason}).`,
        explanation: isAborted
          ? 'net::ERR_ABORTED often occurs when scripts cancel requests or pages navigate; it is not a confirmed broken asset on its own.'
          : 'Missing scripts, stylesheets, or assets can break page layout or functionality.',
        recommendation: isAborted
          ? 'Needs manual verification in browser DevTools Network tab.'
          : 'Fix the failing asset URL or server endpoint.',
        evidence: `${reqErr.url} (${reqErr.status || reqErr.reason})`,
        verificationStatus: isAborted ? 'unverified' : 'verified',
      })
    );
  }

  for (const broken of linkChecks.filter((l) => !l.ok)) {
    issues.push(
      makeIssue({
        category: 'functionality',
        severity: 'high',
        pageUrl,
        viewport: 'all',
        selector: `a[href="${broken.url}"]`,
        title: `Broken internal/navigation link (${broken.statusCode || 'network error'})`,
        expectedBehavior: 'Link destination should return HTTP 2xx/3xx.',
        observedBehavior: `Returned ${broken.statusCode || broken.error || 'error'}.`,
        explanation: 'Visitors clicking this link encounter an error or dead page.',
        recommendation: 'Fix or remove the broken destination URL.',
        evidence: `${broken.url} -> ${broken.statusCode || broken.error}`,
      })
    );
  }

  return { issues, screenshots, typographySamples, buttonSamples, unverifiedNotes };
}

function evaluateCrossPageConsistency(typographySamples, buttonSamples) {
  const issues = [];
  const primaryFonts = new Set();
  const h1Sizes = new Set();
  const bodySizes = new Set();
  const buttonRadii = new Set();

  for (const t of typographySamples) {
    if (t.fontFamilies?.[0]) primaryFonts.add(t.fontFamilies[0]);
    if (t.h1FontSize) h1Sizes.add(t.h1FontSize);
    if (t.bodyFontSize) bodySizes.add(t.bodyFontSize);
  }
  for (const b of buttonSamples) {
    if (b.borderRadius) buttonRadii.add(b.borderRadius);
  }

  if (primaryFonts.size > 2) {
    issues.push(
      makeIssue({
        category: 'consistency',
        severity: 'medium',
        pageUrl: 'Site-wide',
        viewport: 'all',
        selector: 'body, h1, h2',
        title: `Inconsistent primary font families across pages/viewports (${primaryFonts.size} detected)`,
        observedBehavior: `Detected primary fonts: ${[...primaryFonts].join(', ')} (inferred baseline — not confirmed brand standard).`,
        currentStyle: `Multiple primary font families (${[...primaryFonts].slice(0, 4).join(', ')})`,
        recommendedStyle: 'Standardize on 1–2 font-family tokens (--font-sans, --font-heading)',
        explanation: 'Using too many primary fonts across pages weakens visual hierarchy and brand cohesion.',
        recommendation: 'Consolidate headings and body copy onto consistent CSS font-family variables.',
      })
    );
  }

  if (h1Sizes.size > 2) {
    issues.push(
      makeIssue({
        category: 'consistency',
        severity: 'low',
        pageUrl: 'Site-wide',
        viewport: 'desktop',
        selector: 'h1',
        title: `Inconsistent H1 sizing across audited pages (${[...h1Sizes].join(', ')})`,
        observedBehavior: `Observed H1 sizes: ${[...h1Sizes].join(', ')} (inferred baseline).`,
        currentStyle: [...h1Sizes].join(', '),
        recommendedStyle: 'Consistent H1 scale token across pages',
        explanation: 'Varying H1 sizes across pages reduces visual consistency.',
        recommendation: 'Use a shared typographic scale for page titles.',
      })
    );
  }

  if (buttonRadii.size > 3) {
    issues.push(
      makeIssue({
        category: 'consistency',
        severity: 'low',
        pageUrl: 'Site-wide',
        viewport: 'all',
        selector: 'button, .btn',
        title: `Inconsistent button border-radius values (${[...buttonRadii].slice(0, 5).join(', ')})`,
        observedBehavior: `Observed ${buttonRadii.size} distinct border-radius values on visible buttons.`,
        currentStyle: [...buttonRadii].slice(0, 4).join(', '),
        recommendedStyle: 'border-radius: var(--radius-md);',
        explanation: 'Mixing sharp and pill-shaped buttons unintentionally makes components feel disjointed.',
        recommendation: 'Standardize primary and secondary buttons on a single border-radius token.',
      })
    );
  }

  return {
    issues,
    inferredBaseline: {
      note: 'Inferred from observed website styles — not a confirmed official brand guideline.',
      primaryFonts: [...primaryFonts],
      h1Sizes: [...h1Sizes],
      bodySizes: [...bodySizes],
      buttonRadii: [...buttonRadii].slice(0, 6),
    },
  };
}

export const DESIGN_SCORING_WEIGHTS = Object.freeze({
  responsive: 0.30,
  consistency: 0.30,
  functionality: 0.40,
});

export const AUDIT_CATEGORY_WEIGHTS = Object.freeze({
  visualDesign: 20,
  colorConsistency: 15,
  typographyConsistency: 15,
  layoutSpacing: 15,
  crossPageConsistency: 15,
  responsiveDesign: 10,
  accessibility: 5,
  headerFooterConsistency: 5,
});

export function computeEightCategoryBreakdown(groupedIssues = [], browserAvailable = true) {
  const aspectOrder = Object.keys(AUDIT_CATEGORY_WEIGHTS);
  const categories = {};
  for (const aspect of aspectOrder) {
    const weight = AUDIT_CATEGORY_WEIGHTS[aspect];
    const domainScoped = groupedIssues.filter(
      (i) =>
        i.issueDomain !== 'technical' &&
        (i.designAspect || inferDesignAspect(i.category, i.title, i.selector)) === aspect
    );
    const matching = domainScoped.filter((i) => i.verificationStatus === 'verified');
    const penalty = matching.reduce(
      (s, i) => s + (i.severity === 'critical' ? 25 : i.severity === 'high' ? 14 : i.severity === 'medium' ? 7 : 3),
      0
    );
    const normalized = browserAvailable || aspect === 'responsiveDesign' || aspect === 'accessibility'
      ? clampScore(100 - penalty)
      : null;
    const weightedPoints = normalized === null ? null : Math.round((normalized / 100) * weight * 10) / 10;
    categories[aspect] = {
      key: aspect,
      label: ASPECT_LABELS[aspect],
      weight,
      score: normalized,
      weightedPoints,
      issueCount: domainScoped.length,
    };
  }
  return categories;
}

function extractPageDesignProfile(pageUrl, title, browserRes) {
  const vps = browserRes?.viewports || [];
  const desktopVp = vps.find((v) => v.viewport?.id === 'desktop') || vps[0];
  const m = desktopVp?.metrics || {};
  const t = m.typography || {};
  const hf = m.headerFooter || {};
  const layout = m.layout || {};
  const btns = m.buttons || [];
  const primaryBtn = btns[0] || {};
  let pathname = '/';
  try {
    pathname = new URL(pageUrl).pathname || '/';
  } catch {
    // ignore
  }
  return {
    url: pageUrl,
    pageName: inferPageName(pageUrl, title),
    isHomeReference: pathname === '/' || pathname === '',
    palette: {
      foregroundHexes: m.palette?.foregroundHexes || [],
      backgroundHexes: m.palette?.backgroundHexes || [],
    },
    typography: {
      fontFamilies: t.fontFamilies || [],
      h1FontSize: t.h1FontSize || null,
      h2FontSize: t.h2FontSize || null,
      h3FontSize: t.h3FontSize || null,
      h4FontSize: t.h4FontSize || null,
      bodyFontSize: t.bodyFontSize || t.pFontSize || null,
      bodyLineHeight: t.bodyLineHeight || t.pLineHeight || null,
      navFontSize: t.navFontSize || null,
      buttonFontSize: primaryBtn.fontSize || null,
      h1ColorHex: t.h1ColorHex || null,
      bodyColorHex: t.bodyColorHex || null,
      bodyBackgroundHex: t.bodyBackgroundHex || null,
    },
    layout: {
      containerMaxWidth: layout.containerMaxWidth || null,
      containerWidth: layout.containerWidth || null,
      sectionCount: layout.sectionCount ?? (layout.sections?.length || 0),
      sections: (layout.sections || []).slice(0, 12),
      cardStyles: (layout.cardStyles || []).slice(0, 8),
    },
    headerFooter: {
      hasHeader: hf.hasHeader ?? false,
      headerHeight: hf.headerHeight ?? null,
      headerBgHex: hf.headerBgHex || null,
      headerNavLinks: hf.headerNavLinks ?? 0,
      logoWidth: hf.logoWidth ?? null,
      logoHeight: hf.logoHeight ?? null,
      hasFooter: hf.hasFooter ?? false,
      footerHeight: hf.footerHeight ?? null,
      footerBgHex: hf.footerBgHex || null,
      footerColumns: hf.footerColumns ?? 0,
      hasCopyright: hf.hasCopyright ?? false,
      hasSocialLinks: hf.hasSocialLinks ?? false,
    },
    buttonStyle: {
      borderRadius: primaryBtn.borderRadius || null,
      backgroundColor: primaryBtn.backgroundColor || null,
      color: primaryBtn.color || null,
      padding: primaryBtn.padding || null,
    },
  };
}

function evaluateCrossPageComparison(pageProfiles = []) {
  if (pageProfiles.length === 0) {
    return { referencePageUrl: null, referencePageName: null, crossPageScore: null, comparisons: [], issues: [] };
  }
  const home = pageProfiles.find((p) => p.isHomeReference) || pageProfiles[0];
  home.isHomeReference = true;
  const comparisons = [];
  const issues = [];

  for (const p of pageProfiles) {
    if (p.url === home.url) {
      comparisons.push({
        url: p.url,
        pageName: p.pageName,
        isHomeReference: true,
        matchesDesignSystem: true,
        differences: [],
        similarityScore: 100,
      });
      continue;
    }
    const differences = [];
    const homeH1Px = parseFloat(home.typography.h1FontSize) || 0;
    const pageH1Px = parseFloat(p.typography.h1FontSize) || 0;
    if (homeH1Px > 0 && pageH1Px > 0 && Math.abs(homeH1Px - pageH1Px) > 4) {
      differences.push(`H1 size differs (${p.typography.h1FontSize} vs Home ${home.typography.h1FontSize})`);
      issues.push(
        makeIssue({
          category: 'consistency',
          designAspect: 'typographyConsistency',
          severity: 'medium',
          pageUrl: p.url,
          pageName: p.pageName,
          sectionName: 'Hero / Page Heading',
          viewport: 'desktop',
          selector: 'h1',
          causeKey: `cross_h1:${p.url}:${p.typography.h1FontSize}`,
          title: `${p.pageName} H1 font size is inconsistent with Home Page`,
          observedBehavior: `Home Page H1 is ${home.typography.h1FontSize}, while ${p.pageName} H1 is ${p.typography.h1FontSize}.`,
          currentStyle: `font-size: ${p.typography.h1FontSize}`,
          recommendedStyle: `font-size: ${home.typography.h1FontSize}`,
          explanation: 'Equivalent page-level headings should share the same primary H1 typography token unless intentionally varied.',
          recommendation: `Use ${home.typography.h1FontSize} for the ${p.pageName} H1 heading to align with the Home Page scale.`,
          suggestedFontSizes: [home.typography.h1FontSize],
          expectedScoreImpact: 'Typography Consistency +3 points',
        })
      );
    }
    if (home.typography.bodyFontSize && p.typography.bodyFontSize && home.typography.bodyFontSize !== p.typography.bodyFontSize) {
      differences.push(`Body size differs (${p.typography.bodyFontSize} vs Home ${home.typography.bodyFontSize})`);
      issues.push(
        makeIssue({
          category: 'consistency',
          designAspect: 'typographyConsistency',
          severity: 'medium',
          pageUrl: p.url,
          pageName: p.pageName,
          sectionName: 'Body Copy',
          viewport: 'desktop',
          selector: 'body, p',
          causeKey: `cross_body:${p.url}:${p.typography.bodyFontSize}`,
          title: `${p.pageName} body font size differs from Home Page`,
          observedBehavior: `Home Page body is ${home.typography.bodyFontSize}, while ${p.pageName} body is ${p.typography.bodyFontSize}.`,
          currentStyle: `font-size: ${p.typography.bodyFontSize}`,
          recommendedStyle: `font-size: ${home.typography.bodyFontSize}`,
          explanation: 'Inconsistent body text sizing across pages disrupts reading comfort.',
          recommendation: `Standardize body font-size to ${home.typography.bodyFontSize} across all pages.`,
          suggestedFontSizes: [home.typography.bodyFontSize],
          expectedScoreImpact: 'Typography Consistency +2 points',
        })
      );
    }
    if (home.typography.h2FontSize && p.typography.h2FontSize && home.typography.h2FontSize !== p.typography.h2FontSize) {
      differences.push(`H2 size differs (${p.typography.h2FontSize} vs Home ${home.typography.h2FontSize})`);
      issues.push(
        makeIssue({
          category: 'consistency',
          designAspect: 'typographyConsistency',
          severity: 'low',
          pageUrl: p.url,
          pageName: p.pageName,
          sectionName: 'Section Headings',
          viewport: 'desktop',
          selector: 'h2',
          causeKey: `cross_h2:${p.url}:${p.typography.h2FontSize}`,
          title: `${p.pageName} H2 font size differs from Home Page`,
          observedBehavior: `Home Page H2 is ${home.typography.h2FontSize}, while ${p.pageName} H2 is ${p.typography.h2FontSize}.`,
          currentStyle: `font-size: ${p.typography.h2FontSize}`,
          recommendedStyle: `font-size: ${home.typography.h2FontSize}`,
          explanation: 'Consistent H2 sizing maintains clear section hierarchy across pages.',
          recommendation: `Align H2 font-size to ${home.typography.h2FontSize}.`,
          suggestedFontSizes: [home.typography.h2FontSize],
        })
      );
    }
    if (
      home.typography.fontFamilies?.[0] &&
      p.typography.fontFamilies?.[0] &&
      home.typography.fontFamilies[0].toLowerCase() !== p.typography.fontFamilies[0].toLowerCase()
    ) {
      differences.push(`Primary font differs (${p.typography.fontFamilies[0]} vs Home ${home.typography.fontFamilies[0]})`);
      issues.push(
        makeIssue({
          category: 'consistency',
          designAspect: 'crossPageConsistency',
          severity: 'high',
          pageUrl: p.url,
          pageName: p.pageName,
          sectionName: 'Typography System',
          viewport: 'desktop',
          selector: 'body',
          causeKey: `cross_font:${p.url}:${p.typography.fontFamilies[0]}`,
          title: `${p.pageName} uses a different primary font family than Home Page`,
          observedBehavior: `Home Page uses "${home.typography.fontFamilies[0]}", while ${p.pageName} uses "${p.typography.fontFamilies[0]}".`,
          currentStyle: `font-family: ${p.typography.fontFamilies[0]}`,
          recommendedStyle: `font-family: ${home.typography.fontFamilies[0]}`,
          explanation: 'Switching primary font families between pages breaks brand identity.',
          recommendation: `Apply "${home.typography.fontFamilies[0]}" consistently across ${p.pageName}.`,
          expectedScoreImpact: 'Cross-Page Consistency +3 points',
        })
      );
    }
    if (
      home.buttonStyle.backgroundColor &&
      p.buttonStyle.backgroundColor &&
      home.buttonStyle.backgroundColor !== p.buttonStyle.backgroundColor
    ) {
      differences.push(`Primary button colour differs (${p.buttonStyle.backgroundColor} vs Home ${home.buttonStyle.backgroundColor})`);
      issues.push(
        makeIssue({
          category: 'consistency',
          designAspect: 'colorConsistency',
          severity: 'medium',
          pageUrl: p.url,
          pageName: p.pageName,
          sectionName: 'Buttons / CTAs',
          viewport: 'desktop',
          selector: 'button, .btn',
          causeKey: `cross_btn_color:${p.url}`,
          title: `${p.pageName} primary button colour differs from Home Page`,
          observedBehavior: `Home Page button background is ${home.buttonStyle.backgroundColor}, while ${p.pageName} is ${p.buttonStyle.backgroundColor}.`,
          currentStyle: `background-color: ${p.buttonStyle.backgroundColor}`,
          recommendedStyle: `background-color: ${home.buttonStyle.backgroundColor}`,
          explanation: 'Inconsistent CTA button colours reduce conversion clarity across pages.',
          recommendation: `Use ${home.buttonStyle.backgroundColor} for primary CTA buttons on ${p.pageName}.`,
          expectedScoreImpact: 'Colour Consistency +2 points',
        })
      );
    }
    if (
      home.buttonStyle.borderRadius &&
      p.buttonStyle.borderRadius &&
      home.buttonStyle.borderRadius !== p.buttonStyle.borderRadius
    ) {
      differences.push(`Button border-radius differs (${p.buttonStyle.borderRadius} vs Home ${home.buttonStyle.borderRadius})`);
      issues.push(
        makeIssue({
          category: 'consistency',
          designAspect: 'crossPageConsistency',
          severity: 'low',
          pageUrl: p.url,
          pageName: p.pageName,
          sectionName: 'Buttons / CTAs',
          viewport: 'desktop',
          selector: 'button, .btn',
          causeKey: `cross_btn_radius:${p.url}:${p.buttonStyle.borderRadius}`,
          title: `${p.pageName} button border-radius differs from Home Page`,
          observedBehavior: `Home Page buttons use ${home.buttonStyle.borderRadius}, while ${p.pageName} uses ${p.buttonStyle.borderRadius}.`,
          currentStyle: `border-radius: ${p.buttonStyle.borderRadius}`,
          recommendedStyle: `border-radius: ${home.buttonStyle.borderRadius}`,
          explanation: 'Button shape consistency reinforces brand recognition across subpages.',
          recommendation: `Standardize button border-radius to ${home.buttonStyle.borderRadius}.`,
          expectedScoreImpact: 'Cross-Page Consistency +2 points',
        })
      );
    }
    if (
      home.headerFooter.headerHeight &&
      p.headerFooter.headerHeight &&
      Math.abs(home.headerFooter.headerHeight - p.headerFooter.headerHeight) > 16
    ) {
      differences.push(`Header height differs (${p.headerFooter.headerHeight}px vs Home ${home.headerFooter.headerHeight}px)`);
      issues.push(
        makeIssue({
          category: 'consistency',
          designAspect: 'headerFooterConsistency',
          severity: 'low',
          pageUrl: p.url,
          pageName: p.pageName,
          sectionName: 'Site Header',
          viewport: 'desktop',
          selector: 'header',
          causeKey: `cross_hdr_h:${p.url}`,
          title: `${p.pageName} header height differs from Home Page`,
          observedBehavior: `Header height is ${p.headerFooter.headerHeight}px vs ${home.headerFooter.headerHeight}px on Home Page.`,
          currentStyle: `height: ${p.headerFooter.headerHeight}px`,
          recommendedStyle: `height: ${home.headerFooter.headerHeight}px`,
          explanation: 'Consistent header height prevents layout jumps when navigating between pages.',
          recommendation: 'Share one global header component and spacing token across all pages.',
          expectedScoreImpact: 'Header & Footer Consistency +2 points',
        })
      );
    }
    if (
      home.layout.containerMaxWidth &&
      p.layout.containerMaxWidth &&
      home.layout.containerMaxWidth !== p.layout.containerMaxWidth
    ) {
      differences.push(`Container max-width differs (${p.layout.containerMaxWidth} vs Home ${home.layout.containerMaxWidth})`);
      issues.push(
        makeIssue({
          category: 'consistency',
          designAspect: 'layoutSpacing',
          severity: 'low',
          pageUrl: p.url,
          pageName: p.pageName,
          sectionName: 'Page Container',
          viewport: 'desktop',
          selector: 'main, .container',
          causeKey: `cross_container:${p.url}`,
          title: `${p.pageName} container max-width differs from Home Page`,
          observedBehavior: `Home Page container max-width is ${home.layout.containerMaxWidth}, while ${p.pageName} is ${p.layout.containerMaxWidth}.`,
          currentStyle: `max-width: ${p.layout.containerMaxWidth}`,
          recommendedStyle: `max-width: ${home.layout.containerMaxWidth}`,
          explanation: 'Varying container widths cause horizontal alignment shifts across pages.',
          recommendation: `Set container max-width to ${home.layout.containerMaxWidth}.`,
        })
      );
    }
    if (
      home.headerFooter.footerHeight &&
      p.headerFooter.footerHeight &&
      Math.abs(home.headerFooter.footerHeight - p.headerFooter.footerHeight) > 40
    ) {
      differences.push(`Footer height differs (${p.headerFooter.footerHeight}px vs Home ${home.headerFooter.footerHeight}px)`);
      issues.push(
        makeIssue({
          category: 'consistency',
          designAspect: 'headerFooterConsistency',
          severity: 'low',
          pageUrl: p.url,
          pageName: p.pageName,
          sectionName: 'Site Footer',
          viewport: 'desktop',
          selector: 'footer',
          causeKey: `cross_ftr_h:${p.url}`,
          title: `${p.pageName} footer height differs from Home Page`,
          observedBehavior: `Footer height is ${p.headerFooter.footerHeight}px vs ${home.headerFooter.footerHeight}px on Home Page.`,
          currentStyle: `height: ${p.headerFooter.footerHeight}px`,
          recommendedStyle: `height: ${home.headerFooter.footerHeight}px`,
          explanation: 'Consistent footer structure reinforces site-wide navigation predictability.',
          recommendation: 'Share one global footer component across all pages.',
        })
      );
    }
    const similarityScore = clampScore(100 - differences.length * 14);
    comparisons.push({
      url: p.url,
      pageName: p.pageName,
      isHomeReference: false,
      matchesDesignSystem: differences.length === 0,
      differences,
      similarityScore,
    });
  }

  const avgSim =
    comparisons.length > 0
      ? Math.round(comparisons.reduce((s, c) => s + c.similarityScore, 0) / comparisons.length)
      : 100;

  return {
    referencePageUrl: home.url,
    referencePageName: home.pageName,
    crossPageScore: avgSim,
    comparisons,
    issues,
  };
}

function computePageWiseScores(auditedPages = [], groupedIssues = [], pageProfiles = [], browserAvailable = true) {
  return auditedPages.map((pg) => {
    const pageIssues = groupedIssues.filter(
      (i) => i.pageUrl === pg.url || (Array.isArray(i.affectedUrls) && i.affectedUrls.includes(pg.url))
    );
    const designOnlyIssues = pageIssues.filter((i) => i.issueDomain !== 'technical');
    const verifiedPenalty = designOnlyIssues
      .filter((i) => i.verificationStatus === 'verified')
      .reduce(
        (s, i) => s + (i.severity === 'critical' ? 18 : i.severity === 'high' ? 10 : i.severity === 'medium' ? 5 : 2),
        0
      );
    const techPenalty = pageIssues
      .filter((i) => i.issueDomain === 'technical' && i.verificationStatus === 'verified')
      .reduce(
        (s, i) => s + (i.severity === 'critical' ? 18 : i.severity === 'high' ? 10 : i.severity === 'medium' ? 5 : 2),
        0
      );
    const profile = pageProfiles.find((p) => p.url === pg.url);
    const rawScore = clampScore(100 - verifiedPenalty);
    const score = browserAvailable ? rawScore : Math.min(90, rawScore);
    return {
      url: pg.url,
      pageName: profile?.pageName || inferPageName(pg.url, pg.title),
      title: pg.title || null,
      isHomeReference: Boolean(profile?.isHomeReference),
      mode: pg.mode,
      score,
      technicalScore: clampScore(100 - techPenalty),
      grade: getScoreGrade(score),
      issueCount: designOnlyIssues.length,
      technicalIssueCount: pageIssues.length - designOnlyIssues.length,
      criticalCount: designOnlyIssues.filter((i) => i.severity === 'critical').length,
      highCount: designOnlyIssues.filter((i) => i.severity === 'high').length,
      sectionsCount: profile?.layout?.sectionCount || 0,
      categories: computeEightCategoryBreakdown(pageIssues, browserAvailable),
    };
  });
}

function generateUnifiedDesignSystem(pageProfiles = [], inferredBaseline = {}) {
  const home = pageProfiles.find((p) => p.isHomeReference) || pageProfiles[0];
  const fgHexes = home?.palette?.foregroundHexes || [];
  const bgHexes = home?.palette?.backgroundHexes || [];
  return {
    sourceNote: home
      ? `Generated from observed brand identity on ${home.pageName} (${home.url}) — preserving existing brand colours.`
      : 'Generated from inferred website baseline.',
    colors: {
      primary: fgHexes[0] || '#1B1464',
      secondary: fgHexes[1] || '#2E3192',
      accent: fgHexes[2] || '#00D2FF',
      background: home?.typography?.bodyBackgroundHex || bgHexes[0] || '#FFFFFF',
      surface: bgHexes[1] || '#F8FAFC',
      textPrimary: home?.typography?.bodyColorHex || '#0F172A',
      headingText: home?.typography?.h1ColorHex || home?.typography?.bodyColorHex || '#0F172A',
    },
    typography: {
      headingFont: inferredBaseline.primaryFonts?.[0] || home?.typography?.fontFamilies?.[0] || 'Inter, system-ui, sans-serif',
      bodyFont: inferredBaseline.primaryFonts?.[1] || inferredBaseline.primaryFonts?.[0] || 'Inter, system-ui, sans-serif',
      h1: home?.typography?.h1FontSize || inferredBaseline.h1Sizes?.[0] || '48px',
      h2: home?.typography?.h2FontSize || '32px',
      h3: home?.typography?.h3FontSize || '24px',
      h4: home?.typography?.h4FontSize || '20px',
      body: home?.typography?.bodyFontSize || inferredBaseline.bodySizes?.[0] || '16px',
      lineHeight: home?.typography?.bodyLineHeight || '1.6',
      nav: home?.typography?.navFontSize || '15px',
      button: home?.typography?.buttonFontSize || '15px',
    },
    components: {
      buttonBorderRadius: home?.buttonStyle?.borderRadius || inferredBaseline.buttonRadii?.[0] || '8px',
      buttonPadding: home?.buttonStyle?.padding || '10px 20px',
      cardBorderRadius: home?.layout?.cardStyles?.[0]?.borderRadius || '12px',
      cardShadow: home?.layout?.cardStyles?.[0]?.boxShadow !== 'none'
        ? (home?.layout?.cardStyles?.[0]?.boxShadow || '0 4px 16px rgba(15, 23, 42, 0.08)')
        : '0 4px 16px rgba(15, 23, 42, 0.08)',
    },
    layout: {
      containerMaxWidth: home?.layout?.containerMaxWidth && home.layout.containerMaxWidth !== 'none'
        ? home.layout.containerMaxWidth
        : '1280px',
      spacingScale: ['4px', '8px', '12px', '16px', '24px', '32px', '48px', '64px', '96px'],
      breakpoints: {
        desktop: '1440px',
        laptop: '1280px',
        tablet: '768px',
        mobile: '390px',
      },
    },
  };
}

export function computeDesignCategoryScores(groupedIssues = [], browserAvailable = true, partialPagesCount = 0) {
  // Deduct ONLY for unique grouped issues that are confirmed ('verified');
  // never deduct twice for repeated occurrences and never deduct for 'unverified' items.
  const ded = (cat) =>
    groupedIssues
      .filter((i) => i.category === cat && i.verificationStatus === 'verified')
      .reduce(
        (s, i) =>
          s + (i.severity === 'critical' ? 22 : i.severity === 'high' ? 12 : i.severity === 'medium' ? 5 : 2),
        0
      );

  const responsive = clampScore(100 - ded('responsive'));
  const functionality = clampScore(100 - ded('functionality'));
  const techPenalty = groupedIssues
    .filter((i) => i.issueDomain === 'technical' && i.verificationStatus === 'verified')
    .reduce(
      (s, i) => s + (i.severity === 'critical' ? 20 : i.severity === 'high' ? 10 : i.severity === 'medium' ? 4 : 2),
      0
    );
  const technicalHealth = clampScore(100 - techPenalty);

  const eightCategories = computeEightCategoryBreakdown(groupedIssues, browserAvailable);
  const designQuality = browserAvailable
    ? clampScore(
        (eightCategories.visualDesign.score * 20 +
          eightCategories.colorConsistency.score * 15 +
          eightCategories.typographyConsistency.score * 15 +
          eightCategories.layoutSpacing.score * 15 +
          eightCategories.headerFooterConsistency.score * 5) /
          70
      )
    : null;

  const summary = {
    designQuality,
    accessibility: eightCategories.accessibility.score,
    responsiveQuality: eightCategories.responsiveDesign.score,
    crossPageConsistency: eightCategories.crossPageConsistency.score,
    technicalHealth,
  };

  if (!browserAvailable) {
    const weightedPartial =
      (responsive * DESIGN_SCORING_WEIGHTS.responsive +
        functionality * DESIGN_SCORING_WEIGHTS.functionality) /
      (DESIGN_SCORING_WEIGHTS.responsive + DESIGN_SCORING_WEIGHTS.functionality);
    // Do not display 100/100 when browser-based inspection could not run
    const cappedOverall = Math.min(90, clampScore(weightedPartial));
    return {
      overall: cappedOverall,
      grade: getScoreGrade(cappedOverall),
      responsive,
      consistency: null,
      functionality,
      technicalHealth,
      summary,
      categories: eightCategories,
      categoryWeights: AUDIT_CATEGORY_WEIGHTS,
      methodology: {
        weights: DESIGN_SCORING_WEIGHTS,
        auditWeights: AUDIT_CATEGORY_WEIGHTS,
        formula:
          'Weighted average of evaluated categories using unique confirmed issues only.',
        partialCapApplied: true,
        notes: [
          'Browser-based checks were unavailable; Design Consistency is marked Unavailable and Overall is capped at 90.',
        ],
      },
    };
  }

  const consistency = clampScore(100 - ded('consistency'));
  const weightedEightSum = Object.values(eightCategories).reduce(
    (sum, cat) => sum + (typeof cat.weightedPoints === 'number' ? cat.weightedPoints : 0),
    0
  );
  let overall = clampScore(weightedEightSum);
  const notes = [];
  if (partialPagesCount > 0) {
    overall = Math.min(95, overall);
    notes.push(`${partialPagesCount} selected page(s) failed to inspect; overall score capped at 95.`);
  }

  return {
    overall,
    grade: getScoreGrade(overall),
    responsive,
    consistency,
    functionality,
    technicalHealth,
    summary,
    categories: eightCategories,
    categoryWeights: AUDIT_CATEGORY_WEIGHTS,
    methodology: {
      weights: DESIGN_SCORING_WEIGHTS,
      auditWeights: AUDIT_CATEGORY_WEIGHTS,
      formula:
        'Overall = Weighted 8-Category Sum (Visual 20, Colour 15, Typography 15, Layout 15, Cross-Page 15, Responsive 10, Accessibility 5, Header/Footer 5) using unique confirmed issues only.',
      partialCapApplied: partialPagesCount > 0,
      notes,
    },
  };
}

/**
 * Execute a full Website Design Inspection across selected same-origin public URLs.
 */
export async function runDesignInspection(rawUrl, options = {}, signal) {
  const validateUrlImpl = options.validateUrlImpl || validateAndResolveUrl;
  const fetchHtmlImpl = options.fetchRawHtmlImpl || fetchRawHtmlSecure;
  const linkCheckImpl = options.checkLinkStatusImpl || checkLinkStatusSecure;
  const inspectBrowserImpl = options.inspectWithBrowserImpl || inspectPageWithBrowser;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};

  onProgress({ phase: 'validating', message: 'Validating target URL & SSRF rules…', completedPages: 0, totalPages: 1 });
  const { parsed } = await validateUrlImpl(rawUrl);
  const canonicalOrigin = parsed.origin;

  const requestedUrls = Array.isArray(options.selectedUrls) && options.selectedUrls.length > 0
    ? options.selectedUrls
    : [parsed.href];

  const targetUrls = [];
  const seen = new Set();
  for (const u of requestedUrls) {
    const norm = normalizeCrawlUrl(u, canonicalOrigin);
    if (norm && !seen.has(norm) && !isSensitiveOrAuthPath(norm)) {
      seen.add(norm);
      targetUrls.push(norm);
    }
    if (targetUrls.length >= 15) break; // Bounded multi-page browser inspection limit
  }
  if (targetUrls.length === 0) {
    const err = new Error('No valid public same-origin URLs selected for inspection.');
    err.status = 400;
    throw err;
  }

  const allIssues = [];
  const allScreenshots = [];
  const typographySamples = [];
  const buttonSamples = [];
  const pageProfiles = [];
  const unverifiedNotes = [];
  const auditedPages = [];
  const failedPages = [];
  let browserInspectionUsed = false;
  let browserUnavailableReason = null;

  for (let idx = 0; idx < targetUrls.length; idx += 1) {
    if (signal?.aborted) break;
    const pageUrl = targetUrls[idx];
    onProgress({
      phase: 'inspecting',
      message: `Inspecting ${pageUrl} (${idx + 1}/${targetUrls.length}) across 5 viewports…`,
      completedPages: idx,
      totalPages: targetUrls.length,
    });

    try {
      const fetched = await fetchHtmlImpl(pageUrl, signal);
      if (Number(fetched?.statusCode) >= 400) {
        throw new Error(`HTTP ${fetched.statusCode} error loading page.`);
      }
      const parsedLinks = extractInternalLinksFromHtml(fetched.html, fetched.finalUrl, canonicalOrigin);
      const sampleLinks = parsedLinks.links.slice(0, 6);
      const linkChecks = await Promise.all(
        sampleLinks.map(async (u) => {
          try {
            return await linkCheckImpl(u, signal);
          } catch (err) {
            return { url: u, ok: false, statusCode: 0, error: err?.message || 'Unreachable' };
          }
        })
      );

      const browserRes = await inspectBrowserImpl(fetched.finalUrl, DESIGN_VIEWPORTS, signal, {
        env: options.env,
        validateUrlImpl,
        screenshotViewportIds: ['desktop', 'tablet', 'mobile'],
      });

      if (browserRes?.available && (browserRes.viewports || []).length > 0) {
        browserInspectionUsed = true;
        const pageEval = evaluateBrowserPageFindings(fetched.finalUrl, browserRes, linkChecks);
        allIssues.push(...pageEval.issues);
        allScreenshots.push(...pageEval.screenshots);
        typographySamples.push(...pageEval.typographySamples);
        buttonSamples.push(...pageEval.buttonSamples);
        unverifiedNotes.push(...pageEval.unverifiedNotes);
        const profile = extractPageDesignProfile(fetched.finalUrl, parsedLinks.title, browserRes);
        pageProfiles.push(profile);
        auditedPages.push({
          url: fetched.finalUrl,
          pageName: profile.pageName,
          title: parsedLinks.title,
          mode: 'browser_cdp',
          viewportsChecked: browserRes.viewports.length,
          consoleErrorsCount: browserRes.consoleErrors?.length || 0,
          jsExceptionsCount: browserRes.jsExceptions?.length || 0,
          failedRequestsCount: browserRes.failedRequests?.length || 0,
        });
      } else {
        browserUnavailableReason = browserRes?.reason || 'Headless Chrome browser unavailable.';
        const staticIssues = analyzeStaticFallbackPage(fetched, fetched.finalUrl, linkChecks);
        allIssues.push(...staticIssues);
        auditedPages.push({
          url: fetched.finalUrl,
          title: parsedLinks.title,
          mode: 'static_only',
          viewportsChecked: 0,
          note: browserUnavailableReason,
        });
      }
    } catch (err) {
      failedPages.push({ url: pageUrl, reason: err?.message || 'Failed to inspect page.' });
    }
  }

  const consistencySummary = browserInspectionUsed
    ? evaluateCrossPageConsistency(typographySamples, buttonSamples)
    : {
        issues: [],
        inferredBaseline: {
          note: 'Computed style baseline unavailable because headless browser inspection did not run.',
          primaryFonts: [],
          h1Sizes: [],
          bodySizes: [],
          buttonRadii: [],
        },
      };
  allIssues.push(...consistencySummary.issues);

  const crossPageComparison = browserInspectionUsed
    ? evaluateCrossPageComparison(pageProfiles)
    : { referencePageUrl: null, referencePageName: null, crossPageScore: null, comparisons: [], issues: [] };
  allIssues.push(...crossPageComparison.issues);

  const groupedIssues = groupDesignIssues(allIssues);
  const scores = computeDesignCategoryScores(groupedIssues, browserInspectionUsed, failedPages.length);
  const pageScores = computePageWiseScores(auditedPages, groupedIssues, pageProfiles, browserInspectionUsed);
  const designSystem = generateUnifiedDesignSystem(pageProfiles, consistencySummary.inferredBaseline);

  const discoveredList = Array.isArray(options.discoveredUrls) && options.discoveredUrls.length > 0
    ? options.discoveredUrls
    : targetUrls;
  const inspectedSet = new Set(auditedPages.map((p) => p.url));
  const failedSet = new Set(failedPages.map((p) => p.url));
  const notYetAnalysedUrls = discoveredList.filter((u) => !inspectedSet.has(u) && !failedSet.has(u));
  const coverage = {
    totalDiscovered: Math.max(discoveredList.length, targetUrls.length),
    totalSelected: targetUrls.length,
    analysedCount: auditedPages.length,
    failedCount: failedPages.length,
    notYetAnalysedCount: notYetAnalysedUrls.length,
    notYetAnalysedUrls: notYetAnalysedUrls.slice(0, 30),
    completeCoverage: failedPages.length === 0 && notYetAnalysedUrls.length === 0 && auditedPages.length > 0,
  };

  const counts = {
    total: groupedIssues.length,
    uniqueIssues: groupedIssues.length,
    totalOccurrences: allIssues.length,
    confirmed: groupedIssues.filter((i) => i.verificationStatus === 'verified').length,
    likely: groupedIssues.filter((i) => i.verificationStatus === 'likely').length,
    unverified: groupedIssues.filter((i) => i.verificationStatus === 'unverified').length,
    critical: groupedIssues.filter((i) => i.severity === 'critical').length,
    high: groupedIssues.filter((i) => i.severity === 'high').length,
    medium: groupedIssues.filter((i) => i.severity === 'medium').length,
    low: groupedIssues.filter((i) => i.severity === 'low').length,
    responsive: groupedIssues.filter((i) => i.category === 'responsive').length,
    consistency: groupedIssues.filter((i) => i.category === 'consistency').length,
    functionality: groupedIssues.filter((i) => i.category === 'functionality').length,
    technical: groupedIssues.filter((i) => i.issueDomain === 'technical').length,
  };

  return {
    id: `dsn_${crypto.randomUUID()}`,
    targetUrl: parsed.href,
    origin: canonicalOrigin,
    auditedAt: new Date().toISOString(),
    inspectionMode: browserInspectionUsed ? 'browser_simulated_viewports' : 'static_fallback',
    simulatedNote: browserInspectionUsed
      ? 'Viewport checks and screenshots use simulated headless Chrome device metrics (1440×900, 1280×800, 768×1024, 390×844, 360×800), not physical mobile hardware.'
      : `Browser-based viewport rendering was unavailable (${browserUnavailableReason}). Only static HTML/link checks were executed; browser scores were not fabricated.`,
    coverage,
    scores,
    pageScores,
    pageProfiles,
    crossPageComparison: {
      referencePageUrl: crossPageComparison.referencePageUrl,
      referencePageName: crossPageComparison.referencePageName,
      crossPageScore: crossPageComparison.crossPageScore,
      comparisons: crossPageComparison.comparisons,
    },
    designSystem,
    counts,
    viewports: DESIGN_VIEWPORTS,
    pages: auditedPages,
    failedPages,
    screenshots: allScreenshots,
    inferredBaseline: consistencySummary.inferredBaseline,
    issues: groupedIssues,
    unverifiedChecks: [
      ...unverifiedNotes,
      'Physical device touch/gesture rendering and authenticated user flows require manual testing.',
    ],
    unavailableChecks: browserInspectionUsed
      ? []
      : [
          `Multi-viewport rendering, screenshots, computed font/color/contrast inspection, and JS console error capture (${browserUnavailableReason || 'headless Chrome unavailable'})`,
        ],
  };
}
