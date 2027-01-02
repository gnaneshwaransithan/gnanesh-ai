import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFParse } from 'pdf-parse';
import {
  AUDIT_CATEGORY_WEIGHTS,
  DESIGN_SCORING_WEIGHTS,
  DESIGN_VIEWPORTS,
  computeDesignCategoryScores,
  discoverDesignInspectorPages,
  getScoreGrade,
  groupDesignIssues,
  isSensitiveOrAuthPath,
  runDesignInspection,
} from './designInspectorService.js';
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
  assert.equal(contrastIssue.verificationStatus, 'likely');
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

  const eightSum = Math.round(
    Object.values(flawedReport.scores.categories).reduce((s, c) => s + (c.weightedPoints || 0), 0)
  );
  assert.equal(flawedReport.scores.overall, eightSum);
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
  assert.equal(report.scores.overall, 100);
  assert.ok(report.scores.summary.technicalHealth < 100);
  assert.equal(report.counts.technical, 1);
  assert.equal(report.issues.some((i) => /H1 font size is inconsistent/i.test(i.title)), false);
});
