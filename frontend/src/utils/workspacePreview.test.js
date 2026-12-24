import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PREVIEW_VIEWPORTS,
  buildIsolatedTabHtml,
  buildPreviewDocument,
  mergeGeneratedFiles,
  sanitizePreviewFileName,
} from './workspacePreview.js';

test('buildPreviewDocument assembles multi-file HTML, CSS, and JS into isolated srcDoc', () => {
  const files = [
    {
      id: '1',
      name: 'index.html',
      language: 'html',
      content:
        '<!DOCTYPE html><html><head><link rel="stylesheet" href="./style.css?v=1"></head><body><h1>Hi</h1><script src="/app.js" defer></script></body></html>',
    },
    { id: '2', name: 'style.css', language: 'css', content: 'h1 { color: purple; }' },
    { id: '3', name: 'app.js', language: 'javascript', content: 'console.log("loaded");' },
  ];

  const built = buildPreviewDocument(files);
  assert.equal(built.ok, true);
  assert.equal(built.entryName, 'index.html');
  assert.equal(built.inlinedCount, 2);
  assert.match(built.srcDoc, /<style data-inline-file="style\.css">[\s\S]*color: purple/);
  assert.match(built.srcDoc, /<script[^>]*data-inline-file="app\.js">[\s\S]*console\.log/);
  assert.match(built.srcDoc, /gnanesh-preview/);
  assert.doesNotMatch(built.srcDoc, /gnanesh_token|DATABASE_URL|allow-same-origin/i);

  // Updating CSS refreshes preview output immediately
  const updatedFiles = files.map((f) =>
    f.name === 'style.css' ? { ...f, content: 'h1 { color: teal; }' } : f
  );
  const rebuilt = buildPreviewDocument(updatedFiles);
  assert.match(rebuilt.srcDoc, /color: teal/);
  assert.doesNotMatch(rebuilt.srcDoc, /color: purple/);
});

test('buildPreviewDocument returns clear error when no HTML file exists and supports page switching', () => {
  const noHtml = buildPreviewDocument([
    { id: '1', name: 'index.js', language: 'javascript', content: 'const x = 1;' },
  ]);
  assert.equal(noHtml.ok, false);
  assert.match(noHtml.error, /No HTML file found/i);

  const multiPage = buildPreviewDocument(
    [
      { id: '1', name: 'index.html', language: 'html', content: '<html><head></head><body>Home</body></html>' },
      { id: '2', name: 'pricing.html', language: 'html', content: '<html><head></head><body>Pricing</body></html>' },
    ],
    'pricing.html'
  );
  assert.equal(multiPage.ok, true);
  assert.equal(multiPage.entryName, 'pricing.html');
  assert.deepEqual(multiPage.htmlFiles, ['index.html', 'pricing.html']);
  assert.match(multiPage.srcDoc, /Pricing/);
});

test('buildIsolatedTabHtml wraps preview strictly in sandbox="allow-scripts" without allow-same-origin', () => {
  const shell = buildIsolatedTabHtml('<h1>Hello "World"</h1>', 'Demo');
  assert.match(shell, /sandbox="allow-scripts"/);
  assert.doesNotMatch(shell, /allow-same-origin/i);
  assert.match(shell, /referrerpolicy="no-referrer"/);
  assert.match(shell, /&lt;h1&gt;Hello &quot;World&quot;&lt;\/h1&gt;/);
});

test('mergeGeneratedFiles creates new files, updates matching files, preserves untouched files, and blocks traversal', () => {
  const existing = [
    { id: 'a', name: 'index.html', language: 'html', content: '<h1>Old</h1>' },
    { id: 'b', name: 'notes.md', language: 'markdown', content: 'Keep me' },
  ];
  const merged = mergeGeneratedFiles(existing, [
    { name: 'index.html', language: 'html', content: '<h1>New</h1>' },
    { name: 'style.css', language: 'css', content: 'body{margin:0}' },
    { name: '../evil.js', language: 'javascript', content: 'bad' },
  ]);

  assert.deepEqual(merged.created, ['style.css']);
  assert.deepEqual(merged.updated, ['index.html']);
  assert.equal(merged.files.length, 3);
  assert.equal(merged.files.find((f) => f.name === 'index.html').id, 'a');
  assert.equal(merged.files.find((f) => f.name === 'index.html').content, '<h1>New</h1>');
  assert.equal(merged.files.find((f) => f.name === 'notes.md').content, 'Keep me');
  assert.equal(sanitizePreviewFileName('../secret'), null);
  assert.equal(sanitizePreviewFileName('/etc/passwd'), null);
  assert.equal(sanitizePreviewFileName('components/nav.css'), 'components/nav.css');
  assert.deepEqual(PREVIEW_VIEWPORTS.map((v) => v.id), ['desktop', 'tablet', 'mobile']);
});

test('H1: buildIsolatedTabHtml neutralizes quote/attribute-injection sandbox bypass payloads and rejects malicious filenames', () => {
  const maliciousName = 'index.html" sandbox="allow-scripts allow-same-origin" onload="alert(1)';
  assert.equal(sanitizePreviewFileName(maliciousName), null);
  assert.equal(sanitizePreviewFileName("a'b.html"), null);
  assert.equal(sanitizePreviewFileName('<img src=x>.html'), null);

  const shell = buildIsolatedTabHtml('<p>ok</p>', maliciousName);
  // Iframe must start with sandbox="allow-scripts" as its FIRST attribute
  assert.match(shell, /<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" title="/);
  // Only ONE real HTML sandbox="..." attribute may exist on the iframe tag (no injected override)
  const iframeMatch = shell.match(/<iframe\b[\s\S]*?>/i);
  assert.ok(iframeMatch);
  const realSandboxAttrs = iframeMatch[0].match(/\bsandbox="/gi) || [];
  assert.equal(realSandboxAttrs.length, 1);
  // Quotes and onload injection must stay HTML-entity escaped inside title=""
  assert.match(shell, /&quot; sandbox=&quot;allow-scripts allow-same-origin&quot; onload=&quot;alert\(1\)/);
  assert.doesNotMatch(iframeMatch[0], /\bonload="/i);
  assert.doesNotMatch(iframeMatch[0], /\ballow-same-origin"/i);
  assert.doesNotMatch(shell, /<title>[^<]*"\s+sandbox=/i);
});
