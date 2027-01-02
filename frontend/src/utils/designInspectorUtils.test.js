import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INSPECTOR_VIEWPORTS,
  buildDesignReportJson,
  buildDesignReportMarkdown,
  buildDesignSystemCss,
  buildIsolatedFixPreviewHtml,
  filterDesignIssues,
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
