import * as cheerio from 'cheerio';
import {
  checkLinkStatusSecure,
  fetchRawHtmlSecure,
} from './webFetchService.js';

function cleanText(val = '') {
  return String(val || '').replace(/\s+/g, ' ').trim();
}

function clampScore(n) {
  return Math.max(0, Math.min(100, Math.round(n)));
}

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'fbclid',
  'gclid',
  'ref',
]);

export function detectAuditMode(rawUrl) {
  const parsed = new URL(rawUrl);
  const p = parsed.pathname || '/';
  return p === '/' || p === '' || p === '/index.html' || p === '/index.php' ? 'site' : 'page';
}

export function normalizeCrawlUrl(rawUrl, expectedOrigin) {
  try {
    const parsed = new URL(rawUrl, expectedOrigin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.origin !== expectedOrigin) return null;
    parsed.hash = '';
    for (const key of [...parsed.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.delete(key);
      }
    }
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
      parsed.pathname = parsed.pathname.slice(0, -1);
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function parseRobotsTxt(text = '') {
  const disallowed = [];
  let inStarGroup = false;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.split('#')[0].trim();
    if (!line) continue;
    const lower = line.toLowerCase();
    if (lower.startsWith('user-agent:')) {
      const agent = line.slice(11).trim();
      inStarGroup = agent === '*';
    } else if (inStarGroup && lower.startsWith('disallow:')) {
      const pathRule = line.slice(9).trim();
      if (pathRule) disallowed.push(pathRule);
    }
  }
  return disallowed;
}

function isDisallowedByRobots(urlStr, disallowedRules) {
  if (!disallowedRules.length) return false;
  try {
    const { pathname } = new URL(urlStr);
    return disallowedRules.some((rule) => rule === '/' || pathname.startsWith(rule));
  } catch {
    return false;
  }
}

async function fetchRobotsRules(origin, signal, fetchHtmlImpl = fetchRawHtmlSecure) {
  try {
    const res = await fetchHtmlImpl(`${origin}/robots.txt`, signal, { maxBytes: 256 * 1024 });
    return { found: true, status: 'Respected', rules: parseRobotsTxt(res.html) };
  } catch (err) {
    const msg = String(err?.message || '');
    const status = msg.includes('403') || msg.includes('429') ? `Blocked (${msg})` : 'None';
    return { found: false, status, rules: [] };
  }
}

async function fetchSitemapUrls(origin, signal, fetchHtmlImpl = fetchRawHtmlSecure) {
  const discovered = [];
  let sitemapFound = false;
  let sitemapStatus = 'None';
  const extractLocs = (xml) => {
    const locs = [];
    const regex = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
    let m;
    while ((m = regex.exec(xml)) !== null) {
      locs.push(m[1].trim());
    }
    return locs;
  };

  try {
    const res = await fetchHtmlImpl(`${origin}/sitemap.xml`, signal, {
      allowXml: true,
      maxBytes: 1024 * 1024,
    });
    sitemapFound = true;
    sitemapStatus = 'Found';
    const xml = res.html || '';
    if (xml.includes('<sitemapindex')) {
      const childSitemaps = extractLocs(xml).slice(0, 2);
      for (const smUrl of childSitemaps) {
        try {
          const child = await fetchHtmlImpl(smUrl, signal, { allowXml: true, maxBytes: 1024 * 1024 });
          discovered.push(...extractLocs(child.html || ''));
        } catch {
          // ignore unreachable child sitemap
        }
      }
    } else {
      discovered.push(...extractLocs(xml));
    }
  } catch (err) {
    const msg = String(err?.message || '');
    if (msg.includes('403') || msg.includes('429')) {
      sitemapStatus = `Blocked (${msg})`;
    } else if (msg.toLowerCase().includes('timed out')) {
      sitemapStatus = 'Timeout';
    }
  }

  return { sitemapFound, sitemapStatus, urls: discovered.slice(0, 60) };
}

function addIssue(issues, { pageUrl, category, severity, title, detail, recommendation }) {
  issues.push({
    id: `${category}-${issues.length + 1}`,
    pageUrl,
    category,
    severity,
    title,
    detail,
    recommendation,
  });
}

export async function analyzeFetchedPage(fetched, signal, linkCheckImpl = checkLinkStatusSecure) {
  const pageUrl = fetched.finalUrl;
  const $ = cheerio.load(fetched.html || '');
  const issues = [];
  const pageOrigin = new URL(pageUrl).origin;

  // --- 1. SEO ---
  let seoScore = 100;
  const title = cleanText($('head title').first().text());
  const metaDesc = cleanText($('meta[name="description"]').attr('content'));
  const canonical = cleanText($('link[rel="canonical"]').attr('href'));
  const robotsMeta = cleanText($('meta[name="robots"]').attr('content'));
  const ogTitle = cleanText($('meta[property="og:title"]').attr('content'));
  const ogDesc = cleanText($('meta[property="og:description"]').attr('content'));
  const h1Count = $('h1').length;
  const ldJsonCount = $('script[type="application/ld+json"]').length;

  // Heading hierarchy check (H1..H6)
  const headingLevels = [];
  $('h1, h2, h3, h4, h5, h6').each((_, el) => {
    headingLevels.push(Number(el.tagName[1]));
  });
  let skippedHeadingHierarchy = false;
  for (let i = 1; i < headingLevels.length; i += 1) {
    if (headingLevels[i] - headingLevels[i - 1] > 1) {
      skippedHeadingHierarchy = true;
      break;
    }
  }

  if (!title) {
    seoScore -= 20;
    addIssue(issues, {
      pageUrl,
      category: 'seo',
      severity: 'high',
      title: 'Missing <title> tag',
      detail: 'No document <title> was found in <head>.',
      recommendation: 'Add a unique, descriptive <title> between 30 and 60 characters.',
    });
  } else if (title.length < 15 || title.length > 65) {
    seoScore -= 6;
    addIssue(issues, {
      pageUrl,
      category: 'seo',
      severity: 'low',
      title: 'Suboptimal <title> length',
      detail: `Title is ${title.length} characters ("${title.slice(0, 70)}").`,
      recommendation: 'Keep <title> between 30 and 60 characters.',
    });
  }

  if (!metaDesc) {
    seoScore -= 15;
    addIssue(issues, {
      pageUrl,
      category: 'seo',
      severity: 'high',
      title: 'Missing meta description',
      detail: 'No <meta name="description"> tag was found.',
      recommendation: 'Add a concise <meta name="description"> (120–160 characters).',
    });
  } else if (metaDesc.length < 50 || metaDesc.length > 165) {
    seoScore -= 5;
    addIssue(issues, {
      pageUrl,
      category: 'seo',
      severity: 'low',
      title: 'Meta description length outside ideal range',
      detail: `Meta description is ${metaDesc.length} characters.`,
      recommendation: 'Aim for 120–160 characters.',
    });
  }

  if (!canonical) {
    seoScore -= 10;
    addIssue(issues, {
      pageUrl,
      category: 'seo',
      severity: 'medium',
      title: 'Missing canonical link',
      detail: 'No <link rel="canonical"> tag was found.',
      recommendation: 'Add <link rel="canonical" href="..."> to prevent duplicate indexing.',
    });
  }

  if (h1Count === 0) {
    seoScore -= 12;
    addIssue(issues, {
      pageUrl,
      category: 'seo',
      severity: 'medium',
      title: 'Missing <h1> heading',
      detail: 'No <h1> element was found on this page.',
      recommendation: 'Include one primary <h1> heading.',
    });
  } else if (h1Count > 1) {
    seoScore -= 5;
    addIssue(issues, {
      pageUrl,
      category: 'seo',
      severity: 'low',
      title: `Multiple <h1> headings (${h1Count})`,
      detail: 'Multiple <h1> elements can dilute heading hierarchy.',
      recommendation: 'Use a single <h1> for the main page heading.',
    });
  }

  if (skippedHeadingHierarchy) {
    seoScore -= 4;
    addIssue(issues, {
      pageUrl,
      category: 'seo',
      severity: 'low',
      title: 'Skipped heading levels',
      detail: `Heading order jumps levels (${headingLevels.slice(0, 8).map((l) => `H${l}`).join(' -> ')}).`,
      recommendation: 'Avoid skipping heading levels (e.g. H1 -> H3 without H2).',
    });
  }

  if (!ogTitle || !ogDesc) {
    seoScore -= 6;
    addIssue(issues, {
      pageUrl,
      category: 'seo',
      severity: 'low',
      title: 'Incomplete Open Graph metadata',
      detail: `og:title=${ogTitle ? 'present' : 'missing'}, og:description=${ogDesc ? 'present' : 'missing'}.`,
      recommendation: 'Add og:title, og:description, and og:image tags.',
    });
  }

  if (robotsMeta.toLowerCase().includes('noindex')) {
    addIssue(issues, {
      pageUrl,
      category: 'seo',
      severity: 'info',
      title: 'Page is marked noindex',
      detail: `<meta name="robots" content="${robotsMeta}"> blocks indexing.`,
      recommendation: 'Remove noindex if this page should appear in search results.',
    });
  }

  // --- 2. Accessibility ---
  let a11yScore = 100;
  const htmlLang = cleanText($('html').attr('lang'));
  const totalImages = $('img').length;
  const imagesMissingAlt = $('img').filter((_, el) => $(el).attr('alt') === undefined).length;
  const emptyLinks = $('a').filter((_, el) => {
    const txt = cleanText($(el).text());
    const aria = cleanText($(el).attr('aria-label') || $(el).attr('title'));
    const imgAlt = cleanText($(el).find('img[alt]').first().attr('alt'));
    return !txt && !aria && !imgAlt;
  }).length;
  const emptyButtons = $('button').filter((_, el) => {
    const txt = cleanText($(el).text());
    const aria = cleanText($(el).attr('aria-label') || $(el).attr('title'));
    return !txt && !aria;
  }).length;
  const unlabeledInputs = $('input, select, textarea').filter((_, el) => {
    const type = String($(el).attr('type') || '').toLowerCase();
    if (type === 'hidden' || type === 'submit' || type === 'button' || type === 'reset') return false;
    const id = $(el).attr('id');
    const hasForLabel = id ? $('label').filter((_, l) => $(l).attr('for') === id).length > 0 : false;
    const wrappedLabel = $(el).closest('label').length > 0;
    const aria = cleanText($(el).attr('aria-label') || $(el).attr('aria-labelledby'));
    return !hasForLabel && !wrappedLabel && !aria;
  }).length;
  const hasMain = $('main, [role="main"]').length > 0;

  if (!htmlLang) {
    a11yScore -= 12;
    addIssue(issues, {
      pageUrl,
      category: 'accessibility',
      severity: 'medium',
      title: 'Missing lang attribute on <html>',
      detail: 'Screen readers rely on <html lang="...">.',
      recommendation: 'Add <html lang="en"> or the appropriate language code.',
    });
  }

  if (imagesMissingAlt > 0) {
    a11yScore -= Math.min(25, imagesMissingAlt * 5);
    addIssue(issues, {
      pageUrl,
      category: 'accessibility',
      severity: 'high',
      title: `${imagesMissingAlt} image(s) missing alt attribute`,
      detail: `${imagesMissingAlt} of ${totalImages} <img> elements lack an alt attribute.`,
      recommendation: 'Provide descriptive alt text or alt="" for decorative images.',
    });
  }

  if (emptyLinks > 0 || emptyButtons > 0) {
    a11yScore -= Math.min(20, (emptyLinks + emptyButtons) * 5);
    addIssue(issues, {
      pageUrl,
      category: 'accessibility',
      severity: 'medium',
      title: 'Interactive controls missing accessible names',
      detail: `Found ${emptyLinks} empty link(s) and ${emptyButtons} unlabeled button(s).`,
      recommendation: 'Add visible text or aria-label to icon-only controls.',
    });
  }

  if (unlabeledInputs > 0) {
    a11yScore -= Math.min(15, unlabeledInputs * 5);
    addIssue(issues, {
      pageUrl,
      category: 'accessibility',
      severity: 'medium',
      title: `${unlabeledInputs} form field(s) missing accessible label`,
      detail: 'Inputs/selects/textareas without <label>, aria-label, or aria-labelledby.',
      recommendation: 'Associate every form control with a <label for="..."> or aria-label.',
    });
  }

  if (!hasMain) {
    a11yScore -= 6;
    addIssue(issues, {
      pageUrl,
      category: 'accessibility',
      severity: 'low',
      title: 'Missing <main> landmark',
      detail: 'No <main> or role="main" landmark found.',
      recommendation: 'Wrap primary content inside <main>.',
    });
  }

  // --- 3. Mobile Responsiveness ---
  let mobileScore = 100;
  const viewportMeta = cleanText($('meta[name="viewport"]').attr('content'));
  const fixedWidthElements = $('[style*="width:"]').filter((_, el) => {
    const style = $(el).attr('style') || '';
    const m = style.match(/(?:^|;)\s*width\s*:\s*(\d+)px/i);
    return m && Number(m[1]) > 420;
  }).length;

  if (!viewportMeta) {
    mobileScore -= 35;
    addIssue(issues, {
      pageUrl,
      category: 'mobile',
      severity: 'high',
      title: 'Missing mobile viewport meta tag',
      detail: 'No <meta name="viewport"> tag found.',
      recommendation: 'Add <meta name="viewport" content="width=device-width, initial-scale=1.0">.',
    });
  } else if (!viewportMeta.toLowerCase().includes('width=device-width')) {
    mobileScore -= 20;
    addIssue(issues, {
      pageUrl,
      category: 'mobile',
      severity: 'medium',
      title: 'Viewport meta missing width=device-width',
      detail: `Current viewport: "${viewportMeta}".`,
      recommendation: 'Set width=device-width in the viewport meta tag.',
    });
  }

  if (viewportMeta.toLowerCase().includes('user-scalable=no') || viewportMeta.toLowerCase().includes('maximum-scale=1')) {
    mobileScore -= 10;
    addIssue(issues, {
      pageUrl,
      category: 'mobile',
      severity: 'medium',
      title: 'Pinch-to-zoom restricted',
      detail: `Viewport "${viewportMeta}" restricts user zooming.`,
      recommendation: 'Remove user-scalable=no / maximum-scale=1.',
    });
  }

  if (fixedWidthElements > 0) {
    mobileScore -= Math.min(20, fixedWidthElements * 5);
    addIssue(issues, {
      pageUrl,
      category: 'mobile',
      severity: 'medium',
      title: `${fixedWidthElements} element(s) with wide inline pixel widths`,
      detail: 'Inline styles with width > 420px can cause horizontal overflow on mobile.',
      recommendation: 'Use max-width: 100% or responsive CSS grids/flex.',
    });
  }

  // --- 4. Performance (Static HTML & Server Timing) ---
  let perfScore = 100;
  const contentEncoding = cleanText(fetched.headers['content-encoding']);
  const blockingHeadScripts = $('head script[src]').filter((_, el) => {
    return $(el).attr('async') === undefined && $(el).attr('defer') === undefined && $(el).attr('type') !== 'module';
  }).length;
  const totalScripts = $('script[src]').length;
  const totalStylesheets = $('link[rel="stylesheet"]').length;
  const nonLazyImages = $('img').filter((_, el) => $(el).attr('loading') !== 'lazy').length;

  if (fetched.responseTimeMs > 1500) {
    perfScore -= 15;
    addIssue(issues, {
      pageUrl,
      category: 'performance',
      severity: 'medium',
      title: 'Slow HTML response time',
      detail: `Server responded in ${fetched.responseTimeMs} ms.`,
      recommendation: 'Optimize server/CDN caching to keep TTFB under 600 ms.',
    });
  }

  if (fetched.byteLength > 250 * 1024) {
    perfScore -= 12;
    addIssue(issues, {
      pageUrl,
      category: 'performance',
      severity: 'medium',
      title: 'Large HTML payload',
      detail: `HTML size is ${Math.round(fetched.byteLength / 1024)} KB.`,
      recommendation: 'Reduce inline payloads or split large templates.',
    });
  }

  if (!contentEncoding) {
    perfScore -= 8;
    addIssue(issues, {
      pageUrl,
      category: 'performance',
      severity: 'low',
      title: 'No HTTP compression header detected',
      detail: 'Content-Encoding (gzip/br) was absent on the HTML response.',
      recommendation: 'Enable Brotli or Gzip compression on your server/CDN.',
    });
  }

  if (blockingHeadScripts > 0) {
    perfScore -= Math.min(20, blockingHeadScripts * 5);
    addIssue(issues, {
      pageUrl,
      category: 'performance',
      severity: 'medium',
      title: `${blockingHeadScripts} render-blocking script(s) in <head>`,
      detail: 'Scripts without defer, async, or type="module" block HTML parsing.',
      recommendation: 'Add defer or async to non-critical <head> scripts.',
    });
  }

  // --- 5. Internal/External Link Discovery & Sampled Link Check ---
  const internalLinks = [];
  const externalLinks = [];
  const sampleCandidates = [];
  const seenUrls = new Set();

  $('a[href]').each((_, el) => {
    const href = cleanText($(el).attr('href'));
    if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:')) {
      return;
    }
    try {
      const abs = new URL(href, pageUrl);
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return;
      if (abs.origin === pageOrigin) {
        const norm = normalizeCrawlUrl(abs.href, pageOrigin);
        if (norm) internalLinks.push(norm);
      } else {
        externalLinks.push(abs.href);
      }
      if (!seenUrls.has(abs.href) && sampleCandidates.length < 6) {
        seenUrls.add(abs.href);
        sampleCandidates.push(abs.href);
      }
    } catch {
      // ignore
    }
  });

  const linkChecks = await Promise.all(
    sampleCandidates.map(async (linkUrl) => {
      try {
        return await linkCheckImpl(linkUrl, signal);
      } catch (err) {
        return { url: linkUrl, ok: false, statusCode: 0, error: err.message };
      }
    })
  );

  const brokenLinks = linkChecks.filter((l) => !l.ok);
  if (brokenLinks.length > 0) {
    seoScore -= Math.min(20, brokenLinks.length * 7);
    addIssue(issues, {
      pageUrl,
      category: 'links',
      severity: 'high',
      title: `${brokenLinks.length} broken or unreachable link(s)`,
      detail: brokenLinks.map((b) => `${b.url} (${b.statusCode || b.error})`).join('; '),
      recommendation: 'Fix or remove broken destination URLs on this page.',
    });
  }

  const scores = {
    seo: clampScore(seoScore),
    accessibility: clampScore(a11yScore),
    mobile: clampScore(mobileScore),
    performance: clampScore(perfScore),
  };
  scores.overall = clampScore(
    (scores.seo + scores.accessibility + scores.mobile + scores.performance) / 4
  );

  return {
    url: pageUrl,
    statusCode: fetched.statusCode,
    scores,
    metrics: {
      responseTimeMs: fetched.responseTimeMs,
      htmlBytes: fetched.byteLength,
      compression: contentEncoding || 'None detected',
      title,
      titleLength: title.length,
      metaDescriptionLength: metaDesc.length,
      canonical: canonical || null,
      h1Count,
      ldJsonCount,
      totalImages,
      imagesMissingAlt,
      nonLazyImages,
      totalScripts,
      blockingHeadScripts,
      totalStylesheets,
      viewportMeta: viewportMeta || null,
      internalLinksCount: new Set(internalLinks).size,
      externalLinksCount: new Set(externalLinks).size,
      sampledLinksChecked: linkChecks.length,
      brokenLinksCount: brokenLinks.length,
    },
    discoveredInternalLinks: [...new Set(internalLinks)],
    linkChecks,
    issues,
  };
}

/**
 * Audit either a single page (Mode B) or crawl same-origin internal pages (Mode A).
 */
export async function runWebsiteAudit(rawUrl, options = {}, signal) {
  const requestedMode = options.mode === 'page' || options.mode === 'site' ? options.mode : detectAuditMode(rawUrl);
  const maxPages = requestedMode === 'page' ? 1 : Math.max(1, Math.min(25, Number(options.maxPages) || 20));
  const maxDepth = requestedMode === 'page' ? 0 : Math.max(0, Math.min(3, Number(options.maxDepth) ?? 2));
  const effectiveMode = maxPages === 1 ? 'page' : requestedMode;
  const deadlineMs =
    Number(options.deadlineMs) > 0 ? Math.min(120000, Number(options.deadlineMs)) : 90000;
  const deadlineAt = Date.now() + deadlineMs;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const fetchHtmlImpl =
    typeof options.fetchRawHtmlImpl === 'function' ? options.fetchRawHtmlImpl : fetchRawHtmlSecure;
  const linkCheckImpl =
    typeof options.checkLinkStatusImpl === 'function'
      ? options.checkLinkStatusImpl
      : checkLinkStatusSecure;

  onProgress({ phase: 'initial', crawledCount: 0, maxPages, discoveredCount: 1, message: 'Fetching starting page…' });

  // Initial fetch establishes canonical origin (handles www / non-www redirects)
  const initialFetch = await fetchHtmlImpl(rawUrl, signal);
  const canonicalOrigin = new URL(initialFetch.finalUrl).origin;
  const startNorm = normalizeCrawlUrl(initialFetch.finalUrl, canonicalOrigin) || initialFetch.finalUrl;

  const initialPage = await analyzeFetchedPage(initialFetch, signal, linkCheckImpl);

  if (effectiveMode === 'page') {
    onProgress({ phase: 'finalizing', crawledCount: 1, maxPages: 1, discoveredCount: 1, message: 'Finalizing single-page audit…' });
    return {
      mode: 'page',
      url: initialPage.url,
      auditedAt: new Date().toISOString(),
      scores: initialPage.scores,
      metrics: initialPage.metrics,
      crawlSummary: {
        maxPages: 1,
        maxDepth: 0,
        crawledCount: 1,
        skippedCount: 0,
        failedCount: 0,
        remainingQueuedCount: 0,
        sitemapFound: false,
        robotsTxtRespected: false,
        partialCrawl: false,
      },
      pages: [initialPage],
      failedPages: [],
      issues: initialPage.issues,
      linkChecks: initialPage.linkChecks,
      completedChecks: [
        'Single-page SEO, heading hierarchy, OpenGraph & JSON-LD audit',
        'Accessibility (lang, alt, landmarks, interactive names & form labels)',
        'Mobile viewport & fixed-width overflow indicators',
        'Static HTML size, TTFB response time, compression & blocking scripts',
        `Sampled link reachability check (${initialPage.linkChecks.length} links tested)`,
      ],
      unavailableChecks: [
        'Core Web Vitals (LCP, INP, CLS) — requires live browser Lighthouse execution',
        'Post-JavaScript rendered DOM audit for client-only SPAs',
        'Site-wide crawl (use root domain URL for website-wide crawl)',
      ],
    };
  }

  // Mode A: Website-Wide Crawl
  onProgress({
    phase: 'robots_sitemap',
    crawledCount: 1,
    maxPages,
    discoveredCount: initialPage.discoveredInternalLinks.length + 1,
    message: 'Checking robots.txt and sitemap.xml…',
  });
  const [robots, sitemap] = await Promise.all([
    fetchRobotsRules(canonicalOrigin, signal, fetchHtmlImpl),
    fetchSitemapUrls(canonicalOrigin, signal, fetchHtmlImpl),
  ]);

  const visited = new Set([startNorm]);
  const pages = [initialPage];
  const failedPages = [];
  let skippedCount = 0;
  let blockedCount = 0;
  let timedOutBudget = false;

  const queue = [];
  const enqueue = (candidateUrl, depth) => {
    if (depth > maxDepth) return;
    const norm = normalizeCrawlUrl(candidateUrl, canonicalOrigin);
    if (!norm) return;
    if (visited.has(norm)) return;
    if (isDisallowedByRobots(norm, robots.rules)) {
      skippedCount += 1;
      visited.add(norm);
      return;
    }
    visited.add(norm);
    queue.push({ url: norm, depth });
  };

  for (const u of initialPage.discoveredInternalLinks) enqueue(u, 1);
  for (const u of sitemap.urls) enqueue(u, 1);

  const CONCURRENCY = 3;
  while (queue.length > 0 && pages.length < maxPages) {
    if (signal?.aborted) {
      timedOutBudget = true;
      break;
    }
    if (Date.now() >= deadlineAt) {
      timedOutBudget = true;
      break;
    }
    const slots = Math.min(CONCURRENCY, maxPages - pages.length, queue.length);
    const batch = queue.splice(0, slots);

    onProgress({
      phase: 'crawling',
      crawledCount: pages.length,
      maxPages,
      discoveredCount: visited.size,
      message: `Crawling pages (${pages.length}/${maxPages})…`,
    });

    await Promise.all(
      batch.map(async (item) => {
        if (signal?.aborted || Date.now() >= deadlineAt) {
          timedOutBudget = true;
          return;
        }
        try {
          const fetched = await fetchHtmlImpl(item.url, signal);
          const finalNorm = normalizeCrawlUrl(fetched.finalUrl, canonicalOrigin);
          if (finalNorm && finalNorm !== item.url && pages.some((p) => normalizeCrawlUrl(p.url, canonicalOrigin) === finalNorm)) {
            skippedCount += 1;
            return;
          }
          const analyzed = await analyzeFetchedPage(fetched, signal, linkCheckImpl);
          pages.push(analyzed);
          if (item.depth < maxDepth) {
            for (const link of analyzed.discoveredInternalLinks) {
              enqueue(link, item.depth + 1);
            }
          }
        } catch (err) {
          if (signal?.aborted) {
            timedOutBudget = true;
            return;
          }
          const msg = String(err?.message || 'Fetch failed');
          const isBlocked = /403|429|access denied|blocks automated/i.test(msg);
          if (isBlocked) blockedCount += 1;
          failedPages.push({
            url: item.url,
            category: isBlocked ? 'blocked' : msg.toLowerCase().includes('timed out') ? 'timeout' : 'error',
            reason: msg,
          });
        }
      })
    );

    if (queue.length > 0 && pages.length < maxPages && !signal?.aborted && Date.now() < deadlineAt) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  onProgress({
    phase: 'finalizing',
    crawledCount: pages.length,
    maxPages,
    discoveredCount: visited.size,
    message: 'Calculating scores and checks…',
  });

  const avg = (key) =>
    clampScore(pages.reduce((sum, p) => sum + p.scores[key], 0) / Math.max(1, pages.length));

  const scores = {
    seo: avg('seo'),
    accessibility: avg('accessibility'),
    mobile: avg('mobile'),
    performance: avg('performance'),
    overall: avg('overall'),
  };

  const allIssues = pages.flatMap((p) => p.issues);
  const partialCrawl = timedOutBudget || queue.length > 0 || failedPages.length > 0 || pages.length === 1;

  return {
    mode: 'site',
    url: initialPage.url,
    auditedAt: new Date().toISOString(),
    scores,
    metrics: initialPage.metrics,
    crawlSummary: {
      maxPages,
      maxDepth,
      discoveredCount: visited.size,
      crawledCount: pages.length,
      skippedCount,
      blockedCount,
      failedCount: failedPages.length,
      remainingQueuedCount: queue.length,
      sitemapFound: sitemap.sitemapFound,
      sitemapStatus: sitemap.sitemapStatus,
      robotsTxtRespected: robots.found,
      robotsStatus: robots.status,
      partialCrawl,
      timedOut: timedOutBudget,
    },
    pages: pages.map(({ discoveredInternalLinks, ...rest }) => rest),
    failedPages,
    issues: allIssues,
    linkChecks: initialPage.linkChecks,
    completedChecks: [
      `Website-wide crawl (${pages.length} page(s) crawled out of ${visited.size} discovered, limit ${maxPages}, depth ${maxDepth})`,
      `sitemap.xml: ${sitemap.sitemapStatus}`,
      `robots.txt: ${robots.status}`,
      'Per-page SEO, Accessibility, Mobile, Performance & sampled Link checks',
    ],
    unavailableChecks: [
      'Core Web Vitals (LCP, INP, CLS) — requires live browser Lighthouse execution',
      'Post-JavaScript rendered DOM audit for client-only SPAs',
      ...(timedOutBudget
        ? [`Crawl stopped at the time budget after ${pages.length} page(s) to return a timely report`]
        : []),
      ...(pages.length === 1
        ? ['Only 1 page (homepage) was audited; additional internal pages were blocked or unavailable from this server']
        : []),
      ...(queue.length > 0
        ? [`${queue.length} additional discovered URL(s) were not crawled due to the ${maxPages}-page limit`]
        : []),
    ],
  };
}
