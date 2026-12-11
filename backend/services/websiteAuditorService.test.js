import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeFetchedPage,
  detectAuditMode,
  normalizeCrawlUrl,
  parseRobotsTxt,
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
