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

function addIssue(issues, { category, severity, title, detail, recommendation }) {
  issues.push({
    id: `${category}-${issues.length + 1}`,
    category,
    severity, // 'high' | 'medium' | 'low' | 'info'
    title,
    detail,
    recommendation,
  });
}

/**
 * Run deterministic SEO, Accessibility, Mobile, Performance, and Link checks on a URL.
 */
export async function runWebsiteAudit(rawUrl, signal) {
  const fetched = await fetchRawHtmlSecure(rawUrl, signal);
  const $ = cheerio.load(fetched.html);
  const issues = [];

  // --- 1. SEO & Technical SEO ---
  let seoScore = 100;
  const title = cleanText($('head title').first().text());
  const metaDesc = cleanText($('meta[name="description"]').attr('content'));
  const canonical = cleanText($('link[rel="canonical"]').attr('href'));
  const robotsMeta = cleanText($('meta[name="robots"]').attr('content'));
  const ogTitle = cleanText($('meta[property="og:title"]').attr('content'));
  const ogDesc = cleanText($('meta[property="og:description"]').attr('content'));
  const h1Count = $('h1').length;
  const ldJsonCount = $('script[type="application/ld+json"]').length;

  if (!title) {
    seoScore -= 20;
    addIssue(issues, {
      category: 'seo',
      severity: 'high',
      title: 'Missing <title> tag',
      detail: 'No document <title> was found in <head>.',
      recommendation: 'Add a unique, descriptive <title> between 30 and 60 characters.',
    });
  } else if (title.length < 15 || title.length > 65) {
    seoScore -= 6;
    addIssue(issues, {
      category: 'seo',
      severity: 'low',
      title: 'Suboptimal <title> length',
      detail: `Current title is ${title.length} characters ("${title.slice(0, 70)}").`,
      recommendation: 'Keep <title> between 30 and 60 characters for optimal search snippet display.',
    });
  }

  if (!metaDesc) {
    seoScore -= 15;
    addIssue(issues, {
      category: 'seo',
      severity: 'high',
      title: 'Missing meta description',
      detail: 'No <meta name="description"> tag was found.',
      recommendation: 'Add a concise <meta name="description"> (120–160 characters) summarizing the page.',
    });
  } else if (metaDesc.length < 50 || metaDesc.length > 165) {
    seoScore -= 5;
    addIssue(issues, {
      category: 'seo',
      severity: 'low',
      title: 'Meta description length outside ideal range',
      detail: `Meta description is ${metaDesc.length} characters.`,
      recommendation: 'Aim for 120–160 characters so search engines do not truncate it.',
    });
  }

  if (!canonical) {
    seoScore -= 10;
    addIssue(issues, {
      category: 'seo',
      severity: 'medium',
      title: 'Missing canonical link',
      detail: 'No <link rel="canonical"> tag was found.',
      recommendation: 'Add <link rel="canonical" href="..."> to prevent duplicate-URL indexing issues.',
    });
  }

  if (h1Count === 0) {
    seoScore -= 12;
    addIssue(issues, {
      category: 'seo',
      severity: 'medium',
      title: 'Missing <h1> heading',
      detail: 'No <h1> element was found on the page.',
      recommendation: 'Include one primary <h1> heading describing the main page topic.',
    });
  } else if (h1Count > 1) {
    seoScore -= 5;
    addIssue(issues, {
      category: 'seo',
      severity: 'low',
      title: `Multiple <h1> headings (${h1Count})`,
      detail: 'Multiple <h1> elements can dilute primary topic hierarchy.',
      recommendation: 'Use a single <h1> for the main title and <h2>–<h6> for subsections.',
    });
  }

  if (!ogTitle || !ogDesc) {
    seoScore -= 6;
    addIssue(issues, {
      category: 'seo',
      severity: 'low',
      title: 'Incomplete Open Graph metadata',
      detail: `og:title=${ogTitle ? 'present' : 'missing'}, og:description=${ogDesc ? 'present' : 'missing'}.`,
      recommendation: 'Add og:title, og:description, and og:image tags for clean social link previews.',
    });
  }

  if (robotsMeta.toLowerCase().includes('noindex')) {
    addIssue(issues, {
      category: 'seo',
      severity: 'info',
      title: 'Page is marked noindex',
      detail: `<meta name="robots" content="${robotsMeta}"> blocks search engine indexing.`,
      recommendation: 'Remove "noindex" if this page should appear in search results.',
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
  const hasMain = $('main, [role="main"]').length > 0;

  if (!htmlLang) {
    a11yScore -= 12;
    addIssue(issues, {
      category: 'accessibility',
      severity: 'medium',
      title: 'Missing lang attribute on <html>',
      detail: 'Screen readers rely on <html lang="..."> to select the right pronunciation.',
      recommendation: 'Set <html lang="en"> (or the page language code).',
    });
  }

  if (imagesMissingAlt > 0) {
    const penalty = Math.min(25, imagesMissingAlt * 5);
    a11yScore -= penalty;
    addIssue(issues, {
      category: 'accessibility',
      severity: 'high',
      title: `${imagesMissingAlt} image(s) missing alt attribute`,
      detail: `${imagesMissingAlt} of ${totalImages} <img> elements have no alt attribute.`,
      recommendation: 'Add descriptive alt="..." text for informative images or alt="" for decorative ones.',
    });
  }

  if (emptyLinks > 0 || emptyButtons > 0) {
    a11yScore -= Math.min(20, (emptyLinks + emptyButtons) * 5);
    addIssue(issues, {
      category: 'accessibility',
      severity: 'medium',
      title: 'Interactive controls missing accessible names',
      detail: `Found ${emptyLinks} empty link(s) and ${emptyButtons} unlabeled button(s).`,
      recommendation: 'Add visible text or an aria-label attribute to all icon-only links and buttons.',
    });
  }

  if (!hasMain) {
    a11yScore -= 6;
    addIssue(issues, {
      category: 'accessibility',
      severity: 'low',
      title: 'Missing <main> landmark',
      detail: 'No <main> or role="main" landmark was found.',
      recommendation: 'Wrap primary page content in a <main> element for keyboard/screen-reader navigation.',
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
      category: 'mobile',
      severity: 'high',
      title: 'Missing mobile viewport meta tag',
      detail: 'No <meta name="viewport"> tag was found.',
      recommendation: 'Add <meta name="viewport" content="width=device-width, initial-scale=1.0"> in <head>.',
    });
  } else if (!viewportMeta.toLowerCase().includes('width=device-width')) {
    mobileScore -= 20;
    addIssue(issues, {
      category: 'mobile',
      severity: 'medium',
      title: 'Viewport meta missing width=device-width',
      detail: `Current viewport content: "${viewportMeta}".`,
      recommendation: 'Include width=device-width so mobile browsers do not zoom out to a desktop layout.',
    });
  }

  if (viewportMeta.toLowerCase().includes('user-scalable=no') || viewportMeta.toLowerCase().includes('maximum-scale=1')) {
    mobileScore -= 10;
    addIssue(issues, {
      category: 'mobile',
      severity: 'medium',
      title: 'Pinch-to-zoom restricted in viewport meta',
      detail: `Viewport "${viewportMeta}" restricts user zooming.`,
      recommendation: 'Avoid user-scalable=no or maximum-scale=1 for mobile accessibility.',
    });
  }

  if (fixedWidthElements > 0) {
    mobileScore -= Math.min(20, fixedWidthElements * 5);
    addIssue(issues, {
      category: 'mobile',
      severity: 'medium',
      title: `${fixedWidthElements} element(s) with wide inline pixel widths`,
      detail: 'Inline styles with width > 420px can cause horizontal scrolling on 320px–430px screens.',
      recommendation: 'Replace fixed pixel widths with max-width: 100% or responsive CSS grids/flex.',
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
      category: 'performance',
      severity: 'medium',
      title: 'Slow HTML server response time',
      detail: `Initial HTML response took ${fetched.responseTimeMs} ms.`,
      recommendation: 'Enable server/CDN caching or optimize backend TTFB under 600 ms.',
    });
  }

  if (fetched.byteLength > 250 * 1024) {
    perfScore -= 12;
    addIssue(issues, {
      category: 'performance',
      severity: 'medium',
      title: 'Large HTML document payload',
      detail: `HTML size is ${Math.round(fetched.byteLength / 1024)} KB.`,
      recommendation: 'Reduce inline payloads/DOM size or split content across routes.',
    });
  }

  if (!contentEncoding) {
    perfScore -= 8;
    addIssue(issues, {
      category: 'performance',
      severity: 'low',
      title: 'No HTTP compression detected on HTML response',
      detail: 'Response headers did not include Content-Encoding (gzip/br).',
      recommendation: 'Enable Brotli or Gzip compression on your web server or CDN.',
    });
  }

  if (blockingHeadScripts > 0) {
    perfScore -= Math.min(20, blockingHeadScripts * 5);
    addIssue(issues, {
      category: 'performance',
      severity: 'medium',
      title: `${blockingHeadScripts} render-blocking script(s) in <head>`,
      detail: 'Scripts without defer, async, or type="module" block HTML parsing.',
      recommendation: 'Add defer or async attributes to non-critical <head> scripts.',
    });
  }

  // --- 5. Sampled Link Check (up to 6 HTTP/HTTPS links) ---
  const candidateLinks = [];
  const seenUrls = new Set();
  $('a[href]').each((_, el) => {
    if (candidateLinks.length >= 6) return;
    const href = cleanText($(el).attr('href'));
    if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:')) {
      return;
    }
    try {
      const abs = new URL(href, fetched.finalUrl);
      if ((abs.protocol === 'http:' || abs.protocol === 'https:') && !seenUrls.has(abs.href)) {
        seenUrls.add(abs.href);
        candidateLinks.push(abs.href);
      }
    } catch {
      // ignore invalid
    }
  });

  const linkChecks = await Promise.all(
    candidateLinks.map(async (linkUrl) => {
      try {
        return await checkLinkStatusSecure(linkUrl, signal);
      } catch (err) {
        return { url: linkUrl, ok: false, statusCode: 0, error: err.message };
      }
    })
  );

  const brokenLinks = linkChecks.filter((l) => !l.ok);
  if (brokenLinks.length > 0) {
    seoScore -= Math.min(20, brokenLinks.length * 7);
    addIssue(issues, {
      category: 'links',
      severity: 'high',
      title: `${brokenLinks.length} broken or unreachable sampled link(s)`,
      detail: brokenLinks.map((b) => `${b.url} (${b.statusCode || b.error})`).join('; '),
      recommendation: 'Update or remove broken href targets and verify external URLs.',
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
    url: fetched.finalUrl,
    statusCode: fetched.statusCode,
    auditedAt: new Date().toISOString(),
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
      sampledLinksChecked: linkChecks.length,
      brokenLinksCount: brokenLinks.length,
    },
    linkChecks,
    issues,
    completedChecks: [
      'HTTP status, response time (TTFB), compression header & HTML payload size',
      'Title, meta description, canonical, robots, OpenGraph, H1 & JSON-LD structured data',
      'HTML lang attribute, image alt tags, <main> landmark & unlabeled buttons/links',
      'Mobile viewport meta tag & inline fixed-width overflow heuristics',
      `Sampled link reachability check (${linkChecks.length} HTTP/HTTPS links tested)`,
    ],
    unavailableChecks: [
      'Core Web Vitals (LCP, INP, CLS) — requires live browser Lighthouse execution',
      'Post-JavaScript rendered DOM audit for client-only SPAs',
      'Full multi-page site crawl beyond the sampled links on this URL',
    ],
  };
}
