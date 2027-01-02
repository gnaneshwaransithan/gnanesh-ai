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
  } = {}
) {
  return (issues || []).filter((i) => {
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
  const lines = [
    `# Website Design Inspector Report`,
    `Target URL: ${report.targetUrl}`,
    `Audited At: ${report.auditedAt}`,
    `Inspection Mode: ${report.inspectionMode}`,
    `Note: ${report.simulatedNote || ''}`,
    `Scores: Overall ${s.overall ?? 'N/A'}/100 | Responsive ${s.responsive ?? 'N/A'}/100 | Design Consistency ${s.consistency ?? 'Unavailable'}/100 | Functionality ${s.functionality ?? 'N/A'}/100`,
    `Issues: ${c.uniqueIssues ?? report.issues?.length ?? 0} unique (${c.totalOccurrences ?? report.issues?.length ?? 0} occurrences)`,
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
