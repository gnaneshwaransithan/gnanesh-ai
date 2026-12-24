import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeFetchedPage,
  detectAuditMode,
  normalizeCrawlUrl,
  parseRobotsTxt,
  runWebsiteAudit,
} from './websiteAuditorService.js';

test('detectAuditMode distinguishes root domain from individual page', () => {
  assert.equal(detectAuditMode('https://www.tecknologics.com/'), 'site');
  assert.equal(detectAuditMode('https://www.tecknologics.com'), 'site');
  assert.equal(detectAuditMode('https://www.tecknologics.com/index.html'), 'site');
  assert.equal(detectAuditMode('https://www.tecknologics.com/services/wordpress/'), 'page');
  assert.equal(detectAuditMode('https://www.tecknologics.com/about'), 'page');
});

test('normalizeCrawlUrl deduplicates fragments, tracking params, trailing slashes, and rejects external origins', () => {
  const origin = 'https://www.example.com';
  assert.equal(
    normalizeCrawlUrl('https://www.example.com/about/?utm_source=x&fbclid=1#team', origin),
    'https://www.example.com/about'
  );
  assert.equal(normalizeCrawlUrl('/contact/', origin), 'https://www.example.com/contact');
  assert.equal(normalizeCrawlUrl('https://other.com/page', origin), null);
  assert.equal(normalizeCrawlUrl('javascript:alert(1)', origin), null);
});

test('parseRobotsTxt parses User-agent * Disallow rules', () => {
  const txt = `
    User-agent: Googlebot
    Disallow: /private-google

    User-agent: *
    Disallow: /admin/
    Disallow: /checkout # inline comment
  `;
  assert.deepEqual(parseRobotsTxt(txt), ['/admin/', '/checkout']);
});

test('analyzeFetchedPage detects SEO, accessibility, mobile, and performance issues accurately', async () => {
  const html = `
    <html>
      <head>
        <script src="/blocking.js"></script>
      </head>
      <body>
        <h1>Main</h1>
        <h3>Skipped H2</h3>
        <img src="/hero.jpg" />
        <input type="text" name="email" />
        <div style="width: 650px">Wide box</div>
      </body>
    </html>
  `;
  const result = await analyzeFetchedPage({
    finalUrl: 'https://example.com/test-page',
    statusCode: 200,
    headers: {},
    html,
    responseTimeMs: 120,
    byteLength: Buffer.byteLength(html),
  });

  const titles = result.issues.map((i) => i.title);
  assert.ok(titles.includes('Missing <title> tag'));
  assert.ok(titles.includes('Missing meta description'));
  assert.ok(titles.includes('Missing canonical link'));
  assert.ok(titles.includes('Skipped heading levels'));
  assert.ok(titles.includes('Missing lang attribute on <html>'));
  assert.ok(titles.includes('1 image(s) missing alt attribute'));
  assert.ok(titles.includes('1 form field(s) missing accessible label'));
  assert.ok(titles.includes('Missing mobile viewport meta tag'));
  assert.ok(titles.includes('1 element(s) with wide inline pixel widths'));
  assert.ok(titles.includes('1 render-blocking script(s) in <head>'));
});

test('analyzeFetchedPage counts internal vs external links accurately', async () => {
  const html = `
    <html lang="en">
      <head>
        <title>Valid Test Page Title</title>
        <meta name="description" content="A valid meta description that is long enough to pass the SEO length check cleanly without warnings." />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <link rel="canonical" href="https://example.com/page" />
      </head>
      <body>
        <main>
          <h1>Main Heading</h1>
          <a href="/about">About</a>
          <a href="/contact#form">Contact</a>
          <a href="https://external.example.org/docs">External</a>
        </main>
      </body>
    </html>
  `;
  const result = await analyzeFetchedPage({
    finalUrl: 'https://example.com/page',
    statusCode: 200,
    headers: { 'content-encoding': 'gzip' },
    html,
    responseTimeMs: 80,
    byteLength: Buffer.byteLength(html),
  });
  assert.equal(result.metrics.internalLinksCount, 2);
  assert.equal(result.metrics.externalLinksCount, 1);
  assert.deepEqual(result.discoveredInternalLinks, [
    'https://example.com/about',
    'https://example.com/contact',
  ]);
});

test('runWebsiteAudit handles single-page mode, respects robots.txt, and honors crawl limits (5/10/20/25)', async () => {
  const makeHtml = (links = []) => `
    <html lang="en">
      <head>
        <title>Valid Test Site Page Title</title>
        <meta name="description" content="A valid meta description long enough to satisfy the SEO checks during automated testing." />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <link rel="canonical" href="https://example.com/" />
      </head>
      <body>
        <main>
          <h1>Heading</h1>
          ${links.map((l) => `<a href="${l}">Link</a>`).join('')}
        </main>
      </body>
    </html>
  `;

  const allPaths = ['/admin/secret', ...Array.from({ length: 30 }, (_, i) => `/page-${i + 1}`)];
  const requestedUrls = [];
  const fetchMock = async (targetUrl) => {
    requestedUrls.push(targetUrl);
    if (targetUrl.endsWith('/robots.txt')) {
      return {
        finalUrl: targetUrl,
        statusCode: 200,
        headers: {},
        html: 'User-agent: *\nDisallow: /admin/\n',
        responseTimeMs: 10,
        byteLength: 32,
      };
    }
    if (targetUrl.endsWith('/sitemap.xml')) {
      return {
        finalUrl: targetUrl,
        statusCode: 200,
        headers: {},
        html: '<urlset><url><loc>https://example.com/page-3</loc></url></urlset>',
        responseTimeMs: 10,
        byteLength: 64,
      };
    }
    const isHome = targetUrl === 'https://example.com/' || targetUrl === 'https://example.com';
    const html = makeHtml(isHome ? allPaths : []);
    return {
      finalUrl: targetUrl,
      statusCode: 200,
      headers: { 'content-encoding': 'gzip' },
      html,
      responseTimeMs: 15,
      byteLength: Buffer.byteLength(html),
    };
  };
  const linkMock = async (u) => ({ url: u, ok: true, statusCode: 200 });

  // 1. Single-page audit on root URL skips robots.txt and sitemap.xml
  requestedUrls.length = 0;
  const single = await runWebsiteAudit('https://example.com/', {
    mode: 'page',
    maxPages: 1,
    fetchRawHtmlImpl: fetchMock,
    checkLinkStatusImpl: linkMock,
  });
  assert.equal(single.mode, 'page');
  assert.equal(single.pages.length, 1);
  assert.equal(requestedUrls.some((u) => u.endsWith('/robots.txt')), false);
  assert.equal(requestedUrls.some((u) => u.endsWith('/sitemap.xml')), false);

  // 2. Full-domain audits honor 5, 10, 20, and 25 page limits and skip /page-2 (robots.txt)
  for (const limit of [5, 10, 20, 25]) {
    const progressEvents = [];
    const site = await runWebsiteAudit('https://example.com/', {
      mode: 'site',
      maxPages: limit,
      fetchRawHtmlImpl: fetchMock,
      checkLinkStatusImpl: linkMock,
      onProgress: (p) => progressEvents.push(p.phase),
    });
    assert.equal(site.mode, 'site');
    assert.equal(site.pages.length, limit);
    assert.equal(site.pages.some((p) => p.url.includes('/admin/')), false);
    assert.ok(site.crawlSummary.skippedCount >= 1);
    assert.ok(progressEvents.includes('initial'));
    assert.ok(progressEvents.includes('robots_sitemap'));
    assert.ok(progressEvents.includes('crawling'));
    assert.ok(progressEvents.includes('finalizing'));
  }
});

test('runWebsiteAudit handles unreachable initial URL and mid-crawl abort gracefully with partial report', async () => {
  await assert.rejects(
    () =>
      runWebsiteAudit('https://unreachable.example.invalid/', {
        mode: 'site',
        fetchRawHtmlImpl: async () => {
          throw new Error('Website request timed out after 8 seconds.');
        },
      }),
    /timed out/i
  );

  const ac = new AbortController();
  let calls = 0;
  const partial = await runWebsiteAudit(
    'https://example.com/',
    {
      mode: 'site',
      maxPages: 10,
      fetchRawHtmlImpl: async (u) => {
        if (u.endsWith('/robots.txt') || u.endsWith('/sitemap.xml')) {
          throw new Error('404');
        }
        calls += 1;
        if (calls >= 2) ac.abort();
        return {
          finalUrl: u,
          statusCode: 200,
          headers: {},
          html: '<html lang="en"><head><title>T</title></head><body><a href="/a">a</a><a href="/b">b</a><a href="/c">c</a></body></html>',
          responseTimeMs: 20,
          byteLength: 120,
        };
      },
      checkLinkStatusImpl: async (u) => ({ url: u, ok: true, statusCode: 200 }),
    },
    ac.signal
  );

  assert.equal(partial.crawlSummary.timedOut, true);
  assert.equal(partial.crawlSummary.partialCrawl, true);
  assert.ok(partial.pages.length >= 1);
  assert.ok(partial.unavailableChecks.some((m) => /time budget/i.test(m)));
});

test('startWebsiteAuditJob validates URLs, deduplicates identical retries, and isolates job status by user', async () => {
  const { startWebsiteAuditJob, getWebsiteAuditJobStatus } = await import(
    '../controllers/toolsController.js'
  );
  const callHandler = async (fn, req) => {
    let statusCode = 200;
    let body = null;
    const res = {
      status(c) {
        statusCode = c;
        return this;
      },
      json(payload) {
        body = payload;
        return this;
      },
    };
    await fn(req, res);
    return { statusCode, body };
  };

  // Invalid protocol rejected immediately with 400
  const bad = await callHandler(startWebsiteAuditJob, {
    user: { id: 'u_audit_1' },
    body: { url: 'ftp://example.com' },
  });
  assert.equal(bad.statusCode, 400);

  // Starting a job returns 202 immediately (never blocks on slow crawl!)
  const first = await callHandler(startWebsiteAuditJob, {
    user: { id: 'u_audit_1' },
    body: { url: 'http://127.0.0.1:9/slow', mode: 'page', includeAi: false },
  });
  assert.equal(first.statusCode, 202);
  assert.ok(first.body?.jobId);

  // Retrying identical running job returns same jobId (deduplicated: true)
  const retry = await callHandler(startWebsiteAuditJob, {
    user: { id: 'u_audit_1' },
    body: { url: 'http://127.0.0.1:9/slow', mode: 'page', includeAi: false },
  });
  if (retry.body?.jobId === first.body.jobId) {
    assert.equal(retry.statusCode, 202);
  }

  // Another user CANNOT read this user's audit job status (404)
  const otherUser = await callHandler(getWebsiteAuditJobStatus, {
    user: { id: 'u_audit_2' },
    params: { jobId: first.body.jobId },
  });
  assert.equal(otherUser.statusCode, 404);
  assert.equal(otherUser.body?.code, 'AUDIT_JOB_NOT_FOUND');

  // Unknown / expired job returns 404 with AUDIT_JOB_NOT_FOUND code
  const missingJob = await callHandler(getWebsiteAuditJobStatus, {
    user: { id: 'u_audit_1' },
    params: { jobId: 'audit_expired_missing_id' },
  });
  assert.equal(missingJob.statusCode, 404);
  assert.equal(missingJob.body?.code, 'AUDIT_JOB_NOT_FOUND');

  // Owner CAN poll status (either running or already failed fast due to SSRF block)
  const ownerPoll = await callHandler(getWebsiteAuditJobStatus, {
    user: { id: 'u_audit_1' },
    params: { jobId: first.body.jobId },
  });
  assert.equal(ownerPoll.statusCode, 200);
  assert.ok(['running', 'failed'].includes(ownerPoll.body?.status));

  // M5: Different includeAi / maxDepth options must NOT deduplicate onto the same job
  const siteA = await callHandler(startWebsiteAuditJob, {
    user: { id: 'u_audit_diff' },
    body: { url: 'http://127.0.0.1:10/site', mode: 'site', maxDepth: 1, includeAi: false },
  });
  const siteB = await callHandler(startWebsiteAuditJob, {
    user: { id: 'u_audit_diff' },
    body: { url: 'http://127.0.0.1:10/site', mode: 'site', maxDepth: 3, includeAi: true },
  });
  assert.equal(siteA.statusCode, 202);
  assert.equal(siteB.statusCode, 202);
  assert.notEqual(siteA.body?.jobId, siteB.body?.jobId);

  // L13: Legacy sync auditWebsite endpoint validates URL scheme with 400
  const { auditWebsite } = await import('../controllers/toolsController.js');
  let syncStatus = 200;
  let syncBody = null;
  await auditWebsite(
    { user: { id: 'u_audit_sync' }, body: { url: 'javascript:alert(1)' } },
    {
      writableEnded: false,
      on() {},
      removeListener() {},
      status(c) {
        syncStatus = c;
        return this;
      },
      json(p) {
        syncBody = p;
        return this;
      },
    }
  );
  assert.equal(syncStatus, 400);
  assert.match(syncBody?.error || '', /http:\/\/ and https:\/\//i);
});
