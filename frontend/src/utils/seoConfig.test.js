import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const FRONTEND_ROOT = path.resolve(import.meta.dirname, '..', '..');

test('sitemap.xml is valid UTF-8 XML without BOM and matches robots.txt + canonical', () => {
  const buf = fs.readFileSync(path.join(FRONTEND_ROOT, 'public', 'sitemap.xml'));
  // Ensure no UTF-8 BOM
  assert.notDeepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const xml = buf.toString('utf8');
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(xml, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
  assert.match(xml, /<loc>https:\/\/gnanesh-ai\.pages\.dev\/<\/loc>/);
  assert.match(xml, /<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);
  assert.match(xml, /<\/urlset>\s*$/);

  const robots = fs.readFileSync(path.join(FRONTEND_ROOT, 'public', 'robots.txt'), 'utf8');
  assert.match(robots, /Sitemap:\s*https:\/\/gnanesh-ai\.pages\.dev\/sitemap\.xml/);

  const html = fs.readFileSync(path.join(FRONTEND_ROOT, 'index.html'), 'utf8');
  assert.match(html, /<link rel="canonical" href="https:\/\/gnanesh-ai\.pages\.dev\/"\s*\/>/);
  assert.match(html, /property="og:image:width" content="1024"/);
  assert.match(html, /property="og:image:height" content="576"/);
  assert.match(html, /"@type":\s*"SoftwareApplication"/);
});

test('Cloudflare _headers enforces CSP without unsafe-eval and configures sitemap & cache rules', () => {
  const headers = fs.readFileSync(path.join(FRONTEND_ROOT, 'public', '_headers'), 'utf8');
  assert.match(headers, /Strict-Transport-Security:\s*max-age=31536000/);
  assert.match(headers, /X-Content-Type-Options:\s*nosniff/);
  assert.match(headers, /X-Frame-Options:\s*SAMEORIGIN/);
  assert.doesNotMatch(headers, /'unsafe-eval'/);
  assert.doesNotMatch(headers, /localhost|127\.0\.0\.1/);
  assert.match(headers, /\/assets\/\*[\s\S]*immutable/);
  assert.match(headers, /\/index\.html[\s\S]*no-cache/);
  assert.match(headers, /\/sitemap\.xml[\s\S]*application\/xml;\s*charset=utf-8/);
});
