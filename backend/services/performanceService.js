/**
 * Performance & Speed Analysis Service for Website Design Auditor.
 * Computes Google Core Web Vitals statuses, Desktop vs Mobile comparisons,
 * resource bottleneck detection, and actionable recommendations strictly from
 * observed browser Performance API / HTTP evidence (never fabricated).
 */

export const DEFAULT_PERFORMANCE_SETTINGS = Object.freeze({
  device: 'both', // 'desktop' | 'mobile' | 'both'
  loadType: 'cold', // 'cold' | 'repeat' | 'both'
  testRuns: 1, // 1 | 3 | 5
  networkProfile: 'normal', // 'normal' | 'slow4g'
});

export function normalizePerformanceSettings(raw = {}) {
  const device = ['desktop', 'mobile', 'both'].includes(raw?.device) ? raw.device : 'both';
  const loadType = ['cold', 'repeat', 'both'].includes(raw?.loadType) ? raw.loadType : 'cold';
  const parsedRuns = Number(raw?.testRuns);
  const testRuns = [1, 3, 5].includes(parsedRuns) ? parsedRuns : 1;
  const networkProfile = ['normal', 'slow4g'].includes(raw?.networkProfile) ? raw.networkProfile : 'normal';
  return { device, loadType, testRuns, networkProfile };
}

export const CWV_THRESHOLDS = Object.freeze({
  lcpMs: { good: 2500, poor: 4000, label: 'Largest Contentful Paint (LCP)', unit: 'ms' },
  inpMs: { good: 200, poor: 500, label: 'Interaction to Next Paint (INP)', unit: 'ms' },
  cls: { good: 0.1, poor: 0.25, label: 'Cumulative Layout Shift (CLS)', unit: '' },
  fcpMs: { good: 1800, poor: 3000, label: 'First Contentful Paint (FCP)', unit: 'ms' },
  ttfbMs: { good: 800, poor: 1800, label: 'Time to First Byte (TTFB)', unit: 'ms' },
  loadTimeMs: { good: 3000, poor: 6000, label: 'Page Load Time', unit: 'ms' },
});

export function evaluateMetricStatus(metricKey, value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 'not_measured';
  }
  const t = CWV_THRESHOLDS[metricKey];
  if (!t) return 'not_measured';
  if (value <= t.good) return 'good';
  if (value <= t.poor) return 'needs_improvement';
  return 'poor';
}

function avgOf(values = []) {
  const valid = values.filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  if (valid.length === 0) return null;
  const sum = valid.reduce((a, b) => a + b, 0);
  return Math.round((sum / valid.length) * 1000) / 1000;
}

function roundMetric(val, decimals = 0) {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return null;
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function detectPageStack(resources = [], domStack = []) {
  const stack = new Set(Array.isArray(domStack) ? domStack : []);
  for (const r of resources) {
    const low = String(r?.name || '').toLowerCase();
    if (low.includes('/wp-content/')) stack.add('wordpress');
    if (low.includes('elementor')) stack.add('elementor');
    if (low.includes('/wp-content/themes/astra/')) stack.add('astra');
    if (low.includes('/wp-content/plugins/woocommerce/')) stack.add('woocommerce');
    if (low.includes('cdn.shopify.com')) stack.add('shopify');
    if (low.includes('/_next/static/')) stack.add('nextjs');
    if (low.includes('/assets/index-') && low.endsWith('.js')) stack.add('vite');
  }
  return [...stack];
}

function buildPlatformGuidance(type, detectedStack = [], context = {}) {
  const has = (name) => detectedStack.includes(name);
  const parts = [];
  if (type === 'large_image' || type === 'unoptimized_image_format') {
    if (has('wordpress')) {
      parts.push('WordPress: Use an image optimizer (e.g. ShortPixel, Imagify, or Converter for Media) to generate WebP/AVIF and ensure responsive srcset sizes are enabled.');
    }
    if (has('elementor')) {
      parts.push('Elementor: Set the Image Size control to the actual rendered resolution (e.g. Medium Large or Custom) instead of Full Size.');
    }
    if (has('shopify')) {
      parts.push('Shopify: Use Liquid image_url filters with explicit width parameters; Shopify CDN serves WebP/AVIF automatically when requested cleanly.');
    }
    if (has('nextjs')) {
      parts.push('Next.js: Replace <img> with next/image (<Image width={...} height={...} sizes="..." />) for automatic WebP/AVIF and responsive srcset.');
    }
  } else if (type === 'lcp_image_preload') {
    if (has('wordpress')) {
      parts.push('WordPress / Performance plugin: Enable "Preload LCP Image" or add <link rel="preload" as="image"> + fetchpriority="high" on the hero <img> only.');
    } else if (has('nextjs')) {
      parts.push('Next.js: Add priority (or fetchPriority="high") to the hero <Image /> component.');
    }
  } else if (type === 'lcp_image_lazy_loaded') {
    if (has('wordpress') || has('elementor')) {
      parts.push('WordPress / Elementor: Exclude the above-the-fold hero/LCP image from lazy loading (set loading="eager" and fetchpriority="high").');
    }
  } else if (type === 'below_fold_lazy_load') {
    if (has('wordpress')) {
      parts.push('WordPress: Ensure native loading="lazy" is active for below-the-fold images (WordPress 5.5+ supports this unless overridden by a theme/slider).');
    }
  } else if (type === 'render_blocking_css') {
    if (has('elementor')) {
      parts.push('Elementor: Enable Elementor → Settings → Features → "Improved CSS Loading" and test Critical CSS only after verifying no layout shift (CLS) occurs.');
    }
    if (has('astra')) {
      parts.push('Astra Theme: Keep Astra core layout styles intact; inline only verified above-the-fold header/hero rules.');
    }
    if (has('wordpress') && !has('elementor')) {
      parts.push('WordPress: Verify stylesheet usage in Chrome Coverage before deferring or conditionally dequeuing plugin CSS.');
    }
  } else if (type === 'large_js_bundle' || type === 'excessive_javascript') {
    if (has('wordpress')) {
      parts.push('WordPress: Use defer on non-critical theme/plugin scripts while keeping jQuery/dependent inline scripts safe from execution-order breakage.');
    }
    if (has('react') || has('nextjs') || has('vite')) {
      parts.push('React / Next.js / Vite: Use dynamic import() / React.lazy() for below-the-fold routes and heavy widgets.');
    }
  } else if (type === 'conditional_plugin_script' || type === 'large_third_party_js') {
    if (has('wordpress')) {
      parts.push(`WordPress: Load ${context.label || 'form/reCAPTCHA'} scripts conditionally only on pages that actually contain a form (e.g. Contact/Checkout) via wp_dequeue_script() or Asset CleanUp/Perfmatters after testing.`);
    }
  } else if (type === 'slow_font') {
    if (has('elementor') || has('astra') || has('wordpress')) {
      parts.push('WordPress / Elementor / Astra: Enable "Load Google Fonts Locally" or host WOFF2 subsets locally with font-display: swap.');
    }
  } else if (type === 'slow_server_response') {
    if (has('wordpress')) {
      parts.push('WordPress: Enable full-page caching (e.g. Cloudflare APO, LiteSpeed Cache, or WP Rocket) + PHP OPcache and object caching.');
    }
  }
  return parts.length > 0 ? parts.join(' ') : null;
}

const IMPACT_BY_TYPE = Object.freeze({
  slow_server_response: { domain: 'network_ttfb', metric: 'ttfbMs', minMs: 250, maxMs: 900, riskLevel: 'Medium' },
  render_blocking_css: { domain: 'render_blocking_css', metric: 'fcpMs', minMs: 120, maxMs: 450, riskLevel: 'Medium' },
  large_image: { domain: 'lcp_image', metric: 'lcpMs', minMs: 180, maxMs: 650, riskLevel: 'Low' },
  unoptimized_image_format: { domain: 'lcp_image', metric: 'lcpMs', minMs: 80, maxMs: 250, riskLevel: 'Low' },
  lcp_image_preload: { domain: 'lcp_image', metric: 'lcpMs', minMs: 150, maxMs: 500, riskLevel: 'Low' },
  lcp_image_lazy_loaded: { domain: 'lcp_image', metric: 'lcpMs', minMs: 200, maxMs: 600, riskLevel: 'Low' },
  below_fold_lazy_load: { domain: 'network_payload', metric: 'loadTimeMs', minMs: 100, maxMs: 350, riskLevel: 'Low' },
  large_js_bundle: { domain: 'javascript_main_thread', metric: 'loadTimeMs', minMs: 150, maxMs: 550, riskLevel: 'Medium' },
  large_third_party_js: { domain: 'javascript_main_thread', metric: 'loadTimeMs', minMs: 150, maxMs: 500, riskLevel: 'Medium' },
  conditional_plugin_script: { domain: 'javascript_main_thread', metric: 'loadTimeMs', minMs: 150, maxMs: 450, riskLevel: 'Medium' },
  excessive_javascript: { domain: 'javascript_main_thread', metric: 'loadTimeMs', minMs: 200, maxMs: 700, riskLevel: 'Medium' },
  excessive_requests: { domain: 'network_payload', metric: 'loadTimeMs', minMs: 120, maxMs: 400, riskLevel: 'Medium' },
  third_party_resources: { domain: 'javascript_main_thread', metric: 'loadTimeMs', minMs: 120, maxMs: 450, riskLevel: 'Medium' },
  duplicate_resource: { domain: 'network_payload', metric: 'loadTimeMs', minMs: 50, maxMs: 200, riskLevel: 'Low' },
  slow_font: { domain: 'fonts', metric: 'fcpMs', minMs: 80, maxMs: 300, riskLevel: 'Low' },
  missing_caching: { domain: 'repeat_cache', metric: 'loadTimeMs', minMs: 150, maxMs: 500, riskLevel: 'Low' },
  third_party_caching: { domain: 'repeat_cache', metric: 'loadTimeMs', minMs: 40, maxMs: 150, riskLevel: 'Low' },
  images_missing_dimensions: { domain: 'cls_stability', metric: 'cls', minCls: 0.02, maxCls: 0.15, riskLevel: 'Low' },
});

/**
 * Compute non-overlapping estimated optimization impact for a set of recommendations
 * against current measured metrics. Never sums overlapping gains in the same domain.
 */
export function computeNonOverlappingImpactEstimate(recommendations = [], currentMetrics = {}) {
  const byDomain = new Map();
  for (const rec of recommendations) {
    const meta = IMPACT_BY_TYPE[rec?.category || rec?.type];
    if (!meta || meta.metric === 'cls') continue;
    const prev = byDomain.get(meta.domain) || { minMs: 0, maxMs: 0 };
    byDomain.set(meta.domain, {
      minMs: Math.max(prev.minMs, meta.minMs || 0),
      maxMs: Math.max(prev.maxMs, meta.maxMs || 0),
    });
  }

  let rawMinMs = 0;
  let rawMaxMs = 0;
  for (const v of byDomain.values()) {
    rawMinMs += v.minMs;
    rawMaxMs += v.maxMs;
  }

  const curLoad = typeof currentMetrics?.loadTimeMs === 'number' && currentMetrics.loadTimeMs > 0 ? currentMetrics.loadTimeMs : null;
  const curLcp = typeof currentMetrics?.lcpMs === 'number' && currentMetrics.lcpMs > 0 ? currentMetrics.lcpMs : null;

  // Cap combined non-overlapping savings to realistic ceiling (<= 55% of current metric)
  const capLoadMax = curLoad !== null ? Math.round(curLoad * 0.55) : rawMaxMs;
  const loadMin = Math.min(rawMinMs, capLoadMax);
  const loadMax = Math.min(rawMaxMs, capLoadMax);

  const lcpRawMin = (byDomain.get('lcp_image')?.minMs || 0) + (byDomain.get('render_blocking_css')?.minMs || 0) + (byDomain.get('network_ttfb')?.minMs || 0);
  const lcpRawMax = (byDomain.get('lcp_image')?.maxMs || 0) + (byDomain.get('render_blocking_css')?.maxMs || 0) + (byDomain.get('network_ttfb')?.maxMs || 0);
  const capLcpMax = curLcp !== null ? Math.round(curLcp * 0.55) : lcpRawMax;
  const lcpMin = Math.min(lcpRawMin, capLcpMax);
  const lcpMax = Math.min(lcpRawMax, capLcpMax);

  return {
    isEstimate: true,
    note: 'Estimates only (not guaranteed). Overlapping optimizations within the same critical-path category are deduplicated and capped rather than summed.',
    current: {
      loadTimeMs: curLoad,
      lcpMs: curLcp,
      fcpMs: typeof currentMetrics?.fcpMs === 'number' ? currentMetrics.fcpMs : null,
      ttfbMs: typeof currentMetrics?.ttfbMs === 'number' ? currentMetrics.ttfbMs : null,
      cls: typeof currentMetrics?.cls === 'number' ? currentMetrics.cls : null,
    },
    estimatedSavings: {
      loadTimeRangeMs: [loadMin, Math.max(loadMin, loadMax)],
      lcpRangeMs: [lcpMin, Math.max(lcpMin, lcpMax)],
    },
    expectedOptimizedRange: {
      loadTimeMs: curLoad !== null ? [Math.max(300, curLoad - loadMax), Math.max(300, curLoad - loadMin)] : null,
      lcpMs: curLcp !== null ? [Math.max(300, curLcp - lcpMax), Math.max(300, curLcp - lcpMin)] : null,
    },
  };
}

/**
 * Analyze observed browser resource entries and DOM asset signals for a single page.
 */
export function analyzePageResources(pageUrl, rawPerf = {}, rawHeaders = {}) {
  const resources = Array.isArray(rawPerf?.resources) ? rawPerf.resources : [];
  const domAssets = rawPerf?.domAssets || {};
  const detectedStack = detectPageStack(resources, domAssets?.detectedStack);
  const bottlenecks = [];
  const recommendations = [];
  const seenKeys = new Set();

  const addFinding = ({
    key,
    type,
    priority,
    resourceUrl,
    title,
    measured,
    why,
    recommendation,
    rootCause = null,
    sizeKb = null,
    durationMs = null,
    codeExample = null,
    platformLabel = null,
  }) => {
    const dedup = `${type}::${key || resourceUrl || pageUrl}`;
    if (seenKeys.has(dedup)) return;
    seenKeys.add(dedup);
    const impactMeta = IMPACT_BY_TYPE[type] || { domain: 'general', metric: 'loadTimeMs', minMs: 50, maxMs: 200, riskLevel: 'Low' };
    const impactLabel = impactMeta.metric === 'cls'
      ? `Estimated: ~${impactMeta.minCls}–${impactMeta.maxCls} CLS reduction (estimate)`
      : `Estimated: ~${impactMeta.minMs}–${impactMeta.maxMs} ms ${impactMeta.metric.replace('Ms', '').toUpperCase()} improvement (estimate)`;
    const platformInstructions = buildPlatformGuidance(type, detectedStack, { label: platformLabel });
    const estimatedImpact = { ...impactMeta, label: impactLabel, isEstimate: true };
    bottlenecks.push({
      type,
      priority,
      pageUrl,
      resourceUrl: resourceUrl || pageUrl,
      title,
      measured,
      sizeKb,
      durationMs,
      rootCause: rootCause || title,
      why,
      whyItSlowsPage: why,
      recommendation,
      platformInstructions,
      riskLevel: impactMeta.riskLevel,
      estimatedImpact,
    });
    recommendations.push({
      priority,
      category: type,
      pageUrl,
      resourceUrl: resourceUrl || pageUrl,
      title,
      measured,
      sizeKb,
      durationMs,
      rootCause: rootCause || title,
      whyItSlowsPage: why,
      problem: `${title} (${measured})`,
      solution: recommendation,
      platformInstructions,
      riskLevel: impactMeta.riskLevel,
      estimatedImpact,
      codeExample,
    });
  };

  let pageOrigin = '';
  try {
    pageOrigin = new URL(pageUrl).origin;
  } catch {
    // ignore
  }

  let totalTransferBytes = 0;
  let jsTransferBytes = 0;
  let firstPartyJsBytes = 0;
  let thirdPartyJsBytes = 0;
  let cssTransferBytes = 0;
  let firstPartyCssBytes = 0;
  let thirdPartyCssBytes = 0;
  let imageTransferBytes = 0;
  let thirdPartyTransferBytes = 0;
  let largestJsBytes = 0;
  let largestJsUrl = null;
  let thirdPartyCount = 0;
  const renderBlockingCssList = [];
  let nonBlockingCssCount = 0;
  const imageAssets = [];
  const scriptAssets = [];
  const normalizedUrlCounts = new Map();
  const detectedThemeSlugs = new Set();

  for (const r of resources) {
    const m = String(r?.name || '').match(/\/wp-content\/themes\/([a-z0-9_-]+)\//i);
    if (m?.[1]) detectedThemeSlugs.add(m[1].toLowerCase());
  }
  const activeThemeSlug = detectedThemeSlugs.size === 1 ? [...detectedThemeSlugs][0] : null;
  const activeThemeLabel = activeThemeSlug
    ? `${activeThemeSlug.charAt(0).toUpperCase()}${activeThemeSlug.slice(1)} WordPress theme`
    : 'WordPress theme';

  const classifyCssSource = (cssUrl) => {
    const low = String(cssUrl || '').toLowerCase();
    if (low.includes('elementor')) return 'Elementor Stylesheets';
    if (low.includes('/wp-content/plugins/')) return 'WordPress Plugin Stylesheets';
    if (low.includes('/wp-content/themes/')) return 'WordPress Theme Stylesheets';
    if (pageOrigin && !low.startsWith(pageOrigin.toLowerCase())) return 'Third-Party Stylesheets';
    return 'Application / Site Stylesheets';
  };

  for (const r of resources) {
    const rUrl = String(r?.name || '').trim();
    if (!rUrl) continue;
    const rType = String(r?.initiatorType || '').toLowerCase();
    const bytes = Number(r?.transferSize || r?.encodedBodySize || 0);
    const dur = Number(r?.duration || 0);
    if (bytes > 0) totalTransferBytes += bytes;

    let rOrigin = '';
    try {
      const parsedR = new URL(rUrl);
      rOrigin = parsedR.origin;
      const normKey = `${parsedR.origin}${parsedR.pathname}`;
      if (/\.(js|css|woff2?|png|jpe?g|webp|avif|svg)$/i.test(parsedR.pathname)) {
        const entry = normalizedUrlCounts.get(normKey) || { count: 0, urls: [], bytes: 0 };
        entry.count += 1;
        if (!entry.urls.includes(rUrl)) entry.urls.push(rUrl);
        entry.bytes = Math.max(entry.bytes, bytes);
        normalizedUrlCounts.set(normKey, entry);
      }
    } catch {
      // ignore
    }
    const isThirdPartyRes = Boolean(pageOrigin && rOrigin && rOrigin !== pageOrigin);
    if (isThirdPartyRes) {
      thirdPartyCount += 1;
      if (bytes > 0) thirdPartyTransferBytes += bytes;
    }

    // 1. Large images & unoptimized formats
    if (rType === 'img' || /\.(png|jpe?g|gif|bmp|webp|avif)(\?|$)/i.test(rUrl)) {
      if (bytes > 0) imageTransferBytes += bytes;
      imageAssets.push({
        url: rUrl,
        transferKb: bytes > 0 ? Math.round((bytes / 1024) * 10) / 10 : null,
        durationMs: dur > 0 ? Math.round(dur) : null,
      });
      const kb = Math.round(bytes / 1024);
      if (bytes > 200 * 1024) {
        addFinding({
          key: rUrl,
          type: 'large_image',
          priority: bytes > 500 * 1024 ? 'high' : 'medium',
          resourceUrl: rUrl,
          title: 'Oversized image payload',
          measured: `${kb} KB`,
          sizeKb: kb,
          durationMs: dur > 0 ? Math.round(dur) : null,
          rootCause: `Uncompressed or oversized image (${kb} KB)`,
          why: 'Large image files delay Largest Contentful Paint (LCP) and consume mobile bandwidth.',
          recommendation: 'Compress this image and serve responsive sizes (srcset/sizes) in WebP or AVIF.',
        });
      } else if (bytes > 100 * 1024 && /\.(png|jpe?g)(\?|$)/i.test(rUrl)) {
        addFinding({
          key: `fmt_${rUrl}`,
          type: 'unoptimized_image_format',
          priority: 'low',
          resourceUrl: rUrl,
          title: 'Unoptimized legacy image format (PNG/JPEG)',
          measured: `${kb} KB`,
          sizeKb: kb,
          durationMs: dur > 0 ? Math.round(dur) : null,
          rootCause: 'Legacy PNG/JPEG format instead of WebP/AVIF',
          why: 'Legacy PNG/JPEG images are typically 25–50% larger than WebP or AVIF equivalents.',
          recommendation: 'Convert this image to WebP or AVIF with a <picture> fallback.',
        });
      }
    }

    // 2. Confirmed Render-Blocking CSS (grouped by source; distinct from non-blocking stylesheet requests)
    if (rType === 'link' || /\.css(\?|$)/i.test(rUrl)) {
      if (bytes > 0) {
        cssTransferBytes += bytes;
        if (isThirdPartyRes) thirdPartyCssBytes += bytes;
        else firstPartyCssBytes += bytes;
      }
      if (r?.renderBlockingStatus === 'blocking') {
        renderBlockingCssList.push({
          url: rUrl,
          transferKb: bytes > 0 ? Math.round((bytes / 1024) * 10) / 10 : null,
          durationMs: dur > 0 ? Math.round(dur) : null,
          source: classifyCssSource(rUrl),
        });
      } else if (r?.renderBlockingStatus === 'non-blocking') {
        nonBlockingCssCount += 1;
      }
    }

    // 3. Large JavaScript bundles (distinguish first-party app bundles vs third-party scripts)
    if (rType === 'script' || /\.m?js(\?|$)/i.test(rUrl)) {
      const isThirdPartyScript = Boolean(pageOrigin && rOrigin && rOrigin !== pageOrigin);
      scriptAssets.push({
        url: rUrl,
        transferKb: bytes > 0 ? Math.round((bytes / 1024) * 10) / 10 : null,
        durationMs: dur > 0 ? Math.round(dur) : null,
        isThirdParty: isThirdPartyScript,
      });
      if (bytes > 0) {
        jsTransferBytes += bytes;
        if (isThirdPartyScript) thirdPartyJsBytes += bytes;
        else firstPartyJsBytes += bytes;
        if (bytes > largestJsBytes) {
          largestJsBytes = bytes;
          largestJsUrl = rUrl;
        }
      }
      if (domAssets?.hasForm === false && /recaptcha|contact-form-7|wpforms|gravityforms|ninja-forms/i.test(rUrl)) {
        const kb = Math.round(bytes / 1024);
        addFinding({
          key: `cond_form_${rUrl}`,
          type: 'conditional_plugin_script',
          priority: 'medium',
          resourceUrl: rUrl,
          title: 'Form/reCAPTCHA script loaded on a page without a detected form',
          measured: `${kb > 0 ? `${kb} KB` : 'Loaded'}${dur > 0 ? `, ${Math.round(dur)} ms` : ''}`,
          sizeKb: kb > 0 ? kb : null,
          durationMs: dur > 0 ? Math.round(dur) : null,
          rootCause: 'Global form/captcha script enqueue on non-form page',
          platformLabel: 'form/reCAPTCHA',
          why: 'Loading form or captcha scripts on pages without forms adds unnecessary network requests and main-thread JavaScript parsing.',
          recommendation: 'Load this script conditionally only on pages that actually render a form (such as Contact or Checkout pages).',
        });
      }
      if (bytes > 150 * 1024) {
        const kb = Math.round(bytes / 1024);
        if (isThirdPartyScript) {
          addFinding({
            key: `js_3p_${rUrl}`,
            type: 'large_third_party_js',
            priority: bytes > 350 * 1024 ? 'high' : 'medium',
            resourceUrl: rUrl,
            title: 'Large third-party JavaScript resource',
            measured: `${kb} KB${dur > 0 ? `, ${Math.round(dur)} ms` : ''}`,
            sizeKb: kb,
            durationMs: dur > 0 ? Math.round(dur) : null,
            rootCause: `Large external third-party script (${kb} KB)`,
            why: 'Large external third-party scripts add download, parse, and main-thread execution time outside your application bundle.',
            recommendation:
              'This is an external third-party script outside your application bundle. Review whether it is needed on every page, load it conditionally (e.g. only on pages with forms), or use provider-supported async/defer loading.',
          });
        } else {
          addFinding({
            key: `js_${rUrl}`,
            type: 'large_js_bundle',
            priority: bytes > 350 * 1024 ? 'high' : 'medium',
            resourceUrl: rUrl,
            title: 'Large first-party JavaScript bundle',
            measured: `${kb} KB${dur > 0 ? `, ${Math.round(dur)} ms` : ''}`,
            sizeKb: kb,
            durationMs: dur > 0 ? Math.round(dur) : null,
            rootCause: `Large first-party JS bundle (${kb} KB)`,
            why: 'Large first-party JS bundles increase download, parse, and main-thread execution time, hurting FCP, LCP, and INP.',
            recommendation: 'Split this application bundle into route/feature chunks, tree-shake unused exports, and defer non-critical scripts.',
          });
        }
      }
    }

    // 4. Slow font loading
    if ((rType === 'css' || rType === 'font' || /\.(woff2?|ttf|otf|eot)(\?|$)/i.test(rUrl)) && (dur > 500 || bytes > 150 * 1024)) {
      if (/\.(woff2?|ttf|otf|eot)(\?|$)/i.test(rUrl) || rType === 'font') {
        addFinding({
          key: `font_${rUrl}`,
          type: 'slow_font',
          priority: 'medium',
          resourceUrl: rUrl,
          title: 'Slow or heavy web font',
          measured: `${Math.round(dur)} ms${bytes > 0 ? `, ${Math.round(bytes / 1024)} KB` : ''}`,
          why: 'Large or unpreloaded fonts delay text rendering (FOIT/FOUT) and can trigger layout shifts.',
          recommendation: 'Use WOFF2 format, subset unused glyphs, set font-display: swap, and preload critical fonts.',
          codeExample: `@font-face {\n  font-display: swap;\n}`,
        });
      }
    }

    // 5. Caching headers on static assets:
    // Only recommend Cache-Control: immutable for first-party static assets.
    // Never recommend changing server Cache-Control headers on external third-party domains.
    if (r?.cacheControlObserved === true && !r?.hasLongCache && /\.(js|css|woff2?|png|jpe?g|webp|avif|svg)(\?|$)/i.test(rUrl)) {
      const isThirdPartyAsset = Boolean(pageOrigin && rOrigin && rOrigin !== pageOrigin);
      if (isThirdPartyAsset) {
        addFinding({
          key: `cache_3p_${rUrl}`,
          type: 'third_party_caching',
          priority: 'low',
          resourceUrl: rUrl,
          title: 'Third-party asset with short or no browser cache',
          measured: r?.cacheControl ? `Cache-Control: ${r.cacheControl}` : 'No Cache-Control header (external provider)',
          why: 'Caching for external third-party URLs is controlled by the provider, not your origin server.',
          recommendation:
            'You cannot change Cache-Control headers on external third-party domains. Review whether this external script is necessary on every page, or delay non-critical loading where supported by the provider.',
        });
      } else {
        addFinding({
          key: `cache_${rUrl}`,
          type: 'missing_caching',
          priority: 'low',
          resourceUrl: rUrl,
          title: 'First-party static asset missing long-lived browser cache header',
          measured: r?.cacheControl ? `Cache-Control: ${r.cacheControl}` : 'No Cache-Control header',
          why: 'Without browser caching, repeat visitors must re-download unchanged first-party assets on every page view.',
          recommendation:
            'Configure Cache-Control: public, max-age=31536000, immutable for fingerprinted first-party static assets via your hosting provider, web server, or CDN.',
        });
      }
    }
  }

  // 6. Excessive total HTTP requests
  if (resources.length > 75) {
    addFinding({
      key: 'too_many_requests',
      type: 'excessive_requests',
      priority: resources.length > 120 ? 'high' : 'medium',
      resourceUrl: pageUrl,
      title: 'High number of HTTP requests',
      measured: `${resources.length} requests (${Math.round(totalTransferBytes / 1024)} KB total)`,
      why: 'Many concurrent network requests create queueing overhead and slow page load on mobile connections.',
      recommendation: 'Combine or remove unnecessary assets, lazy-load below-the-fold media, and defer third-party embeds.',
    });
  }

  // 7. Excessive total JavaScript (reconciled with first-party, third-party & largest individual script)
  if (jsTransferBytes > 450 * 1024) {
    const totalJsKb = Math.round(jsTransferBytes / 1024);
    const fpJsKb = Math.round(firstPartyJsBytes / 1024);
    const tpJsKb = Math.round(thirdPartyJsBytes / 1024);
    const largestKb = Math.round(largestJsBytes / 1024);
    addFinding({
      key: 'excessive_js',
      type: 'excessive_javascript',
      priority: jsTransferBytes > 900 * 1024 ? 'high' : 'medium',
      resourceUrl: pageUrl,
      title: 'Excessive total JavaScript payload (all scripts combined)',
      measured: `${totalJsKb} KB total JS (${fpJsKb} KB first-party + ${tpJsKb} KB third-party; largest single script: ${largestKb} KB)`,
      why: `All page scripts combined total ${totalJsKb} KB (vs ${largestKb} KB for the largest single script${largestJsUrl ? `: ${largestJsUrl}` : ''}), which blocks the main thread and degrades INP and LCP.`,
      recommendation:
        'Audit third-party scripts and load them conditionally, defer non-critical first-party scripts with defer/async, and remove unused plugin/library JS.',
    });
  }

  // 8. Unnecessary third-party resources
  if (thirdPartyCount > 15) {
    addFinding({
      key: 'third_party',
      type: 'third_party_resources',
      priority: thirdPartyCount > 30 ? 'high' : 'medium',
      resourceUrl: pageUrl,
      title: 'Many third-party network requests',
      measured: `${thirdPartyCount} third-party requests`,
      why: 'Third-party scripts add DNS/TLS overhead and can block rendering or main-thread responsiveness.',
      recommendation: 'Remove unused analytics/widgets and load remaining third-party scripts asynchronously after initial paint.',
    });
  }

  // Emit grouped Render-Blocking CSS findings by source (preserving all individual URLs, sizes & timings)
  if (renderBlockingCssList.length > 0) {
    const cssGuidanceBySource = {
      'Elementor Stylesheets':
        'Keep critical Elementor layout CSS early to prevent CLS or broken widget layouts. Test delaying non-critical widget CSS only after verifying above-the-fold rendering.',
      'WordPress Plugin Stylesheets':
        'Audit each plugin stylesheet with Chrome Coverage to confirm whether it is used on this page before unloading it. Never disable plugin CSS blindly, as doing so can break components or cause layout shifts.',
      'WordPress Theme Stylesheets':
        `Inline critical above-the-fold ${activeThemeLabel} CSS (header & hero rules) and defer only verified non-critical below-the-fold rules while checking for FOUC or layout shifts (CLS).`,
      'Third-Party Stylesheets':
        'Verify whether external stylesheets are required above the fold; self-host critical icon/font CSS or move non-critical third-party styles below the fold.',
      'Application / Site Stylesheets':
        'Separate critical above-the-fold CSS from non-critical bundles and verify no layout shift (CLS) occurs when delaying secondary stylesheets.',
    };

    const bySource = new Map();
    for (const item of renderBlockingCssList) {
      if (!bySource.has(item.source)) bySource.set(item.source, []);
      bySource.get(item.source).push(item);
    }
    for (const [sourceGroup, items] of bySource.entries()) {
      const knownSizes = items.filter((it) => typeof it.transferKb === 'number');
      const totalCssKb = Math.round(knownSizes.reduce((acc, it) => acc + it.transferKb, 0) * 10) / 10;
      const knownDurs = items.map((it) => it.durationMs).filter((d) => typeof d === 'number');
      const maxDur = knownDurs.length > 0 ? Math.max(...knownDurs) : 0;
      const priority = maxDur > 600 || items.length >= 6 ? 'high' : 'medium';
      const dedup = `render_blocking_css::${sourceGroup}`;
      if (!seenKeys.has(dedup)) {
        seenKeys.add(dedup);
        const recText = cssGuidanceBySource[sourceGroup] || cssGuidanceBySource['Application / Site Stylesheets'];
        const sizeLabel = knownSizes.length > 0 ? `${totalCssKb} KB known` : 'size unavailable (cross-origin/cached)';
        const durLabel = maxDur > 0 ? `, max ${maxDur} ms` : '';
        const measuredText = `${items.length} confirmed blocking file(s), ${sizeLabel}${durLabel}`;
        const impactMeta = IMPACT_BY_TYPE.render_blocking_css;
        const platformInstructions = buildPlatformGuidance('render_blocking_css', detectedStack);
        const estimatedImpact = {
          ...impactMeta,
          label: `Estimated: ~${impactMeta.minMs}–${impactMeta.maxMs} ms FCP improvement (estimate)`,
          isEstimate: true,
        };
        bottlenecks.push({
          type: 'render_blocking_css',
          priority,
          pageUrl,
          resourceUrl: items[0].url,
          title: `Render-blocking CSS: ${sourceGroup}`,
          measured: measuredText,
          sizeKb: knownSizes.length > 0 ? totalCssKb : null,
          durationMs: maxDur > 0 ? maxDur : null,
          resourceCount: items.length,
          totalTransferKb: knownSizes.length > 0 ? totalCssKb : null,
          nonBlockingCssCount,
          affectedResources: items,
          rootCause: `${items.length} render-blocking stylesheet(s) in ${sourceGroup}`,
          why: 'Confirmed render-blocking stylesheets delay First Contentful Paint (FCP) and Largest Contentful Paint (LCP) until downloaded and parsed.',
          whyItSlowsPage: 'Confirmed render-blocking stylesheets delay First Contentful Paint (FCP) and Largest Contentful Paint (LCP) until downloaded and parsed.',
          recommendation: recText,
          platformInstructions,
          riskLevel: impactMeta.riskLevel,
          estimatedImpact,
          verificationType: 'automated_lab',
        });
        recommendations.push({
          priority,
          category: 'render_blocking_css',
          rootCauseKey: sourceGroup,
          pageUrl,
          resourceUrl: items[0].url,
          title: `Render-blocking CSS: ${sourceGroup}`,
          measured: measuredText,
          sizeKb: knownSizes.length > 0 ? totalCssKb : null,
          durationMs: maxDur > 0 ? maxDur : null,
          affectedResources: items,
          rootCause: `${items.length} render-blocking stylesheet(s) in ${sourceGroup}`,
          whyItSlowsPage: 'Confirmed render-blocking stylesheets delay First Contentful Paint (FCP) and Largest Contentful Paint (LCP) until downloaded and parsed.',
          problem: `Render-blocking CSS: ${sourceGroup} (${measuredText})`,
          solution: recText,
          platformInstructions,
          riskLevel: impactMeta.riskLevel,
          estimatedImpact,
          verificationType: 'automated_lab',
          codeExample: null,
        });
      }
    }
  }

  // 9. Images missing explicit dimensions (DOM check with exact image URLs & dimensions)
  const missingList = Array.isArray(domAssets?.missingDimensionImages) ? domAssets.missingDimensionImages : [];
  const missingCount = Math.max(Number(domAssets?.imagesMissingDimensions || 0), missingList.length);
  if (missingCount > 0) {
    const firstImg = missingList[0] || null;
    const sampleW = firstImg?.naturalWidth || firstImg?.renderedWidth || null;
    const sampleH = firstImg?.naturalHeight || firstImg?.renderedHeight || null;
    const sampleSrc = firstImg?.src || pageUrl;
    const codeSnippet =
      firstImg && sampleW && sampleH
        ? `<img src="${firstImg.src}" width="${sampleW}" height="${sampleH}" style="max-width: 100%; height: auto;" alt="..." />`
        : null;
    addFinding({
      key: 'img_dims',
      type: 'images_missing_dimensions',
      priority: missingCount >= 5 ? 'medium' : 'low',
      resourceUrl: sampleSrc,
      title: 'Images missing explicit width and height attributes',
      measured: `${missingCount} image(s)${sampleW && sampleH ? ` (e.g. ${sampleW}×${sampleH})` : ''}`,
      why: 'Images without width/height attributes cause layout jumps while loading, increasing Cumulative Layout Shift (CLS).',
      recommendation: firstImg
        ? `Add explicit width and height attributes (or CSS aspect-ratio) to ${missingCount} image(s), starting with ${sampleSrc}${sampleW && sampleH ? ` (${sampleW}×${sampleH})` : ''}.`
        : 'Add explicit width and height attributes (or CSS aspect-ratio) to <img> elements.',
      codeExample: codeSnippet,
    });
    if (missingList.length > 0 && bottlenecks.length > 0) {
      const lastB = bottlenecks[bottlenecks.length - 1];
      if (lastB.type === 'images_missing_dimensions') {
        lastB.affectedResources = missingList.map((im) => ({
          url: im.src,
          dimensions: im.naturalWidth && im.naturalHeight
            ? `${im.naturalWidth}×${im.naturalHeight} natural`
            : (im.renderedWidth && im.renderedHeight ? `${im.renderedWidth}×${im.renderedHeight} rendered` : 'unknown'),
        }));
      }
    }
  }

  // 10. Slow server response (TTFB)
  const ttfb = Number(rawPerf?.ttfbMs);
  if (Number.isFinite(ttfb) && ttfb > CWV_THRESHOLDS.ttfbMs.good) {
    addFinding({
      key: 'slow_ttfb',
      type: 'slow_server_response',
      priority: ttfb > CWV_THRESHOLDS.ttfbMs.poor ? 'critical' : 'high',
      resourceUrl: pageUrl,
      title: 'Slow server response time (TTFB)',
      measured: `${Math.round(ttfb)} ms`,
      durationMs: Math.round(ttfb),
      rootCause: `Server TTFB of ${Math.round(ttfb)} ms exceeds 800 ms threshold`,
      why: 'High Time to First Byte delays every downstream resource and directly increases FCP and LCP.',
      recommendation: 'Enable full-page/edge caching (CDN), optimize database queries, and enable HTTP/2 or HTTP/3.',
    });
  }

  // 11. LCP image preload & lazy-loading check (when LCP image is observed in DOM)
  const lcpImg = domAssets?.lcpImage || null;
  if (lcpImg?.url) {
    if (lcpImg.loading === 'lazy') {
      addFinding({
        key: `lcp_lazy_${lcpImg.url}`,
        type: 'lcp_image_lazy_loaded',
        priority: 'high',
        resourceUrl: lcpImg.url,
        title: 'LCP hero image is lazy-loaded (loading="lazy")',
        measured: `LCP element <${lcpImg.tag || 'img'}> has loading="lazy"`,
        rootCause: 'Above-the-fold LCP image deferred with loading="lazy"',
        why: 'Lazy-loading the LCP image prevents the browser from fetching it immediately during HTML parsing, directly delaying LCP.',
        recommendation: 'Remove loading="lazy" from the above-the-fold LCP image and set fetchpriority="high".',
        codeExample: `<img src="${lcpImg.url}" fetchpriority="high" decoding="async" ... />`,
      });
    } else if (!lcpImg.isPreloaded && lcpImg.fetchPriority !== 'high' && (Number(rawPerf?.lcpMs) > 2500 || !rawPerf?.lcpMs)) {
      addFinding({
        key: `lcp_preload_${lcpImg.url}`,
        type: 'lcp_image_preload',
        priority: Number(rawPerf?.lcpMs) > 4000 ? 'high' : 'medium',
        resourceUrl: lcpImg.url,
        title: 'LCP image is not preloaded or prioritized',
        measured: Number(rawPerf?.lcpMs) > 0 ? `LCP ${Math.round(rawPerf.lcpMs)} ms without preload` : 'No <link rel="preload" as="image"> or fetchpriority="high"',
        rootCause: 'LCP image discovered late without preload/fetchpriority',
        why: 'Preloading or adding fetchpriority="high" to the verified LCP image helps the browser start downloading it earlier.',
        recommendation: 'Add <link rel="preload" as="image" href="..."> in <head> or fetchpriority="high" on the LCP <img> element.',
        codeExample: `<link rel="preload" as="image" href="${lcpImg.url}" fetchpriority="high" />`,
      });
    }
  }

  // 12. Below-the-fold images missing lazy loading (never recommend lazy loading the LCP image)
  const belowFoldUnlazy = Array.isArray(domAssets?.belowFoldUnlazyImages) ? domAssets.belowFoldUnlazyImages : [];
  if (belowFoldUnlazy.length >= 3) {
    addFinding({
      key: 'below_fold_lazy',
      type: 'below_fold_lazy_load',
      priority: belowFoldUnlazy.length >= 8 ? 'medium' : 'low',
      resourceUrl: belowFoldUnlazy[0].src || pageUrl,
      title: 'Below-the-fold images loaded eagerly without loading="lazy"',
      measured: `${belowFoldUnlazy.length} below-the-fold image(s)`,
      rootCause: `${belowFoldUnlazy.length} offscreen images missing loading="lazy"`,
      why: 'Eagerly loading offscreen images competes with above-the-fold CSS, scripts, and the LCP image for initial bandwidth.',
      recommendation: 'Add loading="lazy" to below-the-fold <img> elements only (keep the above-the-fold hero/LCP image eager).',
      codeExample: '<img src="..." loading="lazy" decoding="async" width="..." height="..." alt="..." />',
    });
  }

  // 13. Reliably detected duplicate static resources on the same page
  const duplicateResources = [];
  for (const [normPath, info] of normalizedUrlCounts.entries()) {
    if (info.count >= 2) {
      duplicateResources.push({
        normalizedPath: normPath,
        count: info.count,
        urls: info.urls.slice(0, 5),
        sizeKb: info.bytes > 0 ? Math.round((info.bytes / 1024) * 10) / 10 : null,
      });
      addFinding({
        key: `dup_${normPath}`,
        type: 'duplicate_resource',
        priority: 'medium',
        resourceUrl: info.urls[0] || normPath,
        title: 'Duplicate static resource loaded multiple times on this page',
        measured: `Loaded ${info.count}× on the same page`,
        sizeKb: info.bytes > 0 ? Math.round((info.bytes / 1024) * 10) / 10 : null,
        rootCause: `Same asset path requested ${info.count} times (${normPath})`,
        why: 'Requesting the same asset multiple times (e.g. via different query strings or duplicate plugin enqueues) wastes network round-trips and parse time.',
        recommendation: 'Deduplicate the script/stylesheet enqueue or align query-string versions so the browser fetches and parses it once.',
      });
    }
  }

  const largestImages = [...imageAssets]
    .sort((a, b) => (b.transferKb ?? -1) - (a.transferKb ?? -1) || (b.durationMs ?? -1) - (a.durationMs ?? -1))
    .slice(0, 5);
  const largestScripts = [...scriptAssets]
    .sort((a, b) => (b.transferKb ?? -1) - (a.transferKb ?? -1) || (b.durationMs ?? -1) - (a.durationMs ?? -1))
    .slice(0, 5);

  const cdnHeaders = String(rawHeaders?.['cache-control'] || '').trim();
  return {
    resourceCount: resources.length,
    totalTransferKb: Math.round(totalTransferBytes / 1024),
    jsTransferKb: Math.round(jsTransferBytes / 1024),
    firstPartyJsKb: Math.round(firstPartyJsBytes / 1024),
    thirdPartyJsKb: Math.round(thirdPartyJsBytes / 1024),
    cssTransferKb: Math.round(cssTransferBytes / 1024),
    firstPartyCssKb: Math.round(firstPartyCssBytes / 1024),
    thirdPartyCssKb: Math.round(thirdPartyCssBytes / 1024),
    imageTransferKb: Math.round(imageTransferBytes / 1024),
    thirdPartyCount,
    thirdPartyTransferKb: Math.round(thirdPartyTransferBytes / 1024),
    renderBlockingCssCount: renderBlockingCssList.length,
    largestImages,
    largestScripts,
    duplicateResources,
    detectedStack,
    lcpImage: lcpImg,
    imagesMissingDimensions: Number(domAssets?.imagesMissingDimensions || 0),
    pageCacheControl: cdnHeaders || null,
    bottlenecks,
    recommendations,
  };
}

/**
 * Aggregate per-page performance measurements into a complete Performance & Speed report.
 * Never fabricates missing metrics; distinguishes measured vs not_measured vs failed.
 */
export function buildWebsitePerformanceReport(pageRecords = [], settings = DEFAULT_PERFORMANCE_SETTINGS) {
  const normalizedSettings = normalizePerformanceSettings(settings);
  const annotatedPages = pageRecords.map((p) => {
    if (p.failed) return { ...p, measurementStatus: 'failed' };
    const primary = p.desktop || p.mobile || null;
    if (!p.measured || !primary) return { ...p, measurementStatus: 'not_measured' };
    const hasLoadTime = typeof primary.loadTimeMs === 'number' && Number.isFinite(primary.loadTimeMs);
    return {
      ...p,
      measurementStatus: hasLoadTime ? 'measured' : 'partial',
    };
  });
  const measuredPages = annotatedPages.filter((p) => p.measurementStatus === 'measured' || p.measurementStatus === 'partial');
  const fullMeasuredPages = annotatedPages.filter((p) => p.measurementStatus === 'measured');
  const partialMeasuredPages = annotatedPages.filter((p) => p.measurementStatus === 'partial');
  const failedPages = annotatedPages.filter((p) => p.measurementStatus === 'failed');
  const notMeasuredPages = annotatedPages.filter((p) => p.measurementStatus === 'not_measured');

  const pickMetrics = (side) => {
    const entries = measuredPages.map((p) => p[side]).filter(Boolean);
    if (entries.length === 0) return null;
    const loadTimeMs = roundMetric(avgOf(entries.map((e) => e.loadTimeMs)), 0);
    const lcpMs = roundMetric(avgOf(entries.map((e) => e.lcpMs)), 0);
    const fcpMs = roundMetric(avgOf(entries.map((e) => e.fcpMs)), 0);
    const ttfbMs = roundMetric(avgOf(entries.map((e) => e.ttfbMs)), 0);
    const domContentLoadedMs = roundMetric(avgOf(entries.map((e) => e.domContentLoadedMs)), 0);
    const cls = roundMetric(avgOf(entries.map((e) => e.cls)), 3);
    const inpMs = roundMetric(avgOf(entries.map((e) => e.inpMs)), 0);
    const cacheStates = [...new Set(entries.map((e) => e.measurementMeta?.cacheState).filter(Boolean))];
    const networkProfiles = [...new Set(entries.map((e) => e.measurementMeta?.networkProfile).filter(Boolean))];
    const loadSources = [...new Set(entries.map((e) => e.loadTimeMetricSource).filter(Boolean))];
    return {
      pagesMeasured: entries.length,
      loadTimeMs,
      lcpMs,
      fcpMs,
      ttfbMs,
      domContentLoadedMs,
      cls,
      inpMs,
      cacheState: cacheStates.length === 1 ? cacheStates[0] : (cacheStates[0] || (normalizedSettings.loadType === 'repeat' ? 'repeat_cached' : 'cold_uncached')),
      networkProfile: networkProfiles.length === 1 ? networkProfiles[0] : (networkProfiles[0] || normalizedSettings.networkProfile),
      loadTimeMetricSource: loadSources[0] || 'window_load_event',
      statuses: {
        loadTime: evaluateMetricStatus('loadTimeMs', loadTimeMs),
        lcp: evaluateMetricStatus('lcpMs', lcpMs),
        fcp: evaluateMetricStatus('fcpMs', fcpMs),
        ttfb: evaluateMetricStatus('ttfbMs', ttfbMs),
        cls: evaluateMetricStatus('cls', cls),
        inp: evaluateMetricStatus('inpMs', inpMs),
      },
    };
  };

  const desktopSummary = pickMetrics('desktop');
  const mobileSummary = pickMetrics('mobile');
  const repeatSummary = pickMetrics('repeatLoad');

  const computeMetricSummary = (metricKey, decimals = 0) => {
    const vals = [];
    const sources = new Set();
    for (const p of measuredPages) {
      if (p.desktop && typeof p.desktop[metricKey] === 'number' && Number.isFinite(p.desktop[metricKey]) && p.desktop[metricKey] >= 0) {
        vals.push(p.desktop[metricKey]);
        sources.add('Desktop');
      }
      if (p.mobile && typeof p.mobile[metricKey] === 'number' && Number.isFinite(p.mobile[metricKey]) && p.mobile[metricKey] >= 0) {
        vals.push(p.mobile[metricKey]);
        sources.add('Mobile');
      }
    }
    return {
      value: roundMetric(avgOf(vals), decimals),
      sampleCount: vals.length,
      sources: [...sources],
    };
  };

  const loadAgg = computeMetricSummary('loadTimeMs', 0);
  const lcpAgg = computeMetricSummary('lcpMs', 0);
  const fcpAgg = computeMetricSummary('fcpMs', 0);
  const ttfbAgg = computeMetricSummary('ttfbMs', 0);
  const dclAgg = computeMetricSummary('domContentLoadedMs', 0);
  const clsAgg = computeMetricSummary('cls', 3);
  const inpAgg = computeMetricSummary('inpMs', 0);

  const avgLoadTimeMs = loadAgg.value;
  const avgLcpMs = lcpAgg.value;
  const avgFcpMs = fcpAgg.value;
  const avgTtfbMs = ttfbAgg.value;
  const avgDomContentLoadedMs = dclAgg.value;
  const avgCls = clsAgg.value;
  const avgInpMs = inpAgg.value;
  const primaryEntries = measuredPages.map((p) => p.desktop || p.mobile).filter(Boolean);

  const desktopVsMobile =
    desktopSummary && mobileSummary
      ? (() => {
          const sameCache = !desktopSummary.cacheState || !mobileSummary.cacheState || desktopSummary.cacheState === mobileSummary.cacheState;
          const sameNet = !desktopSummary.networkProfile || !mobileSummary.networkProfile || desktopSummary.networkProfile === mobileSummary.networkProfile;
          const comparable = sameCache && sameNet;
          return {
            comparable,
            comparabilityNote: comparable
              ? `Comparable simulated viewport lab runs (${desktopSummary.cacheState}, ${desktopSummary.networkProfile} network). Note: reusing a single browser session can warm TLS/HTTP2 connections for the subsequent mobile reload.`
              : `Not directly comparable — Desktop (${desktopSummary.cacheState}, ${desktopSummary.networkProfile}) and Mobile (${mobileSummary.cacheState}, ${mobileSummary.networkProfile}) used different cache or network conditions.`,
            loadTimeDiffMs:
              comparable && typeof mobileSummary.loadTimeMs === 'number' && typeof desktopSummary.loadTimeMs === 'number'
                ? mobileSummary.loadTimeMs - desktopSummary.loadTimeMs
                : null,
            lcpDiffMs:
              comparable && typeof mobileSummary.lcpMs === 'number' && typeof desktopSummary.lcpMs === 'number'
                ? mobileSummary.lcpMs - desktopSummary.lcpMs
                : null,
            fcpDiffMs:
              comparable && typeof mobileSummary.fcpMs === 'number' && typeof desktopSummary.fcpMs === 'number'
                ? mobileSummary.fcpMs - desktopSummary.fcpMs
                : null,
            clsDiff:
              comparable && typeof mobileSummary.cls === 'number' && typeof desktopSummary.cls === 'number'
                ? Math.round((mobileSummary.cls - desktopSummary.cls) * 1000) / 1000
                : null,
          };
        })()
      : null;

  const slowestPages = [...annotatedPages]
    .sort((a, b) => {
      const aLoad = a.desktop?.loadTimeMs ?? a.mobile?.loadTimeMs ?? -1;
      const bLoad = b.desktop?.loadTimeMs ?? b.mobile?.loadTimeMs ?? -1;
      return bLoad - aLoad;
    });

  const allBottlenecks = [];
  const recMap = new Map();
  for (const p of annotatedPages) {
    for (const b of p.resourceAnalysis?.bottlenecks || []) {
      if (allBottlenecks.length < 150) allBottlenecks.push(b);
    }
    for (const r of p.resourceAnalysis?.recommendations || []) {
      const k = `${r.category}::${r.rootCauseKey || r.resourceUrl}`;
      if (!recMap.has(k)) {
        recMap.set(k, {
          ...r,
          affectedPages: r.pageUrl ? [r.pageUrl] : [],
          affectedResources: Array.isArray(r.affectedResources) ? [...r.affectedResources] : (r.resourceUrl ? [{ url: r.resourceUrl }] : []),
        });
      } else {
        const existing = recMap.get(k);
        if (r.pageUrl && !existing.affectedPages.includes(r.pageUrl)) {
          existing.affectedPages.push(r.pageUrl);
        }
        for (const ar of (Array.isArray(r.affectedResources) ? r.affectedResources : [])) {
          if (!existing.affectedResources.some((x) => x.url === ar.url)) {
            existing.affectedResources.push(ar);
          }
        }
      }
    }
  }
  const allRecommendations = Array.from(recMap.values()).slice(0, 80);

  const priorityRank = { critical: 0, high: 1, medium: 2, low: 3 };
  allBottlenecks.sort((a, b) => (priorityRank[a.priority] ?? 9) - (priorityRank[b.priority] ?? 9));
  allRecommendations.sort((a, b) => (priorityRank[a.priority] ?? 9) - (priorityRank[b.priority] ?? 9));

  const groupByPriority = (items = []) => ({
    critical: items.filter((r) => r.priority === 'critical'),
    high: items.filter((r) => r.priority === 'high'),
    medium: items.filter((r) => r.priority === 'medium'),
    low: items.filter((r) => r.priority === 'low'),
  });

  const pagesWithActionPlans = slowestPages.map((p) => {
    const primary = p.desktop || p.mobile || null;
    const ra = p.resourceAnalysis || {};
    const pageRecs = [...(ra.recommendations || [])].sort(
      (a, b) => (priorityRank[a.priority] ?? 9) - (priorityRank[b.priority] ?? 9)
    );
    const prioritized = groupByPriority(pageRecs);
    const impactEstimate = computeNonOverlappingImpactEstimate(pageRecs, primary || {});
    return {
      ...p,
      actionPlan: {
        pageUrl: p.url,
        pageName: p.pageName || p.url,
        detectedStack: ra.detectedStack || [],
        payload: {
          resourceCount: ra.resourceCount ?? 0,
          totalTransferKb: ra.totalTransferKb ?? 0,
          jsTransferKb: ra.jsTransferKb ?? 0,
          cssTransferKb: ra.cssTransferKb ?? 0,
          imageTransferKb: ra.imageTransferKb ?? 0,
          thirdPartyCount: ra.thirdPartyCount ?? 0,
          thirdPartyTransferKb: ra.thirdPartyTransferKb ?? 0,
          renderBlockingCssCount: ra.renderBlockingCssCount ?? 0,
          largestImages: ra.largestImages || [],
          largestScripts: ra.largestScripts || [],
          duplicateResources: ra.duplicateResources || [],
        },
        totalActions: pageRecs.length,
        countsByPriority: {
          critical: prioritized.critical.length,
          high: prioritized.high.length,
          medium: prioritized.medium.length,
          low: prioritized.low.length,
        },
        prioritized,
        impactEstimate,
      },
    };
  });

  const websiteStack = [...new Set(pagesWithActionPlans.flatMap((p) => p.actionPlan?.detectedStack || []))];
  const websitePrioritized = groupByPriority(allRecommendations);
  const websiteImpactEstimate = computeNonOverlappingImpactEstimate(allRecommendations, {
    loadTimeMs: avgLoadTimeMs,
    lcpMs: avgLcpMs,
    fcpMs: avgFcpMs,
    ttfbMs: avgTtfbMs,
    cls: avgCls,
  });

  return {
    available: measuredPages.length > 0,
    measurementType: 'lab_simulated',
    simulatedNote:
      'Lab measurements collected using simulated headless Chrome viewport/network conditions. Field (CrUX) real-user data is not collected; INP shows Not Measured unless real interaction events occur.',
    settings: normalizedSettings,
    summary: {
      pagesMeasured: fullMeasuredPages.length,
      pagesPartial: partialMeasuredPages.length,
      pagesNotMeasured: notMeasuredPages.length,
      pagesFailed: failedPages.length,
      avgLoadTimeMs,
      avgLcpMs,
      avgFcpMs,
      avgTtfbMs,
      avgDomContentLoadedMs,
      avgCls,
      avgInpMs,
      sampleCounts: {
        loadTimeMs: { count: loadAgg.sampleCount, sources: loadAgg.sources },
        lcpMs: { count: lcpAgg.sampleCount, sources: lcpAgg.sources },
        fcpMs: { count: fcpAgg.sampleCount, sources: fcpAgg.sources },
        ttfbMs: { count: ttfbAgg.sampleCount, sources: ttfbAgg.sources },
        domContentLoadedMs: { count: dclAgg.sampleCount, sources: dclAgg.sources },
        cls: { count: clsAgg.sampleCount, sources: clsAgg.sources },
        inpMs: { count: inpAgg.sampleCount, sources: inpAgg.sources },
      },
      loadTimeMetricSource: primaryEntries.find((e) => e.loadTimeMetricSource && e.loadTimeMetricSource !== 'not_measured')?.loadTimeMetricSource || primaryEntries[0]?.loadTimeMetricSource || 'window_load_event',
      statuses: {
        loadTime: evaluateMetricStatus('loadTimeMs', avgLoadTimeMs),
        lcp: evaluateMetricStatus('lcpMs', avgLcpMs),
        fcp: evaluateMetricStatus('fcpMs', avgFcpMs),
        ttfb: evaluateMetricStatus('ttfbMs', avgTtfbMs),
        cls: evaluateMetricStatus('cls', avgCls),
        inp: evaluateMetricStatus('inpMs', avgInpMs),
      },
    },
    desktopSummary,
    mobileSummary,
    repeatSummary,
    desktopVsMobile,
    pages: pagesWithActionPlans,
    bottlenecks: allBottlenecks,
    recommendations: allRecommendations,
    actionPlan: {
      detectedStack: websiteStack,
      totalActions: allRecommendations.length,
      countsByPriority: {
        critical: websitePrioritized.critical.length,
        high: websitePrioritized.high.length,
        medium: websitePrioritized.medium.length,
        low: websitePrioritized.low.length,
      },
      prioritized: websitePrioritized,
      impactEstimate: websiteImpactEstimate,
    },
  };
}

/**
 * Compare a baseline (Before) performance report against a newer (After) report.
 * Tracks improved vs worsened metrics, CLS verification, and page-wise payload deltas.
 */
export function comparePerformanceReports(beforeReport = null, afterReport = null) {
  if (!beforeReport?.available || !afterReport?.available) {
    return {
      comparable: false,
      reason: 'Both baseline and current audits must have measured browser performance telemetry.',
    };
  }

  const bs = beforeReport.summary || {};
  const as = afterReport.summary || {};

  const diffMetric = (beforeVal, afterVal, lowerIsBetter = true, decimals = 0) => {
    const hasBefore = typeof beforeVal === 'number' && Number.isFinite(beforeVal);
    const hasAfter = typeof afterVal === 'number' && Number.isFinite(afterVal);
    if (!hasBefore || !hasAfter) {
      return {
        before: hasBefore ? beforeVal : null,
        after: hasAfter ? afterVal : null,
        delta: null,
        status: 'not_measured',
      };
    }
    const factor = 10 ** decimals;
    const delta = Math.round((afterVal - beforeVal) * factor) / factor;
    let status = 'unchanged';
    if (delta !== 0) {
      status = (lowerIsBetter ? delta < 0 : delta > 0) ? 'improved' : 'worsened';
    }
    return { before: beforeVal, after: afterVal, delta, status };
  };

  const summaryDiffs = {
    avgLoadTimeMs: diffMetric(bs.avgLoadTimeMs, as.avgLoadTimeMs, true, 0),
    avgLcpMs: diffMetric(bs.avgLcpMs, as.avgLcpMs, true, 0),
    avgFcpMs: diffMetric(bs.avgFcpMs, as.avgFcpMs, true, 0),
    avgTtfbMs: diffMetric(bs.avgTtfbMs, as.avgTtfbMs, true, 0),
    avgCls: diffMetric(bs.avgCls, as.avgCls, true, 3),
  };

  const normalizeKey = (u) => {
    try {
      const p = new URL(u);
      return `${p.origin}${p.pathname.replace(/\/+$/, '') || '/'}`;
    } catch {
      return String(u || '').trim();
    }
  };

  const beforePageMap = new Map();
  for (const p of beforeReport.pages || []) {
    beforePageMap.set(normalizeKey(p.url), p);
  }

  const pageComparisons = [];
  for (const ap of afterReport.pages || []) {
    const bp = beforePageMap.get(normalizeKey(ap.url));
    if (!bp) continue;
    const bm = bp.desktop || bp.mobile || {};
    const am = ap.desktop || ap.mobile || {};
    const bra = bp.resourceAnalysis || {};
    const ara = ap.resourceAnalysis || {};
    pageComparisons.push({
      url: ap.url,
      pageName: ap.pageName || ap.url,
      loadTimeMs: diffMetric(bm.loadTimeMs, am.loadTimeMs, true, 0),
      lcpMs: diffMetric(bm.lcpMs, am.lcpMs, true, 0),
      fcpMs: diffMetric(bm.fcpMs, am.fcpMs, true, 0),
      ttfbMs: diffMetric(bm.ttfbMs, am.ttfbMs, true, 0),
      cls: diffMetric(bm.cls, am.cls, true, 3),
      totalTransferKb: diffMetric(bra.totalTransferKb, ara.totalTransferKb, true, 0),
      jsTransferKb: diffMetric(bra.jsTransferKb, ara.jsTransferKb, true, 0),
      cssTransferKb: diffMetric(bra.cssTransferKb, ara.cssTransferKb, true, 0),
      resourceCount: diffMetric(bra.resourceCount, ara.resourceCount, true, 0),
    });
  }

  const improvedMetrics = Object.entries(summaryDiffs)
    .filter(([, v]) => v.status === 'improved')
    .map(([k]) => k);
  const worsenedMetrics = Object.entries(summaryDiffs)
    .filter(([, v]) => v.status === 'worsened')
    .map(([k]) => k);

  return {
    comparable: true,
    summaryDiffs,
    clsVerification: {
      status: summaryDiffs.avgCls.status,
      beforeCls: summaryDiffs.avgCls.before,
      afterCls: summaryDiffs.avgCls.after,
      delta: summaryDiffs.avgCls.delta,
    },
    improvedMetrics,
    worsenedMetrics,
    matchedPagesCount: pageComparisons.length,
    pageComparisons,
  };
}
