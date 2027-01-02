export const INSPECTOR_VIEWPORTS = [
  { id: 'desktop', label: 'Desktop (1440×900)' },
  { id: 'laptop', label: 'Laptop (1280×800)' },
  { id: 'tablet', label: 'Tablet (768×1024)' },
  { id: 'mobile', label: 'Mobile (390×844)' },
  { id: 'small_mobile', label: 'Small Mobile (360×800)' },
];

export function filterDesignIssues(
  issues = [],
  {
    category = 'all',
    designAspect = 'all',
    severity = 'all',
    verificationStatus = 'all',
    viewport = 'all',
    pageUrl = 'all',
    actionableOnly = false,
  } = {}
) {
  return (issues || []).filter((i) => {
    if (actionableOnly && !i.cssSnippet && !i.recommendedStyle) return false;
    if (category !== 'all' && i.category !== category) return false;
    if (designAspect !== 'all' && i.designAspect !== designAspect) return false;
    if (severity !== 'all' && i.severity !== severity) return false;
    if (verificationStatus !== 'all' && (i.verificationStatus || 'verified') !== verificationStatus) {
      return false;
    }
    if (viewport !== 'all') {
      const vps = Array.isArray(i.affectedViewports) && i.affectedViewports.length > 0
        ? i.affectedViewports
        : [i.viewport];
      if (!vps.includes(viewport) && !vps.includes('all')) return false;
    }
    if (pageUrl !== 'all') {
      const urls = Array.isArray(i.affectedUrls) && i.affectedUrls.length > 0
        ? i.affectedUrls
        : [i.pageUrl];
      if (!urls.includes(pageUrl)) return false;
    }
    return true;
  });
}

function escHtml(str = '') {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildDesignSystemCss(designSystem) {
  if (!designSystem?.colors) return '';
  const { colors, typography = {}, components = {}, layout = {} } = designSystem;
  return `:root {
  --color-primary: ${colors.primary};
  --color-secondary: ${colors.secondary};
  --color-accent: ${colors.accent};
  --color-bg: ${colors.background};
  --color-surface: ${colors.surface};
  --color-text: ${colors.textPrimary};
  --color-heading: ${colors.headingText};
  --font-heading: ${typography.headingFont || 'Inter, sans-serif'};
  --font-body: ${typography.bodyFont || 'Inter, sans-serif'};
  --text-h1: ${typography.h1 || '48px'};
  --text-h2: ${typography.h2 || '32px'};
  --text-h3: ${typography.h3 || '24px'};
  --text-body: ${typography.body || '16px'};
  --radius-btn: ${components.buttonBorderRadius || '8px'};
  --radius-card: ${components.cardBorderRadius || '12px'};
  --container-max: ${layout.containerMaxWidth || '1280px'};
}`;
}

export function buildPageCssBundle(issues = [], pageUrl = 'all') {
  const scoped = (issues || []).filter(
    (i) =>
      i.cssSnippet &&
      (pageUrl === 'all' || i.pageUrl === pageUrl || (Array.isArray(i.affectedUrls) && i.affectedUrls.includes(pageUrl)))
  );
  if (scoped.length === 0) return '/* No scoped CSS fixes generated for this selection. */';
  return scoped
    .map((i) => `/* ${i.title} (${i.pageName || i.pageUrl}) */\n${i.cssSnippet}`)
    .join('\n\n');
}

export function buildIsolatedFixPreviewHtml(issue, aiFix) {
  const title = escHtml(issue?.title || 'Design Issue');
  const selector = escHtml(issue?.selector || '.element');
  const aspect = issue?.designAspect || issue?.category || 'responsive';
  const currentStyle = escHtml(issue?.currentStyle || 'Default / unstyled layout');
  const recommendedStyle = escHtml(
    aiFix?.recommendedCode || aiFix?.afterCode || issue?.recommendedStyle || 'max-width: 100%; box-sizing: border-box;'
  );
  const beforeLabel =
    aspect === 'typographyConsistency'
      ? `${selector}: inconsistent scale`
      : aspect === 'colorConsistency' || aspect === 'accessibility'
        ? `${selector}: low contrast / mismatched token`
        : `${selector}: layout / overflow issue`;
  const afterLabel =
    aspect === 'typographyConsistency'
      ? `${selector}: unified typography token`
      : aspect === 'colorConsistency' || aspect === 'accessibility'
        ? `${selector}: WCAG AA brand token`
        : `${selector}: constrained cleanly`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 12px; font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; font-size: 12px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .box { border: 1px solid #334155; border-radius: 8px; padding: 10px; background: #1e293b; overflow: hidden; }
  .tag { display: inline-block; padding: 2px 7px; border-radius: 999px; font-size: 10px; font-weight: 700; margin-bottom: 6px; }
  .tag-before { background: rgba(239,68,68,0.2); color: #fca5a5; }
  .tag-after { background: rgba(16,185,129,0.2); color: #6ee7b7; }
  .demo-frame { border: 1px dashed #475569; padding: 8px; border-radius: 6px; background: #0b1220; overflow: hidden; }
  .demo-before { width: 135%; background: rgba(239,68,68,0.18); border: 1px solid #ef4444; padding: 6px; white-space: nowrap; }
  .demo-after { max-width: 100%; background: rgba(16,185,129,0.15); border: 1px solid #10b981; padding: 6px; overflow-wrap: anywhere; }
  code { display: block; margin-top: 6px; font-size: 10.5px; color: #93c5fd; white-space: pre-wrap; word-break: break-word; }
</style>
</head>
<body>
  <div style="margin-bottom:8px;font-weight:600;">Conceptual Fix Preview (Simulated): ${title}</div>
  <div class="grid">
    <div class="box">
      <span class="tag tag-before">BEFORE (Observed)</span>
      <div class="demo-frame"><div class="demo-before">${beforeLabel}</div></div>
      <code>${currentStyle}</code>
    </div>
    <div class="box">
      <span class="tag tag-after">AFTER (Suggested Fix)</span>
      <div class="demo-frame"><div class="demo-after">${afterLabel}</div></div>
      <code>${recommendedStyle}</code>
    </div>
  </div>
</body>
</html>`;
}

export function buildDesignReportMarkdown(report) {
  if (!report) return '';
  const s = report.scores || {};
  const c = report.counts || {};
  const perf = report.performance;
  const ps = perf?.summary || {};
  const fmtPerf = (v, unit = 'ms') => (typeof v === 'number' ? `${v}${unit}` : 'Not Measured');
  const perfLines = perf
    ? [
        '',
        '## Performance & Speed (Lab Simulated)',
        perf.available
          ? `Pages Measured: ${ps.pagesMeasured ?? 0} | Avg Load: ${fmtPerf(ps.avgLoadTimeMs)} | Avg LCP: ${fmtPerf(ps.avgLcpMs)} | Avg FCP: ${fmtPerf(ps.avgFcpMs)} | Avg TTFB: ${fmtPerf(ps.avgTtfbMs)} | Avg CLS: ${fmtPerf(ps.avgCls, '')} | Avg INP: ${fmtPerf(ps.avgInpMs)}`
          : 'Performance metrics: Not Measured (browser rendering unavailable).',
      ]
    : ['', '## Performance & Speed', 'Not Available (historical audit without collected performance data).'];
  const lines = [
    `# Website Design Inspector Report`,
    `Target URL: ${report.targetUrl}`,
    `Audited At: ${report.auditedAt}`,
    `Inspection Mode: ${report.inspectionMode}`,
    `Note: ${report.simulatedNote || ''}`,
    `Scores: Overall ${s.overall ?? 'N/A'}/100 | Responsive ${s.responsive ?? 'N/A'}/100 | Design Consistency ${s.consistency ?? 'Unavailable'}/100 | Functionality ${s.functionality ?? 'N/A'}/100`,
    `Issues: ${c.uniqueIssues ?? report.issues?.length ?? 0} unique (${c.totalOccurrences ?? report.issues?.length ?? 0} occurrences)${c.byDomain ? ` | Domains: Design ${c.byDomain.design}, Accessibility ${c.byDomain.accessibility}, Responsive ${c.byDomain.responsive}, Technical ${c.byDomain.technical}` : ''}`,
    ...perfLines,
    '',
    `## Issues (${report.issues?.length || 0})`,
    ...(report.issues || []).map(
      (i) =>
        `- [${String(i.severity || 'medium').toUpperCase()}] [${String(i.verificationStatus || 'verified').toUpperCase()}] (${i.category}) ${i.title}\n  Pages (${i.affectedUrls?.length || 1}): ${(i.affectedUrls || [i.pageUrl]).join(', ')}\n  Viewports: ${(i.affectedViewports || [i.viewport]).join(', ')}${i.selector ? ` | Selector: ${i.selector}` : ''}\n  Observed: ${i.observedBehavior}\n  Recommendation: ${i.recommendation}`
    ),
  ];
  if (report.unavailableChecks?.length) {
    lines.push('', '## Unavailable Checks', ...report.unavailableChecks.map((u) => `- ${u}`));
  }
  if (report.unverifiedChecks?.length) {
    lines.push('', '## Unverified / Manual Checks', ...report.unverifiedChecks.map((u) => `- ${u}`));
  }
  return lines.join('\n');
}

export function buildDesignReportJson(report) {
  if (!report) return '{}';
  const sanitized = {
    ...report,
    screenshots: (report.screenshots || []).map(({ dataUrl, ...rest }) => ({
      ...rest,
      hasScreenshot: Boolean(dataUrl),
    })),
  };
  return JSON.stringify(sanitized, null, 2);
}

/**
 * Normalize a page URL consistently so pageScores, pages, and screenshots map reliably
 * without trailing-slash or hash mismatches.
 */
export function normalizeInspectorPageUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    u.hash = '';
    if ((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443')) {
      u.port = '';
    }
    u.hostname = u.hostname.toLowerCase();
    if (u.pathname.length > 1) {
      u.pathname = u.pathname.replace(/\/+$/, '') || '/';
    }
    return u.toString();
  } catch {
    return s.replace(/#.*$/, '').replace(/\/+$/, '') || s;
  }
}

/**
 * Build a stable lookup map keyed by normalized page URL and viewportId.
 * Never falls back to array indexes or unrelated pages.
 */
export function buildScreenshotMap(screenshots = []) {
  const map = {};
  for (const shot of screenshots || []) {
    if (!shot || typeof shot !== 'object') continue;
    const vp = shot.viewportId;
    if (!vp) continue;
    const keys = new Set(
      [
        shot.normalizedUrl,
        shot.requestedNormalizedUrl,
        normalizeInspectorPageUrl(shot.pageUrl),
        normalizeInspectorPageUrl(shot.requestedUrl),
      ].filter(Boolean)
    );
    for (const key of keys) {
      if (!map[key]) map[key] = {};
      if (!map[key][vp] || (shot.dataUrl && !map[key][vp].dataUrl)) {
        map[key][vp] = shot;
      }
    }
  }
  return map;
}

/**
 * Resolve the screenshot belonging strictly to the selected page URL and viewport.
 * Never substitutes the homepage or another page's screenshot.
 */
export function resolvePageScreenshot(screenshotMap, pageUrl, viewportId = 'desktop') {
  if (!screenshotMap || !pageUrl) return null;
  const key = normalizeInspectorPageUrl(pageUrl);
  const byVp = screenshotMap[key];
  if (!byVp) return null;
  return byVp[viewportId] || null;
}

const LOW_VALUE_QUICK_PATH_RE =
  /\/(privacy|privacy-policy|terms|terms-of-service|cookie|refund|refund-policy|cancellation|return|disclaimer|legal|gdpr|sitemap|feed|rss|tag|category|author|archive|wp-json|xmlrpc|cart|checkout|my-account|login|register|search|page\/\d+)(\/|$)/i;

const HIGH_VALUE_QUICK_PATTERNS = [
  { re: /^\/(about|about-us|company|who-we-are)(\/|$)/i, score: 50 },
  { re: /^\/(services|solutions|products|packages|offerings|what-we-do)(\/|$)/i, score: 48 },
  { re: /^\/(contact|contact-us|support|get-in-touch)(\/|$)/i, score: 46 },
  { re: /^\/(pricing|plans|portfolio|work|projects|features|tours|destinations)(\/|$)/i, score: 40 },
  { re: /^\/(blog|faq|faqs|team|testimonials|clients)(\/|$)/i, score: 25 },
];

/**
 * Automatically select the most important 1..5 main pages for Quick Main Pages Audit,
 * prioritizing Homepage, About, Services, Contact, and main navigation pages while avoiding
 * duplicate, policy, legal, and low-value utility pages.
 */
export function selectQuickMainPages(discoveredPages = [], targetUrl = '', count = 5) {
  const safeCount = Math.max(1, Math.min(5, Number(count) || 5));
  const homeNorm = normalizeInspectorPageUrl(targetUrl);
  const seen = new Set();
  const candidates = [];

  for (const p of discoveredPages || []) {
    const rawUrl = typeof p === 'string' ? p : p?.url;
    const norm = normalizeInspectorPageUrl(rawUrl);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);

    let pathname = '/';
    try {
      pathname = new URL(norm).pathname || '/';
    } catch {
      pathname = '/';
    }

    const isHome = pathname === '/' || (homeNorm && norm === homeNorm);
    if (isHome) {
      candidates.push({ url: rawUrl, norm, score: 1000, isLowValue: false });
      continue;
    }

    const isLowValue = LOW_VALUE_QUICK_PATH_RE.test(pathname);
    let score = 0;
    if (isLowValue) {
      score -= 100;
    } else {
      for (const pat of HIGH_VALUE_QUICK_PATTERNS) {
        if (pat.re.test(pathname)) {
          score += pat.score;
          break;
        }
      }
      const segments = pathname.split('/').filter(Boolean).length;
      if (segments === 1) score += 20;
      else if (segments === 2) score += 8;
      if (p?.source === 'entry' || p?.source === 'internal_link') score += 12;
      if (p?.depth === 1) score += 10;
    }
    candidates.push({ url: rawUrl, norm, score, isLowValue });
  }

  if (targetUrl && homeNorm && !seen.has(homeNorm)) {
    candidates.unshift({ url: targetUrl, norm: homeNorm, score: 1000, isLowValue: false });
  }

  candidates.sort((a, b) => b.score - a.score);
  const preferred = candidates.filter((c) => !c.isLowValue);
  const chosen = (preferred.length >= safeCount ? preferred : candidates).slice(0, safeCount);
  return chosen.map((c) => c.url);
}

export const PERF_THRESHOLDS = Object.freeze({
  lcpMs: { good: 2500, poor: 4000, hint: 'Good ≤ 2.5s • Poor > 4.0s' },
  inpMs: { good: 200, poor: 500, hint: 'Good ≤ 200ms • Poor > 500ms' },
  cls: { good: 0.1, poor: 0.25, hint: 'Good ≤ 0.10 • Poor > 0.25' },
  fcpMs: { good: 1800, poor: 3000, hint: 'Good ≤ 1.8s • Poor > 3.0s' },
  ttfbMs: { good: 800, poor: 1800, hint: 'Good ≤ 800ms • Poor > 1.8s' },
  loadTimeMs: { good: 3000, poor: 6000, hint: 'Good ≤ 3.0s • Poor > 6.0s' },
});

export const PERF_STATUS_META = Object.freeze({
  good: { label: 'Good', color: '#10B981', bg: 'rgba(16, 185, 129, 0.12)' },
  needs_improvement: { label: 'Needs Improvement', color: '#F59E0B', bg: 'rgba(245, 158, 11, 0.12)' },
  poor: { label: 'Poor', color: '#EF4444', bg: 'rgba(239, 68, 68, 0.12)' },
  not_measured: { label: 'Not Measured', color: '#64748B', bg: 'rgba(100, 116, 139, 0.12)' },
});

export function evaluatePerfMetricStatus(metricKey, value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 'not_measured';
  const t = PERF_THRESHOLDS[metricKey];
  if (!t) return 'not_measured';
  if (value <= t.good) return 'good';
  if (value <= t.poor) return 'needs_improvement';
  return 'poor';
}

export function formatPerfMs(val) {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return 'Not Measured';
  if (val >= 1000) return `${(val / 1000).toFixed(2)} s`;
  return `${Math.round(val)} ms`;
}

export function isValidCssSnippet(cssText) {
  const s = String(cssText || '').trim();
  if (!s || /\(or\s+/i.test(s)) return false;
  const open = (s.match(/\{/g) || []).length;
  const close = (s.match(/\}/g) || []).length;
  if (open === 0 || open !== close) return false;
  return /[a-z-]+\s*:\s*[^;{}]+;/i.test(s);
}

/**
 * Compare a baseline (Before) performance report against a newer (After) performance report.
 * Used in the Performance & Speed tab for Before vs After verification without mutating history.
 */
export function comparePerformanceReportsClient(beforeReport = null, afterReport = null) {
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
