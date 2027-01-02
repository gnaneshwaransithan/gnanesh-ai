import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INSPECTOR_VIEWPORTS,
  buildDesignReportJson,
  buildDesignReportMarkdown,
  buildDesignSystemCss,
  buildIsolatedFixPreviewHtml,
  buildScreenshotMap,
  comparePerformanceReportsClient,
  evaluatePerfMetricStatus,
  filterDesignIssues,
  formatPerfMs,
  isValidCssSnippet,
  normalizeInspectorPageUrl,
  resolvePageScreenshot,
  selectQuickMainPages,
} from './designInspectorUtils.js';
import { normalizePageId, resolveAccessiblePage } from './navigationUtils.js';

test('INSPECTOR_VIEWPORTS covers all 5 viewports and design-inspector route obeys auth/RBAC', () => {
  assert.equal(INSPECTOR_VIEWPORTS.length, 5);
  assert.equal(normalizePageId('design-inspector'), 'design-inspector');
  assert.equal(
    resolveAccessiblePage('design-inspector', { isAuthenticated: false }),
    'dashboard'
  );
  assert.equal(
    resolveAccessiblePage('design-inspector', { isAuthenticated: true }),
    'design-inspector'
  );
});

test('filterDesignIssues filters by category, severity, viewport, and pageUrl', () => {
  const sample = [
    { id: '1', category: 'responsive', severity: 'critical', viewport: 'mobile', pageUrl: 'https://a.com/' },
    { id: '2', category: 'consistency', severity: 'medium', viewport: 'desktop', pageUrl: 'https://a.com/about' },
    { id: '3', category: 'functionality', severity: 'high', viewport: 'all', pageUrl: 'https://a.com/' },
  ];
  assert.equal(filterDesignIssues(sample, { category: 'responsive' }).length, 1);
  assert.equal(filterDesignIssues(sample, { severity: 'high' }).length, 1);
  assert.equal(filterDesignIssues(sample, { viewport: 'mobile' }).length, 2); // mobile + 'all'
  assert.equal(filterDesignIssues(sample, { pageUrl: 'https://a.com/about' }).length, 1);
});

test('buildDesignReportMarkdown and buildDesignReportJson format report cleanly without base64 bloat', () => {
  const report = {
    targetUrl: 'https://example.com/',
    auditedAt: '2027-01-02T00:00:00.000Z',
    inspectionMode: 'static_fallback',
    simulatedNote: 'Browser unavailable.',
    scores: { overall: 85, responsive: 80, consistency: null, functionality: 90 },
    screenshots: [{ viewportId: 'desktop', dataUrl: 'data:image/jpeg;base64,HUGE' }],
    issues: [
      {
        severity: 'high',
        category: 'responsive',
        title: 'Missing viewport',
        pageUrl: 'https://example.com/',
        viewport: 'mobile',
        observedBehavior: 'No viewport tag',
        recommendation: 'Add viewport tag',
      },
    ],
    unavailableChecks: ['Browser viewport inspection'],
    unverifiedChecks: ['Interactive widgets — Needs manual verification'],
  };

  const md = buildDesignReportMarkdown(report);
  assert.match(md, /Design Consistency Unavailable\/100/);
  assert.match(md, /Missing viewport/);
  assert.match(md, /Unavailable Checks/);

  const parsedJson = JSON.parse(buildDesignReportJson(report));
  assert.equal(parsedJson.screenshots[0].hasScreenshot, true);
  assert.equal(parsedJson.screenshots[0].dataUrl, undefined);
});

test('filterDesignIssues supports verificationStatus and grouped affectedViewports/affectedUrls', () => {
  const grouped = [
    {
      id: 'g1',
      category: 'responsive',
      severity: 'high',
      verificationStatus: 'verified',
      affectedViewports: ['mobile', 'small_mobile'],
      affectedUrls: ['https://a.com/', 'https://a.com/pricing'],
    },
    {
      id: 'g2',
      category: 'consistency',
      severity: 'medium',
      verificationStatus: 'likely',
      affectedViewports: ['desktop'],
      affectedUrls: ['https://a.com/'],
    },
    {
      id: 'g3',
      category: 'functionality',
      severity: 'low',
      verificationStatus: 'unverified',
      affectedViewports: ['laptop'],
      affectedUrls: ['https://a.com/contact'],
    },
  ];

  assert.equal(filterDesignIssues(grouped, { verificationStatus: 'verified' }).length, 1);
  assert.equal(filterDesignIssues(grouped, { verificationStatus: 'likely' }).length, 1);
  assert.equal(filterDesignIssues(grouped, { viewport: 'small_mobile' }).length, 1);
  assert.equal(filterDesignIssues(grouped, { pageUrl: 'https://a.com/pricing' }).length, 1);
});

test('buildIsolatedFixPreviewHtml escapes XSS payloads and includes strict CSP', () => {
  const html = buildIsolatedFixPreviewHtml(
    {
      title: 'Overflow <script>alert(1)</script>',
      selector: '.card',
      observedBehavior: 'Overflow 40px',
    },
    {
      recommendedCode: '.card { max-width: 100%; }',
      expectedResult: 'Fits cleanly <b>inside</b>',
    }
  );

  assert.match(html, /Content-Security-Policy/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /max-width: 100%/);
});

test('filterDesignIssues filters by designAspect and buildDesignSystemCss outputs valid CSS variables', () => {
  const sample = [
    { id: '1', category: 'consistency', designAspect: 'typographyConsistency', severity: 'medium', viewport: 'desktop', pageUrl: 'https://a.com/' },
    { id: '2', category: 'consistency', designAspect: 'colorConsistency', severity: 'medium', viewport: 'desktop', pageUrl: 'https://a.com/' },
  ];
  assert.equal(filterDesignIssues(sample, { designAspect: 'typographyConsistency' }).length, 1);

  const css = buildDesignSystemCss({
    colors: { primary: '#1B1464', secondary: '#2E3192', accent: '#00D2FF', background: '#FFFFFF', surface: '#F8FAFC', textPrimary: '#0F172A', headingText: '#1B1464' },
    typography: { headingFont: 'Inter', bodyFont: 'Inter', h1: '48px', h2: '32px', h3: '24px', body: '16px' },
    components: { buttonBorderRadius: '8px', cardBorderRadius: '12px' },
    layout: { containerMaxWidth: '1280px' },
  });
  assert.match(css, /:root \{/);
  assert.match(css, /--color-primary: #1B1464;/);
  assert.match(css, /--text-h1: 48px;/);
});

test('page-wise screenshot mapping isolates each page & viewport and never falls back to homepage', () => {
  assert.equal(normalizeInspectorPageUrl('https://Example.com/about/#team'), 'https://example.com/about');
  assert.equal(normalizeInspectorPageUrl('https://example.com/'), 'https://example.com/');

  const screenshots = [
    { pageUrl: 'https://example.com/', viewportId: 'desktop', dataUrl: 'data:image/jpeg;base64,HOME_DESK' },
    { pageUrl: 'https://example.com/', viewportId: 'tablet', dataUrl: 'data:image/jpeg;base64,HOME_TAB' },
    { pageUrl: 'https://example.com/', viewportId: 'mobile', dataUrl: 'data:image/jpeg;base64,HOME_MOB' },
    { pageUrl: 'https://example.com/about/', viewportId: 'desktop', dataUrl: 'data:image/jpeg;base64,ABOUT_DESK' },
    { pageUrl: 'https://example.com/about/', viewportId: 'tablet', dataUrl: 'data:image/jpeg;base64,ABOUT_TAB' },
    { pageUrl: 'https://example.com/about/', viewportId: 'mobile', dataUrl: 'data:image/jpeg;base64,ABOUT_MOB' },
    { pageUrl: 'https://example.com/services', viewportId: 'desktop', dataUrl: 'data:image/jpeg;base64,SVC_DESK' },
  ];

  const map = buildScreenshotMap(screenshots);

  // Exact match for Homepage, About Us (even without trailing slash), and Services
  assert.equal(resolvePageScreenshot(map, 'https://example.com/', 'desktop')?.dataUrl, 'data:image/jpeg;base64,HOME_DESK');
  assert.equal(resolvePageScreenshot(map, 'https://example.com/about', 'desktop')?.dataUrl, 'data:image/jpeg;base64,ABOUT_DESK');
  assert.equal(resolvePageScreenshot(map, 'https://example.com/about/', 'tablet')?.dataUrl, 'data:image/jpeg;base64,ABOUT_TAB');
  assert.equal(resolvePageScreenshot(map, 'https://example.com/about/', 'mobile')?.dataUrl, 'data:image/jpeg;base64,ABOUT_MOB');
  assert.equal(resolvePageScreenshot(map, 'https://example.com/services/', 'desktop')?.dataUrl, 'data:image/jpeg;base64,SVC_DESK');

  // Missing viewport or missing page (e.g., Contact or stripped History) MUST return null, never Homepage
  assert.equal(resolvePageScreenshot(map, 'https://example.com/services', 'mobile'), null);
  assert.equal(resolvePageScreenshot(map, 'https://example.com/contact/', 'desktop'), null);
  assert.equal(
    resolvePageScreenshot(
      buildScreenshotMap([{ pageUrl: 'https://example.com/', viewportId: 'desktop', omittedFromHistory: true }]),
      'https://example.com/about/',
      'desktop'
    ),
    null
  );
});

test('selectQuickMainPages picks 1-5 main pages and avoids policy/legal/utility pages', () => {
  const pages = [
    { url: 'https://example.com/privacy-policy/', source: 'sitemap', depth: 1 },
    { url: 'https://example.com/terms-of-service/', source: 'sitemap', depth: 1 },
    { url: 'https://example.com/refund-policy/', source: 'sitemap', depth: 1 },
    { url: 'https://example.com/', source: 'entry', depth: 0 },
    { url: 'https://example.com/about/', source: 'internal_link', depth: 1 },
    { url: 'https://example.com/services/', source: 'internal_link', depth: 1 },
    { url: 'https://example.com/contact/', source: 'internal_link', depth: 1 },
    { url: 'https://example.com/pricing/', source: 'internal_link', depth: 1 },
    { url: 'https://example.com/deep/nested/article-1/', source: 'sitemap', depth: 3 },
  ];

  const top1 = selectQuickMainPages(pages, 'https://example.com/', 1);
  assert.deepEqual(top1, ['https://example.com/']);

  const top2 = selectQuickMainPages(pages, 'https://example.com/', 2);
  assert.equal(top2.length, 2);
  assert.equal(top2[0], 'https://example.com/');

  const top3 = selectQuickMainPages(pages, 'https://example.com/', 3);
  assert.equal(top3.length, 3);

  const top4 = selectQuickMainPages(pages, 'https://example.com/', 4);
  assert.equal(top4.length, 4);
  assert.equal(top4[0], 'https://example.com/');
  assert.ok(top4.includes('https://example.com/about/'));
  assert.ok(top4.includes('https://example.com/services/'));
  assert.ok(top4.includes('https://example.com/contact/'));
  assert.ok(!top4.some((u) => /privacy-policy|terms-of-service|refund-policy/.test(u)));

  const top5 = selectQuickMainPages(pages, 'https://example.com/', 5);
  assert.equal(top5.length, 5);
  assert.equal(new Set(top5).size, 5);
  assert.ok(!top5.some((u) => /privacy-policy|terms-of-service|refund-policy/.test(u)));

  // Fewer eligible pages than requested returns available pages cleanly
  const few = selectQuickMainPages(
    [{ url: 'https://example.com/', source: 'entry', depth: 0 }, { url: 'https://example.com/about/', source: 'internal_link', depth: 1 }],
    'https://example.com/',
    5
  );
  assert.equal(few.length, 2);
});

test('evaluatePerfMetricStatus, formatPerfMs, and Markdown export handle measured and historical reports', () => {
  assert.equal(evaluatePerfMetricStatus('lcpMs', 2200), 'good');
  assert.equal(evaluatePerfMetricStatus('lcpMs', 3500), 'needs_improvement');
  assert.equal(evaluatePerfMetricStatus('lcpMs', 4500), 'poor');
  assert.equal(evaluatePerfMetricStatus('inpMs', null), 'not_measured');
  assert.equal(formatPerfMs(null), 'Not Measured');
  assert.equal(formatPerfMs(850), '850 ms');
  assert.equal(formatPerfMs(2450), '2.45 s');

  const histMd = buildDesignReportMarkdown({ targetUrl: 'https://example.com/', issues: [] });
  assert.match(histMd, /Not Available/);

  const perfMd = buildDesignReportMarkdown({
    targetUrl: 'https://example.com/',
    issues: [],
    performance: {
      available: true,
      summary: { pagesMeasured: 2, avgLoadTimeMs: 1400, avgLcpMs: 1900, avgFcpMs: 900, avgTtfbMs: 200, avgCls: 0.04, avgInpMs: null },
    },
  });
  assert.match(perfMd, /Avg Load: 1400ms/);
  assert.match(perfMd, /Avg INP: Not Measured/);

  assert.equal(isValidCssSnippet('nav { display: flex; flex-wrap: wrap; (or collapsible mobile drawer); }'), false);
  assert.equal(isValidCssSnippet('nav { max-width: 100%; flex-wrap: wrap; }'), true);

  const cmp = comparePerformanceReportsClient(
    {
      available: true,
      summary: { avgLoadTimeMs: 4200, avgLcpMs: 3600, avgFcpMs: 2100, avgTtfbMs: 900, avgCls: 0.42 },
      pages: [
        {
          url: 'https://example.com/',
          pageName: 'Home',
          desktop: { loadTimeMs: 4200, lcpMs: 3600, fcpMs: 2100, ttfbMs: 900, cls: 0.42 },
          resourceAnalysis: { totalTransferKb: 1200, jsTransferKb: 500, cssTransferKb: 150, resourceCount: 55 },
        },
      ],
    },
    {
      available: true,
      summary: { avgLoadTimeMs: 2100, avgLcpMs: 1900, avgFcpMs: 1100, avgTtfbMs: 700, avgCls: 0.05 },
      pages: [
        {
          url: 'https://example.com/',
          pageName: 'Home',
          desktop: { loadTimeMs: 2100, lcpMs: 1900, fcpMs: 1100, ttfbMs: 700, cls: 0.05 },
          resourceAnalysis: { totalTransferKb: 680, jsTransferKb: 280, cssTransferKb: 90, resourceCount: 34 },
        },
      ],
    }
  );
  assert.equal(cmp.comparable, true);
  assert.equal(cmp.clsVerification.status, 'improved');
  assert.equal(cmp.summaryDiffs.avgLoadTimeMs.delta, -2100);
  assert.equal(cmp.pageComparisons[0].totalTransferKb.delta, -520);
});
