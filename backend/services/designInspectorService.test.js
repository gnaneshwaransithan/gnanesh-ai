import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PDFParse } from 'pdf-parse';
import {
  deleteDesignAudit,
  getDesignAuditById,
  initDatabase,
  listDesignAudits,
  runMigration021DesignAuditorHistory,
  saveDesignAudit,
} from '../database/db.js';
import {
  AUDIT_CATEGORY_WEIGHTS,
  DESIGN_SCORING_WEIGHTS,
  DESIGN_VIEWPORTS,
  captureDesignPageScreenshots,
  computeAccessibleHexPair,
  computeDesignCategoryScores,
  detectWebsiteTechStack,
  discoverDesignInspectorPages,
  getScoreGrade,
  groupDesignIssues,
  isSensitiveOrAuthPath,
  isValidCssDeclarationBlock,
  normalizeInspectorPageUrl,
  runDesignInspection,
} from './designInspectorService.js';
import {
  analyzePageResources,
  buildWebsitePerformanceReport,
  comparePerformanceReports,
  computeNonOverlappingImpactEstimate,
  evaluateMetricStatus,
  normalizePerformanceSettings,
} from './performanceService.js';
import {
  buildDeterministicDesignFix,
  cancelDesignAuditHandler,
  createDesignAiFixHandler,
  downloadDesignReportPdfHandler,
  getDesignAuditStatusHandler,
  startDesignAuditHandler,
} from '../controllers/designInspectorController.js';
import { generateDesignReportPdfBuffer, buildDesignPdfFilename } from './designReportPdfService.js';
import { validateAndResolveUrl } from './webFetchService.js';

test('DESIGN_VIEWPORTS defines all 5 required viewport sizes and isSensitiveOrAuthPath excludes private paths', () => {
  assert.deepEqual(
    DESIGN_VIEWPORTS.map((v) => `${v.id}:${v.width}x${v.height}`),
    [
      'desktop:1440x900',
      'laptop:1280x800',
      'tablet:768x1024',
      'mobile:390x844',
      'small_mobile:360x800',
    ]
  );
  assert.equal(isSensitiveOrAuthPath('https://example.com/login'), true);
  assert.equal(isSensitiveOrAuthPath('https://example.com/admin/users'), true);
  assert.equal(isSensitiveOrAuthPath('https://example.com/checkout'), true);
  assert.equal(isSensitiveOrAuthPath('https://example.com/about'), false);
  assert.equal(isSensitiveOrAuthPath('https://example.com/pricing'), false);
});

test('discoverDesignInspectorPages discovers sitemap + internal links, respects robots.txt, excludes auth paths, and enforces limits', async () => {
  const mockFetch = async (url) => {
    if (url.endsWith('/robots.txt')) {
      return { finalUrl: url, statusCode: 200, headers: {}, html: 'User-agent: *\nDisallow: /private-docs\n', responseTimeMs: 5, byteLength: 40 };
    }
    if (url.endsWith('/sitemap.xml')) {
      return {
        finalUrl: url,
        statusCode: 200,
        headers: {},
        html: '<urlset><url><loc>https://site.example.com/pricing</loc></url><url><loc>https://other.example.org/ext</loc></url></urlset>',
        responseTimeMs: 5,
        byteLength: 100,
      };
    }
    if (url === 'https://site.example.com/') {
      return {
        finalUrl: 'https://site.example.com/',
        statusCode: 200,
        headers: {},
        html: '<title>Home</title><a href="/about">About</a><a href="/login">Login</a><a href="/private-docs/x">Private</a><a href="https://external.example.net">Ext</a>',
        responseTimeMs: 10,
        byteLength: 120,
      };
    }
    return { finalUrl: url, statusCode: 200, headers: {}, html: `<title>Page ${url}</title>`, responseTimeMs: 10, byteLength: 40 };
  };

  const discovery = await discoverDesignInspectorPages('https://site.example.com/', {
    maxPages: 5,
    validateUrlImpl: async (u) => ({ parsed: new URL(u), pinnedIp: { address: '93.184.216.34', family: 4 } }),
    fetchRawHtmlImpl: mockFetch,
  });

  const urls = discovery.pages.map((p) => p.url);
  assert.ok(urls.includes('https://site.example.com/'));
  assert.ok(urls.includes('https://site.example.com/about'));
  assert.ok(urls.includes('https://site.example.com/pricing'));
  assert.equal(urls.some((u) => u.includes('/login') || u.includes('/private-docs') || u.includes('external.')), false);
  assert.equal(discovery.excludedCount, 2);
});

test('runDesignInspection detects responsive overflow, design consistency, and functionality issues with mocked browser', async () => {
  const mockFetch = async (url) => ({
    finalUrl: url,
    statusCode: 200,
    headers: {},
    html: '<title>Demo</title><a href="https://site.example.com/broken">Broken</a>',
    responseTimeMs: 15,
    byteLength: 80,
  });

  const mockBrowser = async (url, viewports) => ({
    available: true,
    simulated: true,
    finalUrl: url,
    consoleErrors: ['Failed to load widget'],
    jsExceptions: [{ message: 'TypeError: Cannot read properties of null', lineNumber: 42 }],
    failedRequests: [{ url: 'https://site.example.com/app.js', status: 500 }],
    viewports: viewports.map((vp) => ({
      viewport: vp,
      simulated: true,
      screenshotDataUrl: vp.id === 'desktop' ? 'data:image/jpeg;base64,AAAA' : null,
      metrics: {
        viewportWidth: vp.width,
        viewportHeight: vp.height,
        scrollWidth: vp.id === 'mobile' ? 460 : vp.width,
        scrollHeight: 1200,
        hasHorizontalOverflow: vp.id === 'mobile',
        overflowElements: vp.id === 'mobile' ? [{ selector: 'div.hero-banner', rectWidth: 460, right: 460, viewportWidth: 390, overflowPx: 70 }] : [],
        clippedElements: vp.id === 'tablet' ? [{ selector: 'nav.top', clientWidth: 700, scrollWidth: 820 }] : [],
        oversizedImages: [],
        brokenImages: vp.id === 'desktop' ? [{ selector: 'img.logo', src: 'https://site.example.com/missing.png' }] : [],
        smallTextElements: vp.id === 'mobile' ? [{ selector: 'span.tiny', fontSize: 10, sample: 'Terms' }] : [],
        contrastIssues: vp.id === 'desktop' ? [{ selector: 'p.muted', ratio: 2.4, minRequired: 4.5, color: 'rgb(180,180,180)', backgroundColor: 'rgb(255,255,255)', fontSize: 14 }] : [],
        typography: {
          fontFamilies: [url.includes('/about') ? 'Georgia' : 'Inter'],
          h1FontSize: url.includes('/about') ? '28px' : '36px',
          bodyFontSize: '16px',
        },
        buttons: [{ selector: 'button.cta', label: 'Start', borderRadius: '8px', padding: '10px 16px', overflowsViewport: false }],
        forms: [{ selector: 'form.contact', inputs: 3, requiredFields: 0, noValidate: false, overflowsViewport: false }],
        interactiveControls: {
          emptyHrefLinks: vp.id === 'desktop' ? [{ selector: 'a.dummy', text: 'More' }] : [],
          navOverflows: false,
          tabsCount: 2,
          accordionsCount: 1,
          modalsCount: 0,
          searchInputsCount: 1,
          unlabeledButtons: [],
        },
      },
    })),
  });

  const report = await runDesignInspection('https://site.example.com/', {
    selectedUrls: ['https://site.example.com/', 'https://site.example.com/about'],
    validateUrlImpl: async (u) => ({ parsed: new URL(u), pinnedIp: { address: '93.184.216.34', family: 4 } }),
    fetchRawHtmlImpl: mockFetch,
    checkLinkStatusImpl: async () => ({ url: 'https://site.example.com/broken', ok: false, statusCode: 404 }),
    inspectWithBrowserImpl: mockBrowser,
  });

  assert.equal(report.inspectionMode, 'browser_simulated_viewports');
  assert.match(report.simulatedNote, /simulated/i);
  assert.match(report.inferredBaseline.note, /not a confirmed official brand guideline/i);
  assert.ok(report.counts.responsive > 0);
  assert.ok(report.counts.consistency > 0);
  assert.ok(report.counts.functionality > 0);
  assert.ok(report.issues.some((i) => i.category === 'responsive' && i.viewport === 'mobile'));
  assert.ok(report.issues.some((i) => i.category === 'functionality' && /javascript runtime exception/i.test(i.title)));
  assert.ok(report.unverifiedChecks.some((u) => /Needs manual verification/i.test(u)));
});

test('runDesignInspection falls back cleanly to static checks without fabricating browser scores when Chrome is unavailable', async () => {
  const report = await runDesignInspection('https://static.example.com/', {
    validateUrlImpl: async (u) => ({ parsed: new URL(u), pinnedIp: { address: '93.184.216.34', family: 4 } }),
    fetchRawHtmlImpl: async (u) => ({
      finalUrl: u,
      statusCode: 200,
      headers: {},
      html: '<html><head><title>Static</title></head><body><div style="width: 800px">Wide</div></body></html>',
      responseTimeMs: 12,
      byteLength: 85,
    }),
    checkLinkStatusImpl: async (u) => ({ url: u, ok: true, statusCode: 200 }),
    inspectWithBrowserImpl: async () => ({ available: false, simulated: true, viewports: [], reason: 'Headless Chrome binary not available.' }),
  });

  assert.equal(report.inspectionMode, 'static_fallback');
  assert.equal(report.scores.consistency, null);
  assert.equal(typeof report.scores.responsive, 'number');
  assert.equal(report.screenshots.length, 0);
  assert.ok(report.unavailableChecks.length > 0);
});

test('Design Inspector enforces SSRF blocking, job ownership, cancellation, and AI fix fallback', async () => {
  await assert.rejects(
    () => discoverDesignInspectorPages('http://127.0.0.1:3001/'),
    /Blocked/i
  );
  await assert.rejects(
    () => validateAndResolveUrl('http://169.254.169.254/latest/meta-data/'),
    /Blocked/i
  );

  // Job ownership & cancellation
  const callCtrl = async (fn, req) => {
    let status = 200;
    let body = null;
    await fn(req, { status(c) { status = c; return this; }, json(p) { body = p; return this; } });
    return { status, body };
  };
  const started = await callCtrl(startDesignAuditHandler, {
    user: { id: 'dsn_u1' },
    body: { url: 'https://example.com', selectedUrls: ['https://example.com/'] },
  });
  assert.equal(started.status, 202);
  const otherGet = await callCtrl(getDesignAuditStatusHandler, {
    user: { id: 'dsn_u2' },
    params: { jobId: started.body.jobId },
  });
  assert.equal(otherGet.status, 404);
  const cancelled = await callCtrl(cancelDesignAuditHandler, {
    user: { id: 'dsn_u1' },
    params: { jobId: started.body.jobId },
  });
  assert.equal(cancelled.body.status, 'cancelled');

  // AI fix invalid JSON -> deterministic fallback
  const aiHandler = createDesignAiFixHandler({ aiChatFn: async () => 'not valid json {' });
  const fixRes = await callCtrl(aiHandler, {
    user: { id: 'dsn_u1' },
    body: {
      issue: {
        category: 'responsive',
        title: 'Horizontal overflow',
        selector: '.hero',
        currentStyle: 'width: 1200px',
        recommendedStyle: 'max-width: 100%',
      },
    },
  });
  assert.equal(fixRes.body.fix.provider, 'local_deterministic');
  assert.equal(fixRes.body.fix.safety, 'safe');

  const funcFallback = buildDeterministicDesignFix({ category: 'functionality', title: 'Broken link' });
  assert.equal(funcFallback.safety, 'needs_manual_review');
});

test('groupDesignIssues deduplicates across viewports and pages while preserving occurrences and distinct selectors', () => {
  const raw = [
    {
      category: 'responsive',
      severity: 'high',
      title: 'Horizontal page overflow detected',
      pageUrl: 'https://example.com/',
      viewport: 'mobile',
      selector: '.hero-banner',
      verificationStatus: 'verified',
      observedBehavior: 'Scroll width 440px exceeds 390px',
    },
    {
      category: 'responsive',
      severity: 'high',
      title: 'Horizontal page overflow detected',
      pageUrl: 'https://example.com/',
      viewport: 'small_mobile',
      selector: '.hero-banner',
      verificationStatus: 'verified',
      observedBehavior: 'Scroll width 440px exceeds 360px',
    },
    {
      category: 'responsive',
      severity: 'high',
      title: 'Horizontal page overflow detected',
      pageUrl: 'https://example.com/about',
      viewport: 'mobile',
      selector: '.hero-banner',
      verificationStatus: 'verified',
      observedBehavior: 'Scroll width 420px exceeds 390px',
    },
    {
      category: 'consistency',
      severity: 'medium',
      title: 'Low text contrast',
      pageUrl: 'https://example.com/',
      viewport: 'desktop',
      selector: 'p.muted',
      verificationStatus: 'likely',
      observedBehavior: 'Contrast 3.1:1 over background image',
    },
  ];

  const grouped = groupDesignIssues(raw);
  assert.equal(grouped.length, 2);

  const overflow = grouped.find((g) => g.category === 'responsive');
  assert.equal(overflow.occurrenceCount, 3);
  assert.deepEqual(overflow.affectedViewports.sort(), ['mobile', 'small_mobile']);
  assert.deepEqual(overflow.affectedUrls.sort(), ['https://example.com/', 'https://example.com/about']);
  assert.equal(overflow.occurrences.length, 3);
});

test('computeDesignCategoryScores uses 30/30/40 weights, deducts once per unique verified issue, and ignores unverified', () => {
  assert.deepEqual(DESIGN_SCORING_WEIGHTS, {
    responsive: 0.30,
    consistency: 0.30,
    functionality: 0.40,
  });

  const grouped = [
    {
      category: 'responsive',
      severity: 'high',
      verificationStatus: 'verified',
      occurrenceCount: 5,
    },
    {
      category: 'functionality',
      severity: 'critical',
      verificationStatus: 'unverified',
      occurrenceCount: 3,
    },
  ];

  const scores = computeDesignCategoryScores(grouped, true, 0);
  // Only 1 unique high verified responsive issue should be deducted; unverified functionality issue should not deduct.
  assert.ok(scores.responsive < 100 && scores.responsive >= 75);
  assert.equal(scores.consistency, 100);
  assert.equal(scores.functionality, 100);

  const partialScores = computeDesignCategoryScores([], true, 1);
  assert.ok(partialScores.overall <= 95);
});

test('runDesignInspection marks net::ERR_ABORTED as unverified and bg-image contrast as likely', async () => {
  const mockFetch = async (u) => ({
    finalUrl: u,
    statusCode: 200,
    headers: {},
    html: '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Test</title></head><body><main><h1>Hello</h1></main></body></html>',
    responseTimeMs: 10,
    byteLength: 140,
  });

  const mockBrowser = async (url, viewports) => ({
    available: true,
    simulated: true,
    finalUrl: url,
    consoleErrors: [],
    jsExceptions: [],
    failedRequests: [
      { url: 'https://example.com/analytics.js', resourceType: 'script', reason: 'net::ERR_ABORTED', aborted: true },
    ],
    viewports: viewports.map((vp) => ({
      viewport: vp,
      simulated: true,
      screenshotDataUrl: null,
      metrics: {
        viewportWidth: vp.width,
        viewportHeight: vp.height,
        scrollWidth: vp.width,
        scrollHeight: 900,
        hasHorizontalOverflow: false,
        overflowElements: [],
        clippedElements: [],
        oversizedImages: [],
        smallTextElements: [],
        contrastIssues:
          vp.id === 'desktop'
            ? [{ selector: '.hero-sub', color: 'rgb(120,120,120)', backgroundColor: 'rgb(200,200,200)', ratio: 2.8, minRequired: 4.5, hasBgImage: true }]
            : [],
        brokenImages: [],
        suspiciousLinks: [],
        fontFamilies: ['Inter'],
        bodyFontSizes: ['16px'],
        h1FontSizes: ['32px'],
        headingHierarchySkipped: false,
        colors: ['rgb(15, 23, 42)'],
        bgColors: ['rgb(255, 255, 255)'],
        buttonHeights: ['40px'],
        navOverflows: false,
        tabsCount: 0,
        accordionsCount: 0,
        modalsCount: 0,
        searchInputsCount: 0,
        interactiveProbeResults: [],
        unlabeledButtons: [],
      },
    })),
  });

  const report = await runDesignInspection('https://example.com/', {
    selectedUrls: ['https://example.com/'],
    validateUrlImpl: async (u) => ({ parsed: new URL(u), pinnedIp: { address: '93.184.216.34', family: 4 } }),
    fetchRawHtmlImpl: mockFetch,
    checkLinkStatusImpl: async () => ({ url: 'https://example.com/', ok: true, statusCode: 200 }),
    inspectWithBrowserImpl: mockBrowser,
  });

  const abortedIssue = report.issues.find((i) => /aborted/i.test(i.title) || /network request/i.test(i.title));
  assert.ok(abortedIssue, 'Expected network request issue for aborted request');
  assert.equal(abortedIssue.verificationStatus, 'unverified');

  const contrastIssue = report.issues.find((i) => /contrast/i.test(i.title));
  assert.ok(contrastIssue, 'Expected contrast issue');
  assert.equal(contrastIssue.verificationStatus, 'unverified');
  assert.equal(report.counts.uniqueIssues, report.issues.length);
  assert.ok(report.scores?.methodology);
});

test('buildDeterministicDesignFix returns structured V2 fix fields', () => {
  const fix = buildDeterministicDesignFix({
    category: 'responsive',
    title: 'Horizontal page overflow detected',
    selector: '.pricing-grid',
    currentStyle: 'width: 1200px',
    recommendedStyle: 'max-width: 100%; overflow-x: clip;',
    affectedViewports: ['mobile', 'small_mobile'],
  });

  assert.equal(fix.provider, 'local_deterministic');
  assert.ok(fix.rootCause);
  assert.equal(fix.selector, '.pricing-grid');
  assert.ok(fix.currentCode);
  assert.ok(fix.recommendedCode);
  assert.ok(fix.whyItWorks);
  assert.ok(fix.expectedResult);
  assert.ok(fix.breakpoint);
  assert.equal(typeof fix.isExampleCode, 'boolean');
});

test('generateDesignReportPdfBuffer and downloadDesignReportPdfHandler generate valid multi-page branded PDF', async () => {
  // Minimal 1x1 JPEG data URL
  const tinyJpeg =
    'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

  const sampleReport = {
    targetUrl: 'https://example.com/',
    auditedAt: '2027-01-02T12:00:00.000Z',
    inspectionMode: 'browser_simulated_viewports',
    pagesAudited: ['https://example.com/'],
    scores: { overall: 86, responsive: 82, consistency: 88, functionality: 88 },
    counts: { uniqueIssues: 2, totalOccurrences: 3, confirmed: 1, likely: 1, unverified: 0, responsive: 1, consistency: 1, functionality: 0 },
    scoring: { methodology: 'Weighted 30/30/40 unique confirmed deductions' },
    inferredBaseline: {
      primaryFont: 'Inter',
      bodyFontSize: '16px',
      h1FontSize: '36px',
      primaryColors: ['rgb(27, 20, 100)'],
    },
    screenshots: [
      { viewportId: 'desktop', label: 'Desktop (1440x900)', width: 1440, height: 900, dataUrl: tinyJpeg },
    ],
    issues: [
      {
        id: 'iss-1',
        category: 'responsive',
        severity: 'high',
        verificationStatus: 'verified',
        title: 'Horizontal page overflow detected',
        selector: '.hero-card',
        occurrenceCount: 2,
        affectedViewports: ['mobile', 'small_mobile'],
        affectedUrls: ['https://example.com/'],
        observedBehavior: 'Element width exceeds viewport by 42px.',
        expectedBehavior: 'Content fits within viewport width.',
        recommendation: 'Set max-width: 100% and box-sizing: border-box.',
      },
      {
        id: 'iss-2',
        category: 'consistency',
        severity: 'medium',
        verificationStatus: 'likely',
        title: 'Low text contrast over background',
        selector: '.hero-subtitle',
        occurrenceCount: 1,
        affectedViewports: ['desktop'],
        affectedUrls: ['https://example.com/'],
        observedBehavior: 'Measured contrast ratio 3.2:1.',
        expectedBehavior: 'At least 4.5:1 for normal text.',
        recommendation: 'Add a dark scrim overlay behind text.',
      },
    ],
    unavailableChecks: [],
    unverifiedChecks: [],
  };

  const aiFixes = {
    'iss-1': {
      explanation: 'Constrain hero card width to viewport.',
      recommendedCode: '.hero-card { max-width: 100%; box-sizing: border-box; }',
    },
  };

  const pdfBuf = await generateDesignReportPdfBuffer(sampleReport, aiFixes);
  assert.ok(Buffer.isBuffer(pdfBuf));
  assert.equal(pdfBuf.subarray(0, 5).toString('utf8'), '%PDF-');

  const parser = new PDFParse({ data: pdfBuf });
  const parsed = await parser.getText();
  assert.match(parsed.text, /GNANESH AI/i);
  assert.match(parsed.text, /https:\/\/example\.com\//);
  assert.match(parsed.text, /Horizontal page overflow detected/);
  assert.ok(parsed.total >= 2, `Expected multi-page PDF, got ${parsed.total} pages`);

  assert.equal(buildDesignPdfFilename('2027-01-02T12:00:00.000Z'), 'GnaneshAI-Website-Audit-Report-2027-01-02.pdf');

  // Controller HTTP 400 on missing report
  let status400 = 200;
  let body400 = null;
  await downloadDesignReportPdfHandler(
    { body: {} },
    { status(c) { status400 = c; return this; }, json(p) { body400 = p; return this; } },
    (err) => { throw err; }
  );
  assert.equal(status400, 400);
  assert.ok(body400?.error);

  // Controller HTTP 200 on valid report (res.send defaults to 200)
  let status200 = 200;
  const headers200 = {};
  let sentBuf = null;
  await downloadDesignReportPdfHandler(
    { body: { report: sampleReport, aiFixes } },
    {
      status(c) { status200 = c; return this; },
      setHeader(k, v) { headers200[k] = v; },
      send(b) { sentBuf = b; return this; },
    },
    (err) => { throw err; }
  );
  assert.equal(status200, 200);
  assert.equal(headers200['Content-Type'], 'application/pdf');
  assert.match(headers200['Content-Disposition'], /GnaneshAI-Website-Audit-Report-2027-01-02\.pdf/);
  assert.equal(headers200['X-Content-Type-Options'], 'nosniff');
  assert.equal(headers200['Cache-Control'], 'private, no-store');
  assert.ok(Buffer.isBuffer(sentBuf) && sentBuf.subarray(0, 5).toString('utf8') === '%PDF-');
});

test('Multi-page Website Design Auditor computes 8-category weights, page-wise scores, cross-page comparison, design system, and coverage', async () => {
  const totalWeight = Object.values(AUDIT_CATEGORY_WEIGHTS).reduce((s, w) => s + w, 0);
  assert.equal(totalWeight, 100);
  assert.equal(getScoreGrade(92), 'Excellent');
  assert.equal(getScoreGrade(85), 'Very Good');
  assert.equal(getScoreGrade(75), 'Good');
  assert.equal(getScoreGrade(62), 'Needs Improvement');
  assert.equal(getScoreGrade(45), 'Poor');
  assert.equal(getScoreGrade(20), 'Critical');

  const mockFetch = async (u) => ({
    finalUrl: u,
    statusCode: 200,
    headers: {},
    html: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>${u.endsWith('/about') ? 'About Us' : 'Home Page'}</title></head><body><h1>Title</h1></body></html>`,
    responseTimeMs: 10,
    byteLength: 160,
  });

  const mockBrowser = async (url, viewports) => {
    const isAbout = url.endsWith('/about');
    return {
      available: true,
      simulated: true,
      finalUrl: url,
      consoleErrors: [],
      jsExceptions: [],
      failedRequests: [],
      viewports: viewports.map((vp) => ({
        viewport: vp,
        simulated: true,
        screenshotDataUrl: null,
        metrics: {
          viewportWidth: vp.width,
          viewportHeight: vp.height,
          scrollWidth: vp.width,
          scrollHeight: 900,
          hasHorizontalOverflow: false,
          overflowElements: [],
          clippedElements: [],
          oversizedImages: [],
          smallTextElements: [],
          contrastIssues: [],
          brokenImages: [],
          suspiciousLinks: [],
          headingHierarchySkipped: false,
          typography: {
            fontFamilies: ['Inter'],
            bodyFontSize: '16px',
            h1FontSize: isAbout ? '36px' : '48px',
            h2FontSize: '32px',
            h3FontSize: '24px',
            navFontSize: '15px',
            bodyLineHeight: '1.6',
            bodyColorHex: '#0F172A',
            bodyBackgroundHex: '#FFFFFF',
            h1ColorHex: '#1B1464',
          },
          palette: {
            foregroundHexes: ['#1B1464', '#2E3192', '#00D2FF'],
            backgroundHexes: ['#FFFFFF', '#F8FAFC'],
          },
          layout: {
            containerMaxWidth: '1280px',
            containerWidth: 1280,
            sectionCount: 3,
            sections: [{ selector: 'section.hero', heading: 'Hero', height: 420, paddingTop: '64px', paddingBottom: '64px' }],
            cardStyles: [{ selector: '.card', borderRadius: '12px', boxShadow: '0 4px 12px rgba(0,0,0,0.08)' }],
          },
          headerFooter: {
            hasHeader: true,
            headerHeight: isAbout ? 96 : 72,
            headerNavLinks: 5,
            hasFooter: true,
            footerHeight: 220,
            footerColumns: 3,
            hasCopyright: true,
            hasSocialLinks: true,
          },
          buttons: [
            {
              selector: 'button.cta',
              label: 'Get Started',
              fontSize: '15px',
              borderRadius: isAbout ? '4px' : '12px',
              padding: '10px 20px',
              backgroundColor: 'rgb(27, 20, 100)',
              color: 'rgb(255, 255, 255)',
              overflowsViewport: false,
            },
          ],
          forms: [],
          interactiveControls: { emptyHrefLinks: [], interactionProbes: [], unlabeledButtons: [] },
        },
      })),
    };
  };

  const report = await runDesignInspection('https://site.example.com/', {
    selectedUrls: ['https://site.example.com/', 'https://site.example.com/about'],
    discoveredUrls: ['https://site.example.com/', 'https://site.example.com/about', 'https://site.example.com/pricing'],
    validateUrlImpl: async (u) => ({ parsed: new URL(u), pinnedIp: { address: '93.184.216.34', family: 4 } }),
    fetchRawHtmlImpl: mockFetch,
    checkLinkStatusImpl: async () => ({ url: 'https://site.example.com/', ok: true, statusCode: 200 }),
    inspectWithBrowserImpl: mockBrowser,
  });

  assert.equal(report.coverage.totalDiscovered, 3);
  assert.equal(report.coverage.analysedCount, 2);
  assert.equal(report.coverage.notYetAnalysedCount, 1);
  assert.equal(report.coverage.completeCoverage, false);

  assert.equal(report.pageScores.length, 2);
  assert.equal(report.pageScores[0].isHomeReference, true);
  assert.ok(report.scores.categories.typographyConsistency);
  assert.ok(report.crossPageComparison.crossPageScore < 100);
  assert.ok(report.issues.some((i) => /H1 font size is inconsistent with Home Page/i.test(i.title)));
  assert.equal(report.designSystem.colors.primary, '#1B1464');
  assert.equal(report.designSystem.typography.h1, '48px');

  const pdfBuf = await generateDesignReportPdfBuffer(report, {});
  const parsedPdf = await new PDFParse({ data: pdfBuf }).getText();
  assert.match(parsedPdf.text, /Page-Wise Design Scores/i);
  assert.match(parsedPdf.text, /Cross-Page Design Consistency Report/i);
  assert.match(parsedPdf.text, /Unified Website Design System/i);
});

test('Scoring accuracy: clean site scores >= 90 while flawed sites drop in exact categories and overall matches 8-category sum', async () => {
  const mkFetch = async (u) => ({
    finalUrl: u,
    statusCode: 200,
    headers: {},
    html: '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Site</title></head><body><h1>Hi</h1></body></html>',
    responseTimeMs: 8,
    byteLength: 140,
  });

  const mkBrowser = (flawed) => async (url, viewports) => {
    const isAbout = url.endsWith('/about');
    return {
      available: true,
      simulated: true,
      finalUrl: url,
      consoleErrors: [],
      jsExceptions: [],
      failedRequests: [],
      viewports: viewports.map((vp) => ({
        viewport: vp,
        simulated: true,
        screenshotDataUrl: null,
        metrics: {
          viewportWidth: vp.width,
          viewportHeight: vp.height,
          scrollWidth: flawed && vp.id === 'mobile' ? vp.width + 60 : vp.width,
          scrollHeight: 900,
          hasHorizontalOverflow: Boolean(flawed && vp.id === 'mobile'),
          overflowElements: flawed && vp.id === 'mobile' ? [{ selector: '.wide-box', overflowPx: 60, right: vp.width + 60, viewportWidth: vp.width }] : [],
          clippedElements: [],
          oversizedImages: [],
          smallTextElements: [],
          contrastIssues: [],
          brokenImages: [],
          suspiciousLinks: [],
          headingHierarchySkipped: false,
          typography: {
            fontFamilies: [flawed && isAbout ? 'Georgia' : 'Inter'],
            bodyFontSize: flawed && isAbout ? '14px' : '16px',
            h1FontSize: flawed && isAbout ? '32px' : '48px',
            h2FontSize: '32px',
          },
          palette: {
            foregroundHexes: flawed ? ['#111111', '#222222', '#333333', '#444444', '#555555', '#666666', '#777777'] : ['#1B1464', '#0F172A'],
            backgroundHexes: ['#FFFFFF'],
          },
          layout: {
            containerMaxWidth: flawed && isAbout ? '960px' : '1280px',
            sectionCount: 2,
            sections: flawed ? [{ selector: 'section.hero', heading: 'Hero', height: 500, paddingTop: '200px', paddingBottom: '200px' }] : [],
            cardStyles: flawed ? [{ borderRadius: '4px' }, { borderRadius: '12px' }, { borderRadius: '24px' }] : [{ borderRadius: '12px' }],
          },
          headerFooter: {
            hasHeader: true,
            headerHeight: flawed && isAbout ? 110 : 72,
            headerNavLinks: 4,
            hasFooter: !flawed || !isAbout,
            footerHeight: 200,
            footerColumns: 3,
          },
          buttons: [
            {
              selector: 'button.cta',
              label: 'CTA',
              fontSize: '15px',
              borderRadius: flawed && isAbout ? '2px' : '8px',
              backgroundColor: flawed && isAbout ? 'rgb(220, 38, 38)' : 'rgb(27, 20, 100)',
              overflowsViewport: false,
            },
          ],
          forms: [],
          interactiveControls: { emptyHrefLinks: [], interactionProbes: [], unlabeledButtons: [] },
        },
      })),
    };
  };

  const cleanReport = await runDesignInspection('https://clean.example.com/', {
    selectedUrls: ['https://clean.example.com/', 'https://clean.example.com/about'],
    validateUrlImpl: async (u) => ({ parsed: new URL(u), pinnedIp: { address: '93.184.216.34', family: 4 } }),
    fetchRawHtmlImpl: mkFetch,
    checkLinkStatusImpl: async () => ({ url: 'https://clean.example.com/', ok: true, statusCode: 200 }),
    inspectWithBrowserImpl: mkBrowser(false),
  });
  assert.ok(cleanReport.scores.overall >= 90);
  assert.equal(cleanReport.scores.grade, 'Excellent');

  const flawedReport = await runDesignInspection('https://flawed.example.com/', {
    selectedUrls: ['https://flawed.example.com/', 'https://flawed.example.com/about'],
    validateUrlImpl: async (u) => ({ parsed: new URL(u), pinnedIp: { address: '93.184.216.34', family: 4 } }),
    fetchRawHtmlImpl: mkFetch,
    checkLinkStatusImpl: async () => ({ url: 'https://flawed.example.com/', ok: true, statusCode: 200 }),
    inspectWithBrowserImpl: mkBrowser(true),
  });

  assert.ok(flawedReport.scores.overall < cleanReport.scores.overall);
  assert.ok(flawedReport.scores.categories.colorConsistency.score < 100);
  assert.ok(flawedReport.scores.categories.typographyConsistency.score < 100);
  assert.ok(flawedReport.scores.categories.layoutSpacing.score < 100);
  assert.ok(flawedReport.scores.categories.crossPageConsistency.score < 100);
  assert.ok(flawedReport.scores.categories.responsiveDesign.score < 100);
  assert.ok(flawedReport.scores.categories.headerFooterConsistency.score < 100);

  const eightSum = Object.values(flawedReport.scores.categories).reduce((s, c) => s + (c.weightedPoints || 0), 0);
  const expectedOverall = Math.round(eightSum * 0.8 + flawedReport.scores.summary.technicalHealth * 0.2);
  assert.equal(flawedReport.scores.overall, expectedOverall);
});

test('Phase 4: technical issues (favicon 404) reduce technicalHealth without penalizing designQuality, and <=4px H1 variation is allowed', async () => {
  const mkFetch = async (u) => ({
    finalUrl: u,
    statusCode: 200,
    headers: {},
    html: '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Site</title></head><body><h1>Hi</h1></body></html>',
    responseTimeMs: 8,
    byteLength: 140,
  });

  const mkBrowser = async (url, viewports) => {
    const isSub = url.endsWith('/blog');
    return {
      available: true,
      simulated: true,
      finalUrl: url,
      consoleErrors: [],
      jsExceptions: [],
      failedRequests: isSub ? [] : [{ url: 'https://tech.example.com/favicon.ico', status: 404 }],
      viewports: viewports.map((vp) => ({
        viewport: vp,
        simulated: true,
        screenshotDataUrl: null,
        metrics: {
          viewportWidth: vp.width,
          viewportHeight: vp.height,
          scrollWidth: vp.width,
          scrollHeight: 900,
          hasHorizontalOverflow: false,
          overflowElements: [],
          clippedElements: [],
          oversizedImages: [],
          smallTextElements: [],
          contrastIssues: [],
          brokenImages: [],
          suspiciousLinks: [],
          headingHierarchySkipped: false,
          typography: {
            fontFamilies: ['Inter'],
            bodyFontSize: '16px',
            h1FontSize: isSub ? '45px' : '48px',
            h2FontSize: '32px',
          },
          palette: { foregroundHexes: ['#1B1464'], backgroundHexes: ['#FFFFFF'] },
          layout: { containerMaxWidth: '1280px', sectionCount: 2, sections: [], cardStyles: [] },
          headerFooter: { hasHeader: true, headerHeight: 72, hasFooter: true, footerHeight: 180 },
          buttons: [{ selector: 'button.cta', borderRadius: '8px', backgroundColor: 'rgb(27, 20, 100)' }],
          forms: [],
          interactiveControls: { emptyHrefLinks: [], interactionProbes: [], unlabeledButtons: [] },
        },
      })),
    };
  };

  const report = await runDesignInspection('https://tech.example.com/', {
    selectedUrls: ['https://tech.example.com/', 'https://tech.example.com/blog'],
    validateUrlImpl: async (u) => ({ parsed: new URL(u), pinnedIp: { address: '93.184.216.34', family: 4 } }),
    fetchRawHtmlImpl: mkFetch,
    checkLinkStatusImpl: async () => ({ url: 'https://tech.example.com/', ok: true, statusCode: 200 }),
    inspectWithBrowserImpl: mkBrowser,
  });

  assert.equal(report.scores.summary.designQuality, 100);
  assert.equal(report.scores.overall, Math.round(100 * 0.8 + report.scores.summary.technicalHealth * 0.2));
  assert.ok(report.scores.summary.technicalHealth < 100);
  assert.equal(report.counts.technical, 1);
  assert.equal(report.issues.some((i) => /H1 font size is inconsistent/i.test(i.title)), false);
});

test('Full website discovery handles sitemap index + 110 pages without 20-page cap, excludes private routes, and deduplicates', async () => {
  const sm1Urls = Array.from({ length: 60 }, (_, i) => `<url><loc>https://big.example.com/products/item-${i + 1}</loc></url>`).join('');
  const sm2Urls = Array.from({ length: 50 }, (_, i) => `<url><loc>https://big.example.com/blog/post-${i + 1}</loc></url>`).join('');

  const mockFetch = async (u) => {
    if (u.endsWith('/robots.txt')) {
      return { finalUrl: u, statusCode: 200, headers: {}, html: 'User-agent: *\nAllow: /\nSitemap: https://big.example.com/sitemap_index.xml\n' };
    }
    if (u.endsWith('/sitemap_index.xml') || u.endsWith('/sitemap.xml')) {
      return {
        finalUrl: u,
        statusCode: 200,
        headers: {},
        html: '<sitemapindex><sitemap><loc>https://big.example.com/sm1.xml</loc></sitemap><sitemap><loc>https://big.example.com/sm2.xml</loc></sitemap></sitemapindex>',
      };
    }
    if (u.endsWith('/sm1.xml')) {
      return { finalUrl: u, statusCode: 200, headers: {}, html: `<urlset>${sm1Urls}</urlset>` };
    }
    if (u.endsWith('/sm2.xml')) {
      return { finalUrl: u, statusCode: 200, headers: {}, html: `<urlset>${sm2Urls}<url><loc>https://big.example.com/login</loc></url></urlset>` };
    }
    return {
      finalUrl: u,
      statusCode: 200,
      headers: {},
      html: `<html><head><title>Page</title></head><body><a href="/products/item-1?utm_source=test">Dup</a><a href="/nested/guide">Nested</a></body></html>`,
    };
  };

  const discovery = await discoverDesignInspectorPages('https://big.example.com/', {
    maxPages: 500,
    validateUrlImpl: async (u) => ({ parsed: new URL(u), pinnedIp: { address: '93.184.216.34', family: 4 } }),
    fetchRawHtmlImpl: mockFetch,
  });

  assert.ok(discovery.pages.length >= 110, `Expected >= 110 discovered pages, got ${discovery.pages.length}`);
  assert.equal(discovery.excludedCount, 1); // /login excluded
  assert.equal(discovery.pages.some((p) => p.url.includes('/login')), false);
});

test('Batch processing inspects 105+ selected pages without 16-page cap and supports interrupted + resumed audits', async () => {
  const urls = Array.from({ length: 105 }, (_, i) => `https://batch.example.com/p/${i + 1}`);
  const inspectedLog = [];

  const mockFetch = async (u) => {
    if (u.endsWith('/p/50')) return { finalUrl: u, statusCode: 500, headers: {}, html: 'Error' };
    return { finalUrl: u, statusCode: 200, headers: {}, html: '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>P</title></head><body><h1>H</h1></body></html>' };
  };

  const progressEvents = [];
  const report = await runDesignInspection('https://batch.example.com/', {
    selectedUrls: urls,
    discoveredUrls: urls,
    batchSize: 10,
    validateUrlImpl: async (u) => ({ parsed: new URL(u), pinnedIp: { address: '93.184.216.34', family: 4 } }),
    fetchRawHtmlImpl: mockFetch,
    checkLinkStatusImpl: async (u) => ({ url: u, ok: true, statusCode: 200 }),
    inspectWithBrowserImpl: async (u) => {
      inspectedLog.push(u);
      return { available: false, simulated: true, viewports: [], reason: 'Mocked static batch' };
    },
    onProgress: (p) => progressEvents.push(p),
  });

  assert.equal(report.coverage.totalSelected, 105);
  assert.equal(report.coverage.analysedCount, 104);
  assert.equal(report.coverage.failedCount, 1);
  assert.equal(report.coverage.coveragePercent, 99);
  assert.equal(report.coverage.completeCoverage, false);
  assert.ok(progressEvents.some((p) => p.progressPercent > 0 && p.progressPercent < 100));

  // Resume test: seed first 60 pages and verify only remaining pages are inspected
  let batchSnap = null;
  const ac = new AbortController();
  const partialReport = await runDesignInspection('https://batch.example.com/', {
    selectedUrls: urls.slice(0, 20),
    discoveredUrls: urls.slice(0, 20),
    batchSize: 5,
    validateUrlImpl: async (u) => ({ parsed: new URL(u), pinnedIp: { address: '93.184.216.34', family: 4 } }),
    fetchRawHtmlImpl: mockFetch,
    checkLinkStatusImpl: async (u) => ({ url: u, ok: true, statusCode: 200 }),
    inspectWithBrowserImpl: async () => ({ available: false, simulated: true, viewports: [], reason: 'Mock' }),
    onBatchComplete: async (snap) => {
      batchSnap = snap;
      if (snap.auditedPages.length >= 10) ac.abort();
    },
  }, ac.signal);

  assert.equal(partialReport.pages.length, 10);
  const resumedCalls = [];
  const resumedReport = await runDesignInspection('https://batch.example.com/', {
    selectedUrls: urls.slice(0, 20),
    discoveredUrls: urls.slice(0, 20),
    batchSize: 5,
    initialState: batchSnap,
    validateUrlImpl: async (u) => ({ parsed: new URL(u), pinnedIp: { address: '93.184.216.34', family: 4 } }),
    fetchRawHtmlImpl: async (u) => {
      resumedCalls.push(u);
      return mockFetch(u);
    },
    checkLinkStatusImpl: async (u) => ({ url: u, ok: true, statusCode: 200 }),
    inspectWithBrowserImpl: async () => ({ available: false, simulated: true, viewports: [], reason: 'Mock' }),
  });

  assert.equal(resumedCalls.length, 10, 'Resume must skip already-analysed 10 pages');
  assert.equal(resumedReport.pages.length, 20);
});

test('Migration 021 persists Design Audit History with strict user isolation and strips screenshot base64', async () => {
  await initDatabase();
  const migAgain = await runMigration021DesignAuditorHistory();
  assert.equal(migAgain.alreadyApplied, true);

  const idA = `dsn_hist_${Date.now()}_a`;
  await saveDesignAudit({
    id: idA,
    userId: 'user_hist_a',
    targetUrl: 'https://hist.example.com/',
    origin: 'https://hist.example.com',
    domain: 'hist.example.com',
    status: 'completed',
    overallScore: 88,
    designQualityScore: 90,
    accessibilityScore: 85,
    responsiveScore: 92,
    crossPageScore: 84,
    technicalHealthScore: 96,
    grade: 'Very Good',
    discoveredCount: 12,
    selectedCount: 12,
    analysedCount: 12,
    failedCount: 0,
    coveragePercent: 100,
    selectedUrls: ['https://hist.example.com/'],
    discoveredUrls: ['https://hist.example.com/'],
    failedPages: [],
    report: {
      id: idA,
      targetUrl: 'https://hist.example.com/',
      scores: { overall: 88 },
      screenshots: [{ viewportId: 'desktop', dataUrl: 'data:image/jpeg;base64,SECRET_HUGE' }],
      issues: [],
    },
  });

  const listA = await listDesignAudits('user_hist_a', { search: 'hist.example' });
  assert.ok(listA.some((x) => x.id === idA && x.coveragePercent === 100));

  const listB = await listDesignAudits('user_hist_b', { search: 'hist.example' });
  assert.equal(listB.some((x) => x.id === idA), false);

  const loadedA = await getDesignAuditById(idA, 'user_hist_a');
  assert.equal(loadedA.report.screenshots[0].dataUrl, undefined);
  assert.equal(loadedA.report.screenshots[0].omittedFromHistory, true);

  const loadedB = await getDesignAuditById(idA, 'user_hist_b');
  assert.equal(loadedB, null);

  assert.equal(await deleteDesignAudit(idA, 'user_hist_b'), false);
  assert.equal(await deleteDesignAudit(idA, 'user_hist_a'), true);
});

test('Universal WCAG colour engine & CMS tech stack detection work across any brand/technology', () => {
  const fix = computeAccessibleHexPair('#F69320', '#FFFFFF', 4.5);
  assert.equal(fix.currentFgHex, '#F69320');
  assert.equal(fix.currentBgHex, '#FFFFFF');
  assert.ok(fix.currentRatio < 4.5);
  assert.ok(fix.newRatio >= 4.5, `Expected newRatio >= 4.5, got ${fix.newRatio}`);
  assert.match(fix.recommendedFgHex, /^#[0-9A-F]{6}$/);

  const wp = detectWebsiteTechStack('<link rel="stylesheet" href="/wp-content/plugins/elementor/css/main.css">');
  assert.equal(wp.primaryCms, 'WordPress');
  assert.ok(wp.frameworks.includes('Elementor'));
  assert.match(wp.implementationGuide, /Elementor|Additional CSS/i);

  const next = detectWebsiteTechStack('<div id="__next"><div class="flex items-center px-4"></div></div>');
  assert.equal(next.primaryCms, 'Next.js / React');
  assert.ok(next.frameworks.includes('Tailwind CSS'));
});

test('Controlled local HTTP websites with 20, 50, and 120 pages discover and audit all eligible pages without truncation', async () => {
  for (const totalPages of [20, 50, 120]) {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const port = server.address().port;
      if (urlPath === '/robots.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end(`User-agent: *\nAllow: /\nSitemap: http://127.0.0.1:${port}/sitemap_index.xml\n`);
      }
      if (urlPath === '/sitemap_index.xml' || urlPath === '/sitemap.xml') {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        return res.end(
          `<sitemapindex><sitemap><loc>http://127.0.0.1:${port}/sm-a.xml</loc></sitemap><sitemap><loc>http://127.0.0.1:${port}/sm-b.xml</loc></sitemap></sitemapindex>`
        );
      }
      if (urlPath === '/sm-a.xml' || urlPath === '/sm-b.xml') {
        const half = Math.floor(totalPages / 2);
        const start = urlPath === '/sm-a.xml' ? 1 : half + 1;
        const end = urlPath === '/sm-a.xml' ? half : totalPages;
        const locs = [];
        for (let i = start; i <= end; i += 1) {
          locs.push(`<url><loc>http://127.0.0.1:${port}/page-${i}</loc></url>`);
        }
        if (urlPath === '/sm-b.xml') locs.push(`<url><loc>http://127.0.0.1:${port}/login</loc></url>`);
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        return res.end(`<urlset>${locs.join('')}</urlset>`);
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Page ${urlPath}</title></head><body><h1>Page ${urlPath}</h1></body></html>`);
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}/`;
    const localValidate = async (u) => ({ parsed: new URL(u), pinnedIp: { address: '127.0.0.1', family: 4 } });
    const localFetch = async (u) => {
      const r = await fetch(u);
      const html = await r.text();
      return { finalUrl: r.url, statusCode: r.status, headers: {}, html, responseTimeMs: 2, byteLength: html.length };
    };

    try {
      const disc = await discoverDesignInspectorPages(baseUrl, {
        maxPages: 500,
        validateUrlImpl: localValidate,
        fetchRawHtmlImpl: localFetch,
      });
      // Entry "/" + totalPages (/page-1 .. /page-N), /login excluded
      assert.equal(disc.excludedCount, 1);
      assert.equal(disc.pages.length, totalPages + 1);

      const selectedUrls = disc.pages.map((p) => p.url);
      const report = await runDesignInspection(baseUrl, {
        selectedUrls,
        discoveredUrls: selectedUrls,
        batchSize: 10,
        validateUrlImpl: localValidate,
        fetchRawHtmlImpl: localFetch,
        checkLinkStatusImpl: async (u) => ({ url: u, ok: true, statusCode: 200 }),
        inspectWithBrowserImpl: async () => ({ available: false, simulated: true, viewports: [], reason: 'Mocked for speed' }),
      });
      assert.equal(report.coverage.totalSelected, totalPages + 1);
      assert.equal(report.coverage.analysedCount, totalPages + 1);
      assert.equal(report.coverage.coveragePercent, 100);
      assert.equal(report.coverage.completeCoverage, true);
    } finally {
      server.close();
    }
  }
});

test('captureDesignPageScreenshots captures Desktop (1440x900), Tablet (768x1024), Mobile (390x844) keyed to exact page URL', async () => {
  const res = await captureDesignPageScreenshots('https://example.com/about/', null, {
    validateUrlImpl: async (u) => ({ parsed: new URL(u), address: '93.184.216.34' }),
    inspectWithBrowserImpl: async (url, viewports, _sig, opts) => {
      assert.equal(opts.captureOnly, true);
      assert.deepEqual(
        viewports.map((v) => `${v.id}:${v.width}x${v.height}`),
        ['desktop:1440x900', 'tablet:768x1024', 'mobile:390x844']
      );
      return {
        available: true,
        simulated: true,
        finalUrl: url,
        viewports: viewports.map((vp) => ({
          viewport: vp,
          metrics: null,
          screenshotDataUrl: `data:image/jpeg;base64,ABOUT_${vp.id.toUpperCase()}`,
          simulated: true,
        })),
      };
    },
  });

  assert.equal(res.available, true);
  assert.equal(res.normalizedUrl, normalizeInspectorPageUrl('https://example.com/about/'));
  assert.equal(res.screenshots.length, 3);
  assert.equal(res.screenshots[0].viewportId, 'desktop');
  assert.equal(res.screenshots[0].dataUrl, 'data:image/jpeg;base64,ABOUT_DESKTOP');
  assert.equal(res.screenshots[1].viewportId, 'tablet');
  assert.equal(res.screenshots[2].viewportId, 'mobile');
});

test('captureDesignPageScreenshots returns unavailable cleanly when browser rendering is disabled/fails', async () => {
  const res = await captureDesignPageScreenshots('https://example.com/contact/', null, {
    validateUrlImpl: async (u) => ({ parsed: new URL(u), address: '93.184.216.34' }),
    inspectWithBrowserImpl: async () => ({
      available: false,
      simulated: true,
      viewports: [],
      reason: 'Headless Chrome binary not available on this host.',
    }),
  });

  assert.equal(res.available, false);
  assert.equal(res.screenshots.length, 0);
  assert.match(res.reason, /Headless Chrome/i);
});

test('Controlled local HTTP websites with 150 and 200 pages reconcile full discovery, batch interrupt/resume, DB persistence, and PDF output', async () => {
  await initDatabase();
  await runMigration021DesignAuditorHistory();

  for (const totalPages of [150, 200]) {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const port = server.address().port;
      if (urlPath === '/robots.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end(`User-agent: *\nAllow: /\nDisallow: /private-area\nSitemap: http://127.0.0.1:${port}/sitemap_index.xml\n`);
      }
      if (urlPath === '/sitemap_index.xml' || urlPath === '/sitemap.xml') {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        return res.end(
          `<sitemapindex><sitemap><loc>http://127.0.0.1:${port}/sm-1.xml</loc></sitemap><sitemap><loc>http://127.0.0.1:${port}/sm-2.xml</loc></sitemap><sitemap><loc>http://127.0.0.1:${port}/sm-3.xml</loc></sitemap></sitemapindex>`
        );
      }
      if (urlPath === '/sm-1.xml' || urlPath === '/sm-2.xml' || urlPath === '/sm-3.xml') {
        const third = Math.floor(totalPages / 3);
        const start = urlPath === '/sm-1.xml' ? 1 : urlPath === '/sm-2.xml' ? third + 1 : third * 2 + 1;
        const end = urlPath === '/sm-1.xml' ? third : urlPath === '/sm-2.xml' ? third * 2 : totalPages;
        const locs = [];
        for (let i = start; i <= end; i += 1) {
          locs.push(`<url><loc>http://127.0.0.1:${port}/packages/tour-${i}/</loc></url>`);
        }
        if (urlPath === '/sm-3.xml') {
          locs.push(`<url><loc>http://127.0.0.1:${port}/login</loc></url>`);
          locs.push(`<url><loc>http://127.0.0.1:${port}/private-area/panel</loc></url>`);
        }
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        return res.end(`<urlset>${locs.join('')}</urlset>`);
      }
      if (urlPath === '/packages/tour-5/') {
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<h1>Server Error</h1>');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tour ${urlPath}</title></head><body><h1>${urlPath}</h1></body></html>`);
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}/`;
    const localValidate = async (u) => ({ parsed: new URL(u), pinnedIp: { address: '127.0.0.1', family: 4 } });
    const localFetch = async (u) => {
      const r = await fetch(u);
      const html = await r.text();
      return { finalUrl: r.url, statusCode: r.status, headers: {}, html, responseTimeMs: 1, byteLength: html.length };
    };

    try {
      // 1. Even with a tight 250ms HTML-prefetch deadline, all eligible sitemap URLs must be flushed (never dropped at ~90)
      const disc = await discoverDesignInspectorPages(baseUrl, {
        maxPages: 500,
        deadlineMs: totalPages === 150 ? 250 : 10000,
        validateUrlImpl: localValidate,
        fetchRawHtmlImpl: localFetch,
      });
      assert.equal(disc.excludedCount >= 2, true);
      assert.equal(disc.exclusionSummary.sensitive_or_auth_path >= 1, true);
      assert.equal(disc.exclusionSummary.robots_disallowed >= 1, true);
      assert.equal(disc.pages.length >= totalPages, true);

      const selectedUrls = disc.pages.map((p) => p.url);

      // 2. Simulate an interrupted batch on 150-page run, then resume to completion
      const ac = new AbortController();
      let interruptedSnapshot = null;
      const partialReport = await runDesignInspection(
        baseUrl,
        {
          selectedUrls,
          discoveredUrls: selectedUrls,
          excludedCount: disc.excludedCount,
          batchSize: 10,
          validateUrlImpl: localValidate,
          fetchRawHtmlImpl: localFetch,
          checkLinkStatusImpl: async (u) => ({ url: u, ok: true, statusCode: 200 }),
          inspectWithBrowserImpl: async () => ({ available: false, simulated: true, viewports: [], reason: 'Mocked' }),
          onBatchComplete: async (snap) => {
            interruptedSnapshot = snap;
            if (snap.auditedPages.length >= 40) ac.abort();
          },
        },
        ac.signal
      );

      assert.equal(partialReport.reconciliation.reconciled, true);
      assert.equal(partialReport.reconciliation.pendingCount > 0, true);
      assert.equal(
        partialReport.reconciliation.analysedCount +
          partialReport.reconciliation.failedCount +
          partialReport.reconciliation.pendingCount,
        partialReport.reconciliation.acceptedSelectedCount
      );
      assert.equal(partialReport.coverage.completeCoverage, false);

      // 3. Resume remaining pages using interruptedSnapshot
      const resumedReport = await runDesignInspection(baseUrl, {
        selectedUrls,
        discoveredUrls: selectedUrls,
        excludedCount: disc.excludedCount,
        initialState: interruptedSnapshot,
        batchSize: 10,
        validateUrlImpl: localValidate,
        fetchRawHtmlImpl: localFetch,
        checkLinkStatusImpl: async (u) => ({ url: u, ok: true, statusCode: 200 }),
        inspectWithBrowserImpl: async () => ({ available: false, simulated: true, viewports: [], reason: 'Mocked' }),
      });

      assert.equal(resumedReport.reconciliation.reconciled, true);
      assert.equal(resumedReport.reconciliation.pendingCount, 0);
      assert.equal(
        resumedReport.reconciliation.analysedCount + resumedReport.reconciliation.failedCount,
        selectedUrls.length
      );
      assert.equal(resumedReport.pages.length >= totalPages - 1, true);

      // 4. Verify DB persistence preserves full page list & reconciliation
      const auditId = `design_reconcile_${totalPages}_${Date.now()}`;
      await saveDesignAudit({
        id: auditId,
        userId: 'user-reconcile-test',
        targetUrl: baseUrl,
        origin: `http://127.0.0.1:${port}`,
        domain: '127.0.0.1',
        status: 'partial',
        inspectionMode: resumedReport.inspectionMode,
        overallScore: resumedReport.scores?.overall ?? null,
        grade: resumedReport.scores?.grade ?? null,
        discoveredCount: resumedReport.coverage.totalDiscovered,
        selectedCount: resumedReport.coverage.totalSelected,
        analysedCount: resumedReport.coverage.analysedCount,
        failedCount: resumedReport.coverage.failedCount,
        coveragePercent: resumedReport.coverage.coveragePercent,
        selectedUrls,
        discoveredUrls: selectedUrls,
        failedPages: resumedReport.failedPages,
        excludedCount: disc.excludedCount,
        report: resumedReport,
      });
      const loaded = await getDesignAuditById(auditId, 'user-reconcile-test');
      assert.equal(loaded.selectedCount, selectedUrls.length);
      assert.equal(loaded.report.pages.length, resumedReport.pages.length);

      // 5. Verify PDF generation includes pages beyond 100 (e.g., tour-150 / tour-200)
      const pdfBuf = await generateDesignReportPdfBuffer(resumedReport, {});
      assert.equal(Buffer.isBuffer(pdfBuf), true);
      const parsedPdf = await new PDFParse({ data: pdfBuf }).getText();
      assert.match(parsedPdf.text, /Page Pipeline Reconciliation/);
      assert.match(parsedPdf.text, new RegExp(`tour-${totalPages}`));
    } finally {
      server.close();
    }
  }
});

test('runDesignInspection deduplicates shared link checks across pages and supports Single Page mode', async () => {
  const linkCallCounts = new Map();
  const sharedHtml = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Test</title></head><body>
    <nav><a href="/about/">About</a><a href="/services/">Services</a><a href="/contact/">Contact</a></nav>
    <h1>Hello</h1>
  </body></html>`;

  const validateUrlImpl = async (u) => ({ parsed: new URL(u), pinnedIp: { address: '93.184.216.34', family: 4 } });
  const fetchRawHtmlImpl = async (u) => ({
    finalUrl: u,
    statusCode: 200,
    headers: {},
    html: sharedHtml,
    responseTimeMs: 5,
    byteLength: sharedHtml.length,
  });
  const checkLinkStatusImpl = async (u) => {
    linkCallCounts.set(u, (linkCallCounts.get(u) || 0) + 1);
    return { url: u, ok: true, statusCode: 200 };
  };
  const inspectWithBrowserImpl = async () => ({ available: false, simulated: true, viewports: [], reason: 'Mocked' });

  // Single Page Audit: inspects only 1 URL
  const singleReport = await runDesignInspection('https://example.com/', {
    selectedUrls: ['https://example.com/'],
    validateUrlImpl,
    fetchRawHtmlImpl,
    checkLinkStatusImpl,
    inspectWithBrowserImpl,
  });
  assert.equal(singleReport.coverage.totalSelected, 1);
  assert.equal(singleReport.coverage.analysedCount, 1);

  // Multi-page audit: shared nav links (/about/, /services/, /contact/) across 8 pages are each checked only ONCE
  linkCallCounts.clear();
  const eightPages = Array.from({ length: 8 }, (_, i) => `https://example.com/p-${i + 1}/`);
  const multiReport = await runDesignInspection('https://example.com/', {
    selectedUrls: eightPages,
    discoveredUrls: eightPages,
    validateUrlImpl,
    fetchRawHtmlImpl,
    checkLinkStatusImpl,
    inspectWithBrowserImpl,
  });
  assert.equal(multiReport.coverage.analysedCount, 8);
  assert.equal(linkCallCounts.get('https://example.com/about'), 1);
  assert.equal(linkCallCounts.get('https://example.com/services'), 1);
  assert.equal(linkCallCounts.get('https://example.com/contact'), 1);

  // Quick Main Pages Audit: verify 1, 2, 3, 4, and 5 exact selected & analysed counts
  const quickPool = [
    'https://example.com/',
    'https://example.com/about/',
    'https://example.com/services/',
    'https://example.com/contact/',
    'https://example.com/pricing/',
    'https://example.com/blog/',
  ];
  for (const count of [1, 2, 3, 4, 5]) {
    const selected = quickPool.slice(0, count);
    const qReport = await runDesignInspection('https://example.com/', {
      auditMode: 'quick',
      maxAllowedPages: count,
      selectedUrls: selected,
      discoveredUrls: selected,
      validateUrlImpl,
      fetchRawHtmlImpl,
      checkLinkStatusImpl,
      inspectWithBrowserImpl,
    });
    assert.equal(qReport.auditMode, 'quick');
    assert.equal(qReport.coverage.totalSelected, count);
    assert.equal(qReport.coverage.analysedCount, count);
    assert.equal(qReport.pages.length, count);
    assert.equal(qReport.pageScores.length, count);
    assert.equal(qReport.coverage.completeCoverage, true);
  }
});

test('Performance & Speed module measures CWV thresholds, Desktop vs Mobile, resource bottlenecks, and never fabricates INP', async () => {
  assert.deepEqual(normalizePerformanceSettings({ device: 'mobile', loadType: 'both', testRuns: 3, networkProfile: 'slow4g' }), {
    device: 'mobile',
    loadType: 'both',
    testRuns: 3,
    networkProfile: 'slow4g',
  });
  assert.equal(evaluateMetricStatus('lcpMs', 2100), 'good');
  assert.equal(evaluateMetricStatus('lcpMs', 3200), 'needs_improvement');
  assert.equal(evaluateMetricStatus('lcpMs', 4500), 'poor');
  assert.equal(evaluateMetricStatus('inpMs', null), 'not_measured');

  const resAnalysis = analyzePageResources('https://example.com/', {
    ttfbMs: 950,
    domAssets: { imagesMissingDimensions: 3 },
    resources: [
      { name: 'https://example.com/hero.jpg', initiatorType: 'img', transferSize: 420 * 1024, duration: 600 },
      { name: 'https://example.com/app.js', initiatorType: 'script', transferSize: 220 * 1024, duration: 400, cacheControlObserved: true, hasLongCache: false },
      { name: 'https://example.com/style.css', initiatorType: 'link', transferSize: 40 * 1024, duration: 300, renderBlockingStatus: 'blocking' },
    ],
  });
  assert.ok(resAnalysis.bottlenecks.some((b) => b.type === 'large_image'));
  assert.ok(resAnalysis.bottlenecks.some((b) => b.type === 'large_js_bundle'));
  assert.ok(resAnalysis.bottlenecks.some((b) => b.type === 'render_blocking_css'));
  assert.ok(resAnalysis.bottlenecks.some((b) => b.type === 'images_missing_dimensions'));
  assert.ok(resAnalysis.bottlenecks.some((b) => b.type === 'slow_server_response'));
  assert.ok(resAnalysis.bottlenecks.some((b) => b.type === 'missing_caching'));

  const perfReport = buildWebsitePerformanceReport([
    {
      url: 'https://example.com/',
      pageName: 'Home',
      measured: true,
      failed: false,
      desktop: { loadTimeMs: 1400, lcpMs: 1800, fcpMs: 900, ttfbMs: 250, domContentLoadedMs: 800, cls: 0.04, inpMs: null },
      mobile: { loadTimeMs: 2800, lcpMs: 3100, fcpMs: 1500, ttfbMs: 300, domContentLoadedMs: 1400, cls: 0.08, inpMs: null },
      repeatLoad: { loadTimeMs: 650, lcpMs: 900, fcpMs: 450, ttfbMs: 120, domContentLoadedMs: 400, cls: 0.02, inpMs: null },
      resourceAnalysis: resAnalysis,
    },
    {
      url: 'https://example.com/broken/',
      pageName: 'Broken',
      measured: false,
      failed: true,
      error: 'HTTP 500 error loading page.',
    },
    {
      url: 'https://example.com/static/',
      pageName: 'Static',
      measured: false,
      failed: false,
      reason: 'Headless Chrome unavailable',
    },
  ]);

  assert.equal(perfReport.available, true);
  assert.equal(perfReport.summary.pagesMeasured, 1);
  assert.equal(perfReport.summary.pagesFailed, 1);
  assert.equal(perfReport.summary.pagesNotMeasured, 1);
  assert.equal(perfReport.summary.avgInpMs, null);
  assert.equal(perfReport.summary.statuses.inp, 'not_measured');
  assert.equal(perfReport.desktopVsMobile.loadTimeDiffMs, 1400);

  // Full runDesignInspection integration + PDF export
  const report = await runDesignInspection('https://example.com/', {
    selectedUrls: ['https://example.com/'],
    performanceSettings: { device: 'both', loadType: 'both', testRuns: 3, networkProfile: 'slow4g' },
    validateUrlImpl: async (u) => ({ parsed: new URL(u), pinnedIp: { address: '93.184.216.34', family: 4 } }),
    fetchRawHtmlImpl: async (u) => ({
      finalUrl: u,
      statusCode: 200,
      headers: {},
      html: '<html><head><title>Home</title></head><body><h1>Hi</h1></body></html>',
      responseTimeMs: 10,
      byteLength: 70,
    }),
    checkLinkStatusImpl: async (u) => ({ url: u, ok: true, statusCode: 200 }),
    inspectWithBrowserImpl: async (_url, viewports) => ({
      available: true,
      simulated: true,
      viewports: viewports.map((vp) => ({
        viewport: vp,
        metrics: { title: 'Home', bodyFont: 'Inter', bodySize: '16px', h1Size: '36px' },
        screenshotDataUrl: null,
      })),
      consoleErrors: [],
      jsExceptions: [],
      failedRequests: [],
      performance: {
        desktop: { loadTimeMs: 1500, lcpMs: 1900, fcpMs: 950, ttfbMs: 220, domContentLoadedMs: 850, cls: 0.03, inpMs: null, resources: [], domAssets: { imagesMissingDimensions: 0 } },
        mobile: { loadTimeMs: 2600, lcpMs: 2900, fcpMs: 1400, ttfbMs: 260, domContentLoadedMs: 1300, cls: 0.05, inpMs: null, resources: [], domAssets: { imagesMissingDimensions: 0 } },
        repeatLoad: { loadTimeMs: 700, lcpMs: 1000, fcpMs: 500, ttfbMs: 110, domContentLoadedMs: 420, cls: 0.01, inpMs: null },
      },
    }),
  });

  assert.equal(report.performance.available, true);
  assert.equal(report.performance.settings.testRuns, 3);
  assert.equal(report.performance.settings.networkProfile, 'slow4g');
  assert.equal(report.pageScores[0].performance.loadTimeMs, 1500);

  const pdfBuf = await generateDesignReportPdfBuffer(report, {});
  const parsedPdf = await new PDFParse({ data: pdfBuf }).getText();
  assert.match(parsedPdf.text, /Performance & Speed Analysis/);

  // Accuracy Audit: Grouped Render-Blocking CSS, Exact Image Dimensions, and Desktop vs Mobile Comparability
  const groupedRes = analyzePageResources('https://example.com/about/', {
    ttfbMs: 200,
    domAssets: {
      imagesMissingDimensions: 2,
      missingDimensionImages: [
        { src: 'https://example.com/wp-content/uploads/team.jpg', naturalWidth: 800, naturalHeight: 533, renderedWidth: 400, renderedHeight: 266 },
        { src: 'https://example.com/wp-content/uploads/badge.png', naturalWidth: 200, naturalHeight: 200, renderedWidth: 100, renderedHeight: 100 },
      ],
    },
    resources: [
      { name: 'https://example.com/wp-content/plugins/elementor/assets/css/frontend.min.css', initiatorType: 'link', transferSize: 45 * 1024, duration: 220, renderBlockingStatus: 'blocking' },
      { name: 'https://example.com/wp-content/plugins/elementor/assets/css/widget-nav.min.css', initiatorType: 'link', transferSize: 18 * 1024, duration: 190, renderBlockingStatus: 'blocking' },
      { name: 'https://example.com/wp-content/plugins/elementor/assets/css/widget-icon.min.css', initiatorType: 'link', transferSize: 12 * 1024, duration: 160, renderBlockingStatus: 'blocking' },
      { name: 'https://example.com/wp-content/themes/hello/non-blocking.css', initiatorType: 'link', transferSize: 10 * 1024, duration: 90, renderBlockingStatus: 'non-blocking' },
    ],
  });
  const cssBottlenecks = groupedRes.bottlenecks.filter((b) => b.type === 'render_blocking_css');
  assert.equal(cssBottlenecks.length, 1); // 3 Elementor CSS files grouped into 1 finding; non-blocking excluded
  assert.equal(cssBottlenecks[0].resourceCount, 3);
  assert.equal(cssBottlenecks[0].totalTransferKb, 75);
  assert.equal(cssBottlenecks[0].affectedResources.length, 3);

  const imgDimRec = groupedRes.recommendations.find((r) => r.category === 'images_missing_dimensions');
  assert.match(imgDimRec.solution, /team\.jpg/);
  assert.match(imgDimRec.codeExample, /width="800" height="533"/);

  // Incompatible cache/network conditions must NOT show misleading Desktop vs Mobile diff
  const mismatchedPerf = buildWebsitePerformanceReport([
    {
      url: 'https://example.com/',
      pageName: 'Home',
      measured: true,
      failed: false,
      desktop: { loadTimeMs: 1310, lcpMs: 1020, fcpMs: 600, ttfbMs: 200, domContentLoadedMs: 700, cls: 0.02, inpMs: null, measurementMeta: { cacheState: 'cold_uncached', networkProfile: 'normal' } },
      mobile: { loadTimeMs: 610, lcpMs: 556, fcpMs: 320, ttfbMs: 110, domContentLoadedMs: 400, cls: 0.01, inpMs: null, measurementMeta: { cacheState: 'repeat_cached', networkProfile: 'normal' } },
    },
  ]);
  assert.equal(mismatchedPerf.desktopVsMobile.comparable, false);
  assert.equal(mismatchedPerf.desktopVsMobile.loadTimeDiffMs, null);
  assert.match(mismatchedPerf.desktopVsMobile.comparabilityNote, /Not directly comparable/i);
});

test('Audit accuracy refinement: valid CSS snippets, desktop nav match, unverified gradient contrast, and domain count reconciliation', async () => {
  assert.equal(isValidCssDeclarationBlock('display: flex; flex-wrap: wrap; (or collapsible mobile drawer)'), false);
  assert.equal(isValidCssDeclarationBlock('Consolidate onto primary tokens'), false);
  assert.equal(isValidCssDeclarationBlock('max-width: 100%; box-sizing: border-box; flex-wrap: wrap;'), true);

  // Empty resource URLs ignored; unknown size stored as null instead of 0
  const resWithUnknownSize = analyzePageResources('https://example.com/', {
    ttfbMs: 120,
    resources: [
      { name: '', initiatorType: 'link', transferSize: 0, duration: 0, renderBlockingStatus: 'blocking' },
      { name: 'https://cdn.example.net/ext.css', initiatorType: 'link', transferSize: 0, duration: 0, renderBlockingStatus: 'blocking' },
    ],
  });
  const extCss = resWithUnknownSize.bottlenecks.find((b) => b.type === 'render_blocking_css');
  assert.equal(extCss.affectedResources.length, 1);
  assert.equal(extCss.affectedResources[0].url, 'https://cdn.example.net/ext.css');
  assert.equal(extCss.affectedResources[0].transferKb, null);

  // Desktop nav overflow & unresolvable 1:1 gradient contrast
  const report = await runDesignInspection('https://example.com/', {
    selectedUrls: ['https://example.com/'],
    validateUrlImpl: async (u) => ({ parsed: new URL(u), pinnedIp: { address: '93.184.216.34', family: 4 } }),
    fetchRawHtmlImpl: async (u) => ({
      finalUrl: u,
      statusCode: 200,
      headers: {},
      html: '<html><head><title>Home</title></head><body><h1>Hi</h1></body></html>',
      responseTimeMs: 10,
      byteLength: 70,
    }),
    checkLinkStatusImpl: async (u) => ({ url: u, ok: true, statusCode: 200 }),
    inspectWithBrowserImpl: async (_url, viewports) => ({
      available: true,
      simulated: true,
      viewports: viewports.map((vp) => ({
        viewport: vp,
        metrics: {
          title: 'Home',
          bodyFont: 'Inter',
          bodySize: '16px',
          h1Size: '36px',
          interactiveControls: { navOverflows: vp.id === 'desktop', unlabelledButtons: [] },
          contrastIssues:
            vp.id === 'desktop'
              ? [{ selector: '.hero-title', ratio: 1, minRequired: 4.5, color: 'rgb(255, 255, 255)', backgroundColor: 'rgb(255, 255, 255)', hasBgImage: true, bgResolved: false }]
              : [],
        },
        screenshotDataUrl: null,
      })),
      consoleErrors: [],
      jsExceptions: [],
      failedRequests: [],
    }),
  });

  const navIssue = report.issues.find((i) => i.causeKey === 'nav_overflow_desktop');
  assert.ok(navIssue);
  assert.doesNotMatch(navIssue.cssSnippet, /\(or collapsible mobile drawer\)/i);
  assert.doesNotMatch(navIssue.cssSnippet, /@media \(max-width: 767px\)/);

  const contrastIssue = report.issues.find((i) => /contrast/i.test(i.title));
  assert.ok(contrastIssue);
  assert.equal(contrastIssue.verificationStatus, 'unverified');
  assert.equal(contrastIssue.cssSnippet, null);

  assert.equal(report.counts.reconciledDomains, true);
  assert.equal(
    report.counts.byDomain.design +
      report.counts.byDomain.accessibility +
      report.counts.byDomain.responsive +
      report.counts.byDomain.technical,
    report.counts.total
  );
  assert.match(report.pageScores[0].scoreFormula, /Per-Page Issue-Impact Score/);
});

test('Performance data integrity: Grandtour vs Astra, third-party cache suppression, partial measurement status, and independent FCP/LCP', () => {
  const analysis = analyzePageResources('https://ocean6holidays.com/', {
    ttfbMs: 220,
    resources: [
      {
        name: 'https://ocean6holidays.com/wp-content/themes/grandtour/style.css',
        initiatorType: 'link',
        transferSize: 42 * 1024,
        duration: 180,
        renderBlockingStatus: 'blocking',
        cacheControlObserved: true,
        hasLongCache: false,
      },
      {
        name: 'https://www.google.com/recaptcha/api.js',
        initiatorType: 'script',
        transferSize: 0,
        duration: 120,
        cacheControlObserved: true,
        cacheControl: 'private, max-age=300',
        hasLongCache: false,
      },
    ],
  });

  const themeRec = analysis.recommendations.find((r) => r.rootCauseKey === 'WordPress Theme Stylesheets');
  assert.ok(themeRec);
  assert.match(themeRec.solution, /Grandtour WordPress theme/i);
  assert.doesNotMatch(themeRec.solution, /Astra/i);

  // Third-party reCAPTCHA MUST NOT get immutable server Cache-Control recommendation
  const firstPartyCache = analysis.bottlenecks.filter((b) => b.type === 'missing_caching');
  assert.equal(firstPartyCache.length, 1);
  assert.equal(firstPartyCache[0].resourceUrl, 'https://ocean6holidays.com/wp-content/themes/grandtour/style.css');

  const thirdPartyCache = analysis.bottlenecks.filter((b) => b.type === 'third_party_caching');
  assert.equal(thirdPartyCache.length, 1);
  assert.equal(thirdPartyCache[0].resourceUrl, 'https://www.google.com/recaptcha/api.js');
  assert.doesNotMatch(thirdPartyCache[0].recommendation, /Cache-Control: public, max-age=31536000, immutable/);

  // Partial measurement status when loadTimeMs is null while FCP/LCP are independent
  const partialReport = buildWebsitePerformanceReport([
    {
      url: 'https://ocean6holidays.com/',
      pageName: 'Home',
      measured: true,
      failed: false,
      desktop: { loadTimeMs: null, lcpMs: 3200, fcpMs: 1450, ttfbMs: 220, domContentLoadedMs: 1800, cls: 0.04, inpMs: null },
      mobile: null,
      resourceAnalysis: analysis,
    },
  ]);

  assert.equal(partialReport.summary.pagesMeasured, 0);
  assert.equal(partialReport.summary.pagesPartial, 1);
  assert.equal(partialReport.pages[0].measurementStatus, 'partial');
  assert.equal(partialReport.summary.avgFcpMs, 1450);
  assert.equal(partialReport.summary.avgLcpMs, 3200);

  // Reproduce exact Ocean6 float sum (2.4 + 2.8 => 5.2 KB, not 5.199999999999999 KB)
  // and partial aggregation where Mobile LCP/FCP are present while Desktop LCP/FCP are null
  const floatAnalysis = analyzePageResources('https://ocean6holidays.com/', {
    ttfbMs: 67,
    resources: [
      { name: 'https://ocean6holidays.com/wp-content/uploads/font-awesome/v6.7.2/css/svg-with-js.css', initiatorType: 'link', transferSize: 2458, duration: 124, renderBlockingStatus: 'blocking' },
      { name: 'https://ocean6holidays.com/wp-includes/js/mediaelement/mediaelementplayer-legacy.min.css', initiatorType: 'link', transferSize: 2867, duration: 182, renderBlockingStatus: 'blocking' },
    ],
  });
  const appCssGroup = floatAnalysis.bottlenecks.find((b) => b.type === 'render_blocking_css');
  assert.equal(appCssGroup.totalTransferKb, 5.2);
  assert.doesNotMatch(appCssGroup.measured, /5\.199999/);

  const mobileOnlyLcpReport = buildWebsitePerformanceReport([
    {
      url: 'https://ocean6holidays.com/',
      pageName: 'Home',
      measured: true,
      failed: false,
      desktop: { loadTimeMs: null, lcpMs: null, fcpMs: null, ttfbMs: 67, domContentLoadedMs: null, cls: 0, inpMs: null },
      mobile: { loadTimeMs: null, lcpMs: 3260, fcpMs: 3120, ttfbMs: 64, domContentLoadedMs: null, cls: 0, inpMs: null },
      resourceAnalysis: floatAnalysis,
    },
  ]);
  assert.equal(mobileOnlyLcpReport.pages[0].measurementStatus, 'partial');
  assert.equal(mobileOnlyLcpReport.desktopSummary.lcpMs, null);
  assert.equal(mobileOnlyLcpReport.mobileSummary.lcpMs, 3260);
  assert.equal(mobileOnlyLcpReport.summary.avgLcpMs, 3260);
  assert.equal(mobileOnlyLcpReport.summary.avgFcpMs, 3120);
  assert.deepEqual(mobileOnlyLcpReport.summary.sampleCounts.lcpMs, { count: 1, sources: ['Mobile'] });
  assert.deepEqual(mobileOnlyLcpReport.summary.sampleCounts.fcpMs, { count: 1, sources: ['Mobile'] });
});

test('Overall score includes Technical Health weight, JS errors map to Technical Health, and third-party JS is classified separately', async () => {
  // 1. Third-party reCAPTCHA (359 KB) vs first-party JS + total JS reconciliation (848 KB)
  const jsAnalysis = analyzePageResources('https://ocean6holidays.com/', {
    ttfbMs: 80,
    resources: [
      {
        name: 'https://www.gstatic.com/recaptcha/releases/HzvUlBBhftrPtgXS-eyBM8Au/recaptcha__en.js',
        initiatorType: 'script',
        transferSize: 359 * 1024,
        duration: 210,
      },
      {
        name: 'https://ocean6holidays.com/wp-content/themes/grandtour/js/custom.js',
        initiatorType: 'script',
        transferSize: 240 * 1024,
        duration: 140,
      },
      {
        name: 'https://ocean6holidays.com/wp-includes/js/jquery/jquery.min.js',
        initiatorType: 'script',
        transferSize: 249 * 1024,
        duration: 110,
      },
    ],
  });

  const tpJs = jsAnalysis.bottlenecks.find((b) => b.type === 'large_third_party_js');
  assert.ok(tpJs);
  assert.doesNotMatch(tpJs.recommendation, /route\/feature chunks|code splitting/i);
  assert.match(tpJs.recommendation, /external third-party script/i);

  const fpJs = jsAnalysis.bottlenecks.find((b) => b.type === 'large_js_bundle');
  assert.ok(fpJs);
  assert.match(fpJs.recommendation, /route\/feature chunks/i);

  const totalJs = jsAnalysis.bottlenecks.find((b) => b.type === 'excessive_javascript');
  assert.ok(totalJs);
  assert.match(totalJs.measured, /848 KB total JS/);
  assert.match(totalJs.measured, /489 KB first-party \+ 359 KB third-party/);
  assert.match(totalJs.measured, /largest single script: 359 KB/);

  // 2. JS TypeError maps to Technical Health (never Visual Design Quality +5 points) & affects Overall Score
  const report = await runDesignInspection('https://ocean6holidays.com/', {
    selectedUrls: ['https://ocean6holidays.com/'],
    validateUrlImpl: async (u) => ({ parsed: new URL(u), pinnedIp: { address: '93.184.216.34', family: 4 } }),
    fetchRawHtmlImpl: async (u) => ({
      finalUrl: u,
      statusCode: 200,
      headers: {},
      html: '<html><head><title>Home</title></head><body><h1>Hi</h1></body></html>',
      responseTimeMs: 10,
      byteLength: 70,
    }),
    checkLinkStatusImpl: async (u) => ({ url: u, ok: true, statusCode: 200 }),
    inspectWithBrowserImpl: async (_url, viewports) => ({
      available: true,
      simulated: true,
      viewports: viewports.map((vp) => ({
        viewport: vp,
        metrics: { title: 'Home', bodyFont: 'Inter', bodySize: '16px', h1Size: '36px' },
        screenshotDataUrl: null,
      })),
      consoleErrors: [],
      jsExceptions: [
        {
          message: "TypeError: Cannot read properties of null (reading 'value')",
          lineNumber: 42,
          url: 'https://ocean6holidays.com/wp-content/themes/grandtour/js/custom.js',
          functionName: 'calculateSum',
        },
      ],
      failedRequests: [
        { url: 'https://ocean6holidays.com/missing.jpg', status: 404, resourceType: 'Image' },
        { url: 'https://ocean6holidays.com/broken.js', status: 500, resourceType: 'Script' },
      ],
    }),
  });

  const jsIssue = report.issues.find((i) => /Uncaught JavaScript/i.test(i.title));
  assert.ok(jsIssue);
  assert.equal(jsIssue.issueDomain, 'technical');
  assert.match(jsIssue.expectedScoreImpact, /Technical Health/);
  assert.doesNotMatch(jsIssue.expectedScoreImpact, /Visual Design Quality|\+5 points/);
  assert.match(jsIssue.observedBehavior, /calculateSum\(\)/);

  // Technical Health dropped due to critical JS error + failed requests -> Overall Score must reflect it (< 98)
  assert.equal(report.scores.summary.technicalHealth < 80, true);
  assert.equal(report.scores.overall < 98, true);
  assert.match(report.scores.methodology.formula, /20% Technical Health/);
});

test('Page-wise Speed Optimization Action Plan detects WordPress/Elementor, conditional scripts, LCP preload, duplicates, and non-overlapping impact', () => {
  const wpAnalysis = analyzePageResources('https://example.com/services/', {
    lcpMs: 3600,
    ttfbMs: 1100,
    resources: [
      {
        name: 'https://example.com/wp-content/plugins/elementor/assets/css/frontend.min.css',
        initiatorType: 'link',
        transferSize: 95 * 1024,
        duration: 210,
        renderBlockingStatus: 'blocking',
      },
      {
        name: 'https://example.com/wp-content/themes/astra/assets/css/minified/main.min.css',
        initiatorType: 'link',
        transferSize: 45 * 1024,
        duration: 140,
        renderBlockingStatus: 'blocking',
      },
      {
        name: 'https://www.gstatic.com/recaptcha/releases/abc/recaptcha__en.js',
        initiatorType: 'script',
        transferSize: 320 * 1024,
        duration: 180,
      },
      {
        name: 'https://example.com/wp-content/uploads/hero.jpg',
        initiatorType: 'img',
        transferSize: 620 * 1024,
        duration: 380,
      },
      {
        name: 'https://example.com/wp-content/uploads/icon.png?v=1',
        initiatorType: 'img',
        transferSize: 12 * 1024,
        duration: 40,
      },
      {
        name: 'https://example.com/wp-content/uploads/icon.png?v=2',
        initiatorType: 'img',
        transferSize: 12 * 1024,
        duration: 40,
      },
    ],
    domAssets: {
      hasForm: false,
      detectedStack: ['wordpress', 'elementor', 'astra'],
      lcpImage: {
        url: 'https://example.com/wp-content/uploads/hero.jpg',
        tag: 'img',
        loading: 'lazy',
        fetchPriority: null,
        isPreloaded: false,
      },
      belowFoldUnlazyImages: [
        { src: 'https://example.com/wp-content/uploads/b1.jpg' },
        { src: 'https://example.com/wp-content/uploads/b2.jpg' },
        { src: 'https://example.com/wp-content/uploads/b3.jpg' },
      ],
      imagesMissingDimensions: 1,
      missingDimensionImages: [{ src: 'https://example.com/wp-content/uploads/hero.jpg', naturalWidth: 1600, naturalHeight: 900 }],
    },
  });

  assert.deepEqual(wpAnalysis.detectedStack.sort(), ['astra', 'elementor', 'wordpress']);
  assert.equal(wpAnalysis.cssTransferKb, 140);
  assert.equal(wpAnalysis.duplicateResources.length, 1);
  assert.equal(wpAnalysis.largestImages[0].url, 'https://example.com/wp-content/uploads/hero.jpg');
  assert.ok(wpAnalysis.bottlenecks.some((b) => b.type === 'conditional_plugin_script'));
  assert.ok(wpAnalysis.bottlenecks.some((b) => b.type === 'lcp_image_lazy_loaded'));
  assert.ok(wpAnalysis.bottlenecks.some((b) => b.type === 'below_fold_lazy_load'));
  assert.ok(wpAnalysis.bottlenecks.some((b) => b.type === 'duplicate_resource'));

  const elementorCss = wpAnalysis.recommendations.find((r) => r.rootCauseKey === 'Elementor Stylesheets');
  assert.ok(elementorCss?.platformInstructions);
  assert.match(elementorCss.platformInstructions, /Elementor/i);
  assert.equal(elementorCss.estimatedImpact?.isEstimate, true);

  // Non-overlapping impact estimation must not sum overlapping lcp_image items
  const impact = computeNonOverlappingImpactEstimate(wpAnalysis.recommendations, { loadTimeMs: 4200, lcpMs: 3600 });
  assert.equal(impact.isEstimate, true);
  assert.ok(impact.estimatedSavings.loadTimeRangeMs[1] <= Math.round(4200 * 0.55));
  assert.ok(impact.expectedOptimizedRange.loadTimeMs[0] < 4200);

  const report = buildWebsitePerformanceReport([
    {
      url: 'https://example.com/services/',
      pageName: 'Services',
      measured: true,
      failed: false,
      desktop: { loadTimeMs: 4200, lcpMs: 3600, fcpMs: 2100, ttfbMs: 1100, domContentLoadedMs: 1800, cls: 0.21, inpMs: null },
      mobile: null,
      repeatLoad: null,
      resourceAnalysis: wpAnalysis,
    },
  ]);

  assert.ok(report.actionPlan);
  assert.ok(report.pages[0].actionPlan);
  assert.ok(report.actionPlan.totalActions >= 5);
});

test('comparePerformanceReports accurately tracks improved vs worsened metrics, CLS verification, and payload deltas', () => {
  const before = buildWebsitePerformanceReport([
    {
      url: 'https://example.com/',
      pageName: 'Home',
      measured: true,
      desktop: { loadTimeMs: 4900, lcpMs: 4200, fcpMs: 3100, ttfbMs: 1200, domContentLoadedMs: 2500, cls: 0.45 },
      resourceAnalysis: { totalTransferKb: 1800, jsTransferKb: 850, cssTransferKb: 220, resourceCount: 68, recommendations: [] },
    },
  ]);
  const after = buildWebsitePerformanceReport([
    {
      url: 'https://example.com/',
      pageName: 'Home',
      measured: true,
      desktop: { loadTimeMs: 2400, lcpMs: 2100, fcpMs: 1300, ttfbMs: 1400, domContentLoadedMs: 1200, cls: 0.04 },
      resourceAnalysis: { totalTransferKb: 920, jsTransferKb: 410, cssTransferKb: 110, resourceCount: 42, recommendations: [] },
    },
  ]);

  const cmp = comparePerformanceReports(before, after);
  assert.equal(cmp.comparable, true);
  assert.equal(cmp.clsVerification.status, 'improved');
  assert.equal(cmp.clsVerification.delta, -0.41);
  assert.ok(cmp.improvedMetrics.includes('avgLoadTimeMs'));
  assert.ok(cmp.improvedMetrics.includes('avgLcpMs'));
  assert.ok(cmp.worsenedMetrics.includes('avgTtfbMs'));
  assert.equal(cmp.pageComparisons.length, 1);
  assert.equal(cmp.pageComparisons[0].totalTransferKb.delta, -880);
});

test('designInspectorService.js imports only stable websiteAuditorService.js exports and respects robots.txt', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const src = fs.readFileSync(path.resolve('services/designInspectorService.js'), 'utf8');
  const importBlock = src.match(/import\s*\{([^}]+)\}\s*from\s*'\.\/websiteAuditorService\.js'/)?.[1] || '';
  assert.doesNotMatch(importBlock, /fetchRobotsRules|fetchSitemapUrls|isDisallowedByRobots/);
  assert.match(importBlock, /normalizeCrawlUrl/);
  assert.match(importBlock, /parseRobotsTxt/);

  const res = await discoverDesignInspectorPages('https://example.com/', {
    validateUrlImpl: async (u) => ({ parsed: new URL(u), pinnedIp: { address: '93.184.216.34', family: 4 } }),
    fetchRawHtmlImpl: async (u) => {
      if (u.endsWith('/robots.txt')) {
        return { finalUrl: u, statusCode: 200, headers: {}, html: 'User-agent: *\nDisallow: /private-area/' };
      }
      if (u.endsWith('/sitemap.xml')) {
        throw new Error('HTTP 404');
      }
      return {
        finalUrl: u,
        statusCode: 200,
        headers: {},
        html: '<html><head><title>Home</title></head><body><a href="/about/">About</a><a href="/private-area/secret">Secret</a></body></html>',
      };
    },
  });

  const urls = res.pages.map((p) => p.url);
  assert.ok(urls.some((u) => u.startsWith('https://example.com/about')));
  assert.ok(!urls.some((u) => u.includes('/private-area/')));
});
