/**
 * Gnanesh AI – Free Pure-JS SVG Diagram & Chart Renderer
 * Generates topic-specific, non-overlapping SVG visuals from structured data:
 *   roadmap, mindmap, flowchart, architecture, timeline,
 *   hierarchy, comparison, bar_chart, pie_chart, infographic
 */

const DEFAULT_PALETTE = {
  primary: '#4F46E5',
  secondary: '#0891B2',
  accent: '#D97706',
  surface: '#F8FAFC',
  calloutBg: '#EEF2FF',
  border: '#CBD5E1',
  text: '#0F172A',
  muted: '#64748B',
};

const SERIES_COLORS = ['#4F46E5', '#0891B2', '#10B981', '#D97706', '#E11D48', '#7C3AED', '#2563EB'];

function isMeaningful(val) {
  const s = String(val ?? '').trim();
  if (!s) return false;
  return !/^(-+|n\/?a|none|null|undefined|tbd|unknown|\?)$/i.test(s);
}

function escapeXml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function wrapLines(text, maxChars = 24, maxLines = 4) {
  const words = String(text || '').trim().replace(/\s+/g, ' ').split(' ').filter(Boolean);
  if (words.length === 0) return [''];
  const lines = [];
  let current = '';
  for (const w of words) {
    if (w.length > maxChars) {
      if (current) {
        lines.push(current);
        current = '';
      }
      lines.push(w.slice(0, maxChars - 1) + '…');
      continue;
    }
    const candidate = current ? `${current} ${w}` : w;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      lines.push(current);
      current = w;
    }
  }
  if (current) lines.push(current);
  if (lines.length > maxLines) {
    const trimmed = lines.slice(0, maxLines);
    trimmed[maxLines - 1] = trimmed[maxLines - 1].slice(0, Math.max(4, maxChars - 1)) + '…';
    return trimmed;
  }
  return lines;
}

function renderTextLines(lines, x, startY, lineHeight, { fontSize = 12, fill = '#0F172A', weight = 'normal', anchor = 'middle' } = {}) {
  const tspans = lines
    .map(
      (line, idx) =>
        `<tspan x="${x}" dy="${idx === 0 ? 0 : lineHeight}">${escapeXml(line)}</tspan>`
    )
    .join('');
  return `<text x="${x}" y="${startY}" text-anchor="${anchor}" font-family="Inter, Helvetica, Arial, sans-serif" font-size="${fontSize}" font-weight="${weight}" fill="${fill}">${tspans}</text>`;
}

function wrapSvgShell(width, height, title, palette, body) {
  const titleBlock = title
    ? `<text x="28" y="34" font-family="Inter, Helvetica, Arial, sans-serif" font-size="16" font-weight="700" fill="${palette.text}">${escapeXml(title)}</text>`
    : '';
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(title || 'Diagram')}">`,
    `<defs>`,
    `<marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">`,
    `<path d="M 0 1 L 10 5 L 0 9 z" fill="${palette.secondary}"/>`,
    `</marker>`,
    `</defs>`,
    `<rect x="0" y="0" width="${width}" height="${height}" rx="12" fill="#FFFFFF" stroke="${palette.border}" stroke-width="1.5"/>`,
    titleBlock,
    body,
    `</svg>`,
  ].join('\n');
}

/**
 * 1. Learning / Project Roadmap
 * spec: { title, stages: [{ phase, title, items: [] }] }
 */
function renderRoadmapSvg(spec, palette) {
  const stages = Array.isArray(spec.stages)
    ? spec.stages.filter((st) => st && isMeaningful(st.title)).slice(0, 8)
    : [];
  if (stages.length === 0) return '';
  const width = 900;
  const padX = 34;
  const startY = 62;
  const cardWidth = width - padX * 2;
  let curY = startY;
  const parts = [];

  stages.forEach((st, idx) => {
    const color = SERIES_COLORS[idx % SERIES_COLORS.length];
    const items = Array.isArray(st.items) ? st.items : [];
    const titleLines = wrapLines(st.title || `Stage ${idx + 1}`, 44, 2);
    const wrappedItems = items.map((it) => wrapLines(`• ${it}`, 72, 2));
    const itemLineCount = wrappedItems.reduce((acc, arr) => acc + arr.length, 0);
    const boxH = Math.max(74, 38 + titleLines.length * 16 + itemLineCount * 15 + 10);

    // Connector from previous stage
    if (idx > 0) {
      parts.push(
        `<line x1="${padX + 64}" y1="${curY - 18}" x2="${padX + 64}" y2="${curY - 2}" stroke="${palette.secondary}" stroke-width="2" marker-end="url(#arrow)"/>`
      );
    }

    parts.push(
      `<rect x="${padX}" y="${curY}" width="${cardWidth}" height="${boxH}" rx="10" fill="${palette.surface}" stroke="${color}" stroke-width="1.5"/>`
    );
    parts.push(
      `<rect x="${padX}" y="${curY}" width="128" height="${boxH}" rx="10" fill="${color}"/>`
    );
    parts.push(
      renderTextLines(wrapLines(st.phase || `Phase ${idx + 1}`, 14, 2), padX + 64, curY + boxH / 2 - 4, 15, {
        fontSize: 12,
        fill: '#FFFFFF',
        weight: '700',
        anchor: 'middle',
      })
    );

    let textY = curY + 24;
    parts.push(
      renderTextLines(titleLines, padX + 146, textY, 16, {
        fontSize: 13.5,
        fill: palette.text,
        weight: '700',
        anchor: 'start',
      })
    );
    textY += titleLines.length * 16 + 6;

    for (const itemLines of wrappedItems) {
      parts.push(
        renderTextLines(itemLines, padX + 148, textY, 15, {
          fontSize: 11.5,
          fill: palette.muted,
          anchor: 'start',
        })
      );
      textY += itemLines.length * 15;
    }

    curY += boxH + 20;
  });

  return wrapSvgShell(width, curY + 14, spec.title || 'Roadmap', palette, parts.join('\n'));
}

/**
 * 2. Mind Map (bilateral balanced tree so branches never overlap)
 * spec: { title, center, branches: [{ label, children: [] }] }
 */
function renderMindMapSvg(spec, palette) {
  const branches = Array.isArray(spec.branches)
    ? spec.branches.filter((b) => b && isMeaningful(b.label)).slice(0, 8)
    : [];
  if (branches.length === 0) return '';

  const leftBranches = [];
  const rightBranches = [];
  branches.forEach((b, i) => (i % 2 === 0 ? rightBranches : leftBranches).push({ ...b, color: SERIES_COLORS[i % SERIES_COLORS.length] }));

  const measureSide = (list) =>
    list.reduce((sum, b) => {
      const childLines = (b.children || []).slice(0, 5).reduce((cAcc, ch) => cAcc + wrapLines(ch, 24, 2).length * 15 + 6, 0);
      return sum + Math.max(54, 34 + childLines) + 18;
    }, 0);

  const height = Math.max(380, 90 + Math.max(measureSide(leftBranches), measureSide(rightBranches)));
  const width = 960;
  const cx = width / 2;
  const cy = height / 2;
  const parts = [];

  const drawSide = (list, dir) => {
    const totalH = measureSide(list);
    let curY = cy - totalH / 2 + 10;
    for (const b of list) {
      const children = (b.children || []).slice(0, 5);
      const branchLines = wrapLines(b.label || 'Topic', 20, 2);
      const childH = children.reduce((acc, ch) => acc + wrapLines(ch, 24, 2).length * 15 + 6, 0);
      const blockH = Math.max(48, 28 + branchLines.length * 15 + childH);
      const bx = dir > 0 ? cx + 170 : cx - 170 - 160;
      const by = curY + 6;
      const anchorX = dir > 0 ? bx : bx + 160;
      const branchCenterY = by + 18;

      // Curve from center to branch
      const ctrlX = cx + dir * 85;
      parts.push(
        `<path d="M ${cx + dir * 78} ${cy} C ${ctrlX} ${cy}, ${ctrlX} ${branchCenterY}, ${anchorX} ${branchCenterY}" fill="none" stroke="${b.color}" stroke-width="2.2"/>`
      );
      parts.push(
        `<rect x="${bx}" y="${by}" width="160" height="${20 + branchLines.length * 15}" rx="8" fill="${b.color}"/>`
      );
      parts.push(
        renderTextLines(branchLines, bx + 80, by + 18, 14, {
          fontSize: 12,
          fill: '#FFFFFF',
          weight: '700',
          anchor: 'middle',
        })
      );

      let childY = by + 26 + branchLines.length * 15;
      for (const ch of children) {
        const chLines = wrapLines(ch, 24, 2);
        const pillH = chLines.length * 14 + 10;
        const pillX = dir > 0 ? bx + 180 : bx - 175;
        const lineStartX = dir > 0 ? bx + 160 : bx;
        const lineEndX = dir > 0 ? pillX : pillX + 165;
        parts.push(
          `<line x1="${lineStartX}" y1="${branchCenterY}" x2="${lineEndX}" y2="${childY + pillH / 2 - 4}" stroke="${b.color}" stroke-width="1.2" stroke-opacity="0.65"/>`
        );
        parts.push(
          `<rect x="${pillX}" y="${childY - 4}" width="165" height="${pillH}" rx="6" fill="${palette.surface}" stroke="${b.color}" stroke-width="1"/>`
        );
        parts.push(
          renderTextLines(chLines, pillX + 8, childY + 11, 14, {
            fontSize: 10.5,
            fill: palette.text,
            anchor: 'start',
          })
        );
        childY += pillH + 6;
      }

      curY += blockH + 18;
    }
  };

  drawSide(rightBranches, 1);
  drawSide(leftBranches, -1);

  // Center node drawn on top
  const centerLines = wrapLines(spec.center || spec.title || 'Main Topic', 18, 3);
  const centerH = Math.max(66, 26 + centerLines.length * 17);
  parts.push(
    `<rect x="${cx - 82}" y="${cy - centerH / 2}" width="164" height="${centerH}" rx="14" fill="${palette.primary}" stroke="#FFFFFF" stroke-width="3"/>`
  );
  parts.push(
    renderTextLines(centerLines, cx, cy - ((centerLines.length - 1) * 16) / 2 + 4, 16, {
      fontSize: 13.5,
      fill: '#FFFFFF',
      weight: '700',
      anchor: 'middle',
    })
  );

  return wrapSvgShell(width, height, spec.title || 'Mind Map', palette, parts.join('\n'));
}

/**
 * 3. Flowchart (vertical top-to-bottom with decision/start/process nodes)
 * spec: { title, nodes: [{ id, label, type?: 'start'|'process'|'decision'|'end' }], edges: [{ from, to, label? }] }
 */
function renderFlowchartSvg(spec, palette) {
  const nodes = Array.isArray(spec.nodes)
    ? spec.nodes.filter((n) => n && isMeaningful(n.label || n.id)).slice(0, 12)
    : [];
  if (nodes.length < 2) return '';
  const edges = Array.isArray(spec.edges) ? spec.edges : [];

  const width = 760;
  const cx = width / 2;
  const boxW = 280;
  const positions = new Map();
  let curY = 68;
  const parts = [];

  nodes.forEach((n, idx) => {
    const lines = wrapLines(n.label || n.id, 30, 3);
    const boxH = Math.max(46, 20 + lines.length * 16);
    const x = cx - boxW / 2;
    positions.set(n.id, { cx, top: curY, bottom: curY + boxH, h: boxH });

    const nodeType = (n.type || 'process').toLowerCase();
    if (nodeType === 'decision') {
      const midY = curY + boxH / 2;
      const halfW = boxW / 2 + 10;
      const halfH = boxH / 2 + 8;
      parts.push(
        `<polygon points="${cx},${midY - halfH} ${cx + halfW},${midY} ${cx},${midY + halfH} ${cx - halfW},${midY}" fill="${palette.calloutBg}" stroke="${palette.accent}" stroke-width="1.8"/>`
      );
    } else {
      const rx = nodeType === 'start' || nodeType === 'end' ? 22 : 8;
      const fill = nodeType === 'start' ? palette.primary : nodeType === 'end' ? palette.secondary : palette.surface;
      const textFill = nodeType === 'start' || nodeType === 'end' ? '#FFFFFF' : palette.text;
      parts.push(
        `<rect x="${x}" y="${curY}" width="${boxW}" height="${boxH}" rx="${rx}" fill="${fill}" stroke="${palette.primary}" stroke-width="1.5"/>`
      );
      parts.push(
        renderTextLines(lines, cx, curY + boxH / 2 - ((lines.length - 1) * 15) / 2 + 4, 15, {
          fontSize: 12,
          fill: textFill,
          weight: nodeType === 'start' || nodeType === 'end' ? '700' : '600',
          anchor: 'middle',
        })
      );
      curY += boxH + 34;
      return;
    }

    parts.push(
      renderTextLines(lines, cx, curY + boxH / 2 - ((lines.length - 1) * 15) / 2 + 4, 15, {
        fontSize: 11.5,
        fill: palette.text,
        weight: '600',
        anchor: 'middle',
      })
    );
    curY += boxH + 38;
  });

  // Draw edges (sequential fallback if edges omitted)
  const effectiveEdges = edges.length
    ? edges
    : nodes.slice(0, -1).map((n, i) => ({ from: n.id, to: nodes[i + 1].id }));

  for (const e of effectiveEdges) {
    const src = positions.get(e.from);
    const dst = positions.get(e.to);
    if (!src || !dst) continue;
    const isForwardAdjacent = dst.top > src.bottom && dst.top - src.bottom < 55;
    if (isForwardAdjacent) {
      parts.push(
        `<line x1="${src.cx}" y1="${src.bottom}" x2="${dst.cx}" y2="${dst.top - 2}" stroke="${palette.secondary}" stroke-width="1.8" marker-end="url(#arrow)"/>`
      );
      if (e.label) {
        parts.push(
          `<text x="${src.cx + 10}" y="${(src.bottom + dst.top) / 2 + 4}" font-family="Inter, sans-serif" font-size="10.5" font-weight="600" fill="${palette.accent}">${escapeXml(e.label)}</text>`
        );
      }
    } else {
      // Side elbow path for non-adjacent / loop-back edges
      const sideX = cx + boxW / 2 + 52;
      const sy = (src.top + src.bottom) / 2;
      const dy = (dst.top + dst.bottom) / 2;
      parts.push(
        `<path d="M ${cx + boxW / 2} ${sy} L ${sideX} ${sy} L ${sideX} ${dy} L ${cx + boxW / 2 + 2} ${dy}" fill="none" stroke="${palette.accent}" stroke-width="1.5" stroke-dasharray="4 3" marker-end="url(#arrow)"/>`
      );
      if (e.label) {
        parts.push(
          `<text x="${sideX + 6}" y="${(sy + dy) / 2}" font-family="Inter, sans-serif" font-size="10" fill="${palette.accent}">${escapeXml(e.label)}</text>`
        );
      }
    }
  }

  return wrapSvgShell(width, curY + 12, spec.title || 'Flowchart', palette, parts.join('\n'));
}

/**
 * 4. Software Architecture Diagram (layered tiers with components & data-flow arrows)
 * spec: { title, layers: [{ name, components: [] }], flows?: [] }
 */
function renderArchitectureSvg(spec, palette) {
  const layers = Array.isArray(spec.layers)
    ? spec.layers
        .filter((l) => l && isMeaningful(l.name) && Array.isArray(l.components) && l.components.some(isMeaningful))
        .slice(0, 6)
    : [];
  if (layers.length === 0) return '';

  const width = 920;
  const padX = 32;
  const layerW = width - padX * 2;
  let curY = 62;
  const parts = [];

  layers.forEach((layer, lIdx) => {
    const color = SERIES_COLORS[lIdx % SERIES_COLORS.length];
    const comps = (Array.isArray(layer.components) ? layer.components : []).slice(0, 5);
    const cols = Math.max(1, comps.length);
    const gap = 14;
    const compW = (layerW - 32 - gap * (cols - 1)) / cols;
    const maxLines = Math.max(1, ...comps.map((c) => wrapLines(c, Math.max(12, Math.floor(compW / 8)), 3).length));
    const compH = Math.max(44, 18 + maxLines * 15);
    const layerH = compH + 46;

    if (lIdx > 0) {
      parts.push(
        `<line x1="${width / 2}" y1="${curY - 22}" x2="${width / 2}" y2="${curY - 2}" stroke="${palette.secondary}" stroke-width="2" marker-end="url(#arrow)"/>`
      );
    }

    parts.push(
      `<rect x="${padX}" y="${curY}" width="${layerW}" height="${layerH}" rx="10" fill="${palette.surface}" stroke="${color}" stroke-width="1.5"/>`
    );
    parts.push(
      `<text x="${padX + 16}" y="${curY + 22}" font-family="Inter, sans-serif" font-size="12" font-weight="700" fill="${color}">${escapeXml(layer.name || `Tier ${lIdx + 1}`)}</text>`
    );

    comps.forEach((comp, cIdx) => {
      const cx = padX + 16 + cIdx * (compW + gap);
      const cy = curY + 32;
      const lines = wrapLines(comp, Math.max(12, Math.floor(compW / 8)), 3);
      parts.push(
        `<rect x="${cx}" y="${cy}" width="${compW}" height="${compH}" rx="7" fill="#FFFFFF" stroke="${palette.border}" stroke-width="1.2"/>`
      );
      parts.push(
        renderTextLines(lines, cx + compW / 2, cy + compH / 2 - ((lines.length - 1) * 14) / 2 + 4, 14, {
          fontSize: 11.5,
          fill: palette.text,
          weight: '600',
          anchor: 'middle',
        })
      );
    });

    curY += layerH + 24;
  });

  return wrapSvgShell(width, curY + 10, spec.title || 'System Architecture', palette, parts.join('\n'));
}

/**
 * 5. Timeline Diagram
 * spec: { title, events: [{ date, title, description? }] }
 */
function renderTimelineSvg(spec, palette) {
  const events = Array.isArray(spec.events)
    ? spec.events.filter((ev) => ev && isMeaningful(ev.date) && isMeaningful(ev.title)).slice(0, 8)
    : [];
  if (events.length === 0) return '';

  const width = 880;
  const spineX = 160;
  let curY = 68;
  const parts = [];

  events.forEach((ev, idx) => {
    const color = SERIES_COLORS[idx % SERIES_COLORS.length];
    const titleLines = wrapLines(ev.title || '', 50, 2);
    const descLines = ev.description ? wrapLines(ev.description, 64, 2) : [];
    const cardH = Math.max(52, 22 + titleLines.length * 16 + descLines.length * 14);

    if (idx < events.length - 1) {
      parts.push(
        `<line x1="${spineX}" y1="${curY + 18}" x2="${spineX}" y2="${curY + cardH + 26}" stroke="${palette.border}" stroke-width="2.5"/>`
      );
    }

    parts.push(
      renderTextLines(wrapLines(ev.date || '', 16, 2), spineX - 20, curY + 22, 14, {
        fontSize: 11.5,
        fill: color,
        weight: '700',
        anchor: 'end',
      })
    );
    parts.push(`<circle cx="${spineX}" cy="${curY + 18}" r="7" fill="${color}" stroke="#FFFFFF" stroke-width="2"/>`);
    parts.push(
      `<rect x="${spineX + 22}" y="${curY}" width="${width - spineX - 54}" height="${cardH}" rx="8" fill="${palette.surface}" stroke="${palette.border}" stroke-width="1.2"/>`
    );
    parts.push(
      renderTextLines(titleLines, spineX + 36, curY + 20, 16, {
        fontSize: 12.5,
        fill: palette.text,
        weight: '700',
        anchor: 'start',
      })
    );
    if (descLines.length) {
      parts.push(
        renderTextLines(descLines, spineX + 36, curY + 22 + titleLines.length * 16, 14, {
          fontSize: 11,
          fill: palette.muted,
          anchor: 'start',
        })
      );
    }

    curY += cardH + 18;
  });

  return wrapSvgShell(width, curY + 14, spec.title || 'Timeline', palette, parts.join('\n'));
}

/**
 * 6. Hierarchy Diagram (2-level or 3-level top-down tree)
 * spec: { title, root: { label, children: [{ label, children?: [] }] } }
 */
function renderHierarchySvg(spec, palette) {
  const root = spec.root;
  const children = Array.isArray(root?.children)
    ? root.children.filter((c) => c && isMeaningful(c.label)).slice(0, 5)
    : [];
  if (!root || !isMeaningful(root.label) || children.length === 0) return '';
  const width = 940;
  const padX = 28;
  const colW = (width - padX * 2 - (children.length - 1) * 14) / children.length;
  const parts = [];

  const rootLines = wrapLines(root.label || 'Root', 28, 2);
  const rootH = 48;
  const rootW = 240;
  const rootX = width / 2 - rootW / 2;
  const rootY = 60;

  parts.push(`<rect x="${rootX}" y="${rootY}" width="${rootW}" height="${rootH}" rx="8" fill="${palette.primary}"/>`);
  parts.push(
    renderTextLines(rootLines, width / 2, rootY + 22, 15, {
      fontSize: 13,
      fill: '#FFFFFF',
      weight: '700',
      anchor: 'middle',
    })
  );

  const busY = rootY + rootH + 22;
  parts.push(`<line x1="${width / 2}" y1="${rootY + rootH}" x2="${width / 2}" y2="${busY}" stroke="${palette.secondary}" stroke-width="2"/>`);

  let maxBottom = busY + 100;
  const firstCx = padX + colW / 2;
  const lastCx = padX + (children.length - 1) * (colW + 14) + colW / 2;
  if (children.length > 1) {
    parts.push(`<line x1="${firstCx}" y1="${busY}" x2="${lastCx}" y2="${busY}" stroke="${palette.secondary}" stroke-width="2"/>`);
  }

  children.forEach((child, idx) => {
    const cx = padX + idx * (colW + 14) + colW / 2;
    const boxX = padX + idx * (colW + 14);
    const boxY = busY + 18;
    const color = SERIES_COLORS[idx % SERIES_COLORS.length];
    const cLines = wrapLines(child.label || `Group ${idx + 1}`, Math.max(12, Math.floor(colW / 8)), 2);
    const boxH = Math.max(44, 18 + cLines.length * 15);

    parts.push(`<line x1="${cx}" y1="${busY}" x2="${cx}" y2="${boxY}" stroke="${palette.secondary}" stroke-width="2"/>`);
    parts.push(`<rect x="${boxX}" y="${boxY}" width="${colW}" height="${boxH}" rx="7" fill="${color}"/>`);
    parts.push(
      renderTextLines(cLines, cx, boxY + 20, 15, {
        fontSize: 12,
        fill: '#FFFFFF',
        weight: '700',
        anchor: 'middle',
      })
    );

    let subY = boxY + boxH + 14;
    const grandChildren = Array.isArray(child.children) ? child.children.slice(0, 6) : [];
    for (const gc of grandChildren) {
      const gcLabel = typeof gc === 'string' ? gc : gc?.label || '';
      const gcLines = wrapLines(gcLabel, Math.max(12, Math.floor(colW / 7.5)), 2);
      const gcH = Math.max(32, 12 + gcLines.length * 14);
      parts.push(`<line x1="${cx}" y1="${subY - 14}" x2="${cx}" y2="${subY}" stroke="${color}" stroke-width="1.2"/>`);
      parts.push(`<rect x="${boxX + 4}" y="${subY}" width="${colW - 8}" height="${gcH}" rx="6" fill="${palette.surface}" stroke="${color}" stroke-width="1"/>`);
      parts.push(
        renderTextLines(gcLines, cx, subY + 15, 13, {
          fontSize: 10.5,
          fill: palette.text,
          anchor: 'middle',
        })
      );
      subY += gcH + 10;
    }
    if (subY > maxBottom) maxBottom = subY;
  });

  return wrapSvgShell(width, maxBottom + 16, spec.title || 'Hierarchy Diagram', palette, parts.join('\n'));
}

/**
 * 7. Comparison Chart / Matrix
 * spec: { title, columns: ['Option A', 'Option B'], rows: [{ feature, values: [] }] }
 */
function renderComparisonSvg(spec, palette) {
  const columns = Array.isArray(spec.columns) ? spec.columns.filter(isMeaningful).slice(0, 4) : [];
  const rows = Array.isArray(spec.rows)
    ? spec.rows
        .filter((r) => r && isMeaningful(r.feature) && Array.isArray(r.values) && r.values.some(isMeaningful))
        .slice(0, 10)
    : [];
  if (columns.length < 2 || rows.length === 0) return '';

  const width = 900;
  const padX = 28;
  const featW = 240;
  const colW = (width - padX * 2 - featW) / columns.length;
  let curY = 60;
  const parts = [];

  // Header
  parts.push(`<rect x="${padX}" y="${curY}" width="${width - padX * 2}" height="38" rx="6" fill="${palette.primary}"/>`);
  parts.push(`<text x="${padX + 14}" y="${curY + 24}" font-family="Inter, sans-serif" font-size="12" font-weight="700" fill="#FFFFFF">Criteria</text>`);
  columns.forEach((col, i) => {
    const x = padX + featW + i * colW + colW / 2;
    parts.push(`<text x="${x}" y="${curY + 24}" text-anchor="middle" font-family="Inter, sans-serif" font-size="12" font-weight="700" fill="#FFFFFF">${escapeXml(col)}</text>`);
  });
  curY += 42;

  rows.forEach((r, rIdx) => {
    const fLines = wrapLines(r.feature || '', 28, 2);
    const valLinesList = columns.map((_, cIdx) => wrapLines(String(r.values?.[cIdx] ?? '-'), Math.max(12, Math.floor(colW / 7.5)), 2));
    const maxLines = Math.max(fLines.length, ...valLinesList.map((l) => l.length));
    const rowH = Math.max(34, 16 + maxLines * 15);
    const bg = rIdx % 2 === 0 ? palette.surface : '#FFFFFF';

    parts.push(`<rect x="${padX}" y="${curY}" width="${width - padX * 2}" height="${rowH}" fill="${bg}" stroke="${palette.border}" stroke-width="0.8"/>`);
    parts.push(
      renderTextLines(fLines, padX + 12, curY + 20, 14, {
        fontSize: 11.5,
        fill: palette.text,
        weight: '600',
        anchor: 'start',
      })
    );
    valLinesList.forEach((vLines, cIdx) => {
      const x = padX + featW + cIdx * colW + colW / 2;
      parts.push(
        renderTextLines(vLines, x, curY + 20, 14, {
          fontSize: 11,
          fill: palette.muted,
          anchor: 'middle',
        })
      );
    });
    curY += rowH;
  });

  return wrapSvgShell(width, curY + 22, spec.title || 'Comparison', palette, parts.join('\n'));
}

/**
 * 8. Bar Chart
 * spec: { title, unit?, bars: [{ label, value }] }
 */
function renderBarChartSvg(spec, palette) {
  const bars = Array.isArray(spec.bars) ? spec.bars.filter((b) => b && b.label).slice(0, 10) : [];
  if (bars.length === 0) return '';
  const maxVal = Math.max(1, ...bars.map((b) => Number(b.value) || 0));
  const width = 860;
  const height = 400;
  const chartX = 72;
  const chartY = 66;
  const chartW = width - chartX - 36;
  const chartH = 240;
  const parts = [];

  for (let i = 0; i <= 4; i += 1) {
    const gy = chartY + chartH - (chartH * i) / 4;
    const val = Math.round((maxVal * i) / 4);
    parts.push(`<line x1="${chartX}" y1="${gy}" x2="${chartX + chartW}" y2="${gy}" stroke="${palette.border}" stroke-dasharray="3 3"/>`);
    parts.push(`<text x="${chartX - 10}" y="${gy + 4}" text-anchor="end" font-family="Inter, sans-serif" font-size="10.5" fill="${palette.muted}">${val}</text>`);
  }

  const slotW = chartW / bars.length;
  const barW = Math.min(64, slotW * 0.58);

  bars.forEach((b, idx) => {
    const val = Number(b.value) || 0;
    const bh = (val / maxVal) * chartH;
    const bx = chartX + idx * slotW + (slotW - barW) / 2;
    const by = chartY + chartH - bh;
    const color = SERIES_COLORS[idx % SERIES_COLORS.length];

    parts.push(`<rect x="${bx}" y="${by}" width="${barW}" height="${bh}" rx="5" fill="${color}"/>`);
    parts.push(`<text x="${bx + barW / 2}" y="${by - 7}" text-anchor="middle" font-family="Inter, sans-serif" font-size="11" font-weight="700" fill="${palette.text}">${val}${escapeXml(spec.unit || '')}</text>`);
    parts.push(
      renderTextLines(wrapLines(b.label || '', 12, 2), bx + barW / 2, chartY + chartH + 18, 13, {
        fontSize: 10.5,
        fill: palette.muted,
        anchor: 'middle',
      })
    );
  });

  return wrapSvgShell(width, height, spec.title || 'Bar Chart', palette, parts.join('\n'));
}

/**
 * 9. Pie / Donut Chart
 * spec: { title, slices: [{ label, value }] }
 */
function renderPieChartSvg(spec, palette) {
  const slices = Array.isArray(spec.slices) ? spec.slices.filter((s) => s && s.label).slice(0, 8) : [];
  if (slices.length === 0) return '';
  const total = Math.max(1, slices.reduce((s, x) => s + Math.max(0, Number(x.value) || 0), 0));
  const width = 820;
  const height = Math.max(360, 110 + slices.length * 32);
  const cx = 200;
  const cy = height / 2 + 12;
  const r = 125;
  const parts = [];

  let angle = -Math.PI / 2;
  slices.forEach((sl, idx) => {
    const val = Math.max(0, Number(sl.value) || 0);
    const frac = val / total;
    const nextAngle = angle + frac * Math.PI * 2;
    const x1 = cx + r * Math.cos(angle);
    const y1 = cy + r * Math.sin(angle);
    const x2 = cx + r * Math.cos(nextAngle);
    const y2 = cy + r * Math.sin(nextAngle);
    const largeArc = frac > 0.5 ? 1 : 0;
    const color = SERIES_COLORS[idx % SERIES_COLORS.length];

    if (slices.length === 1) {
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}"/>`);
    } else {
      parts.push(
        `<path d="M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z" fill="${color}" stroke="#FFFFFF" stroke-width="2"/>`
      );
    }

    const ly = 86 + idx * 32;
    const pct = `${(frac * 100).toFixed(1)}%`;
    parts.push(`<rect x="380" y="${ly - 11}" width="14" height="14" rx="3" fill="${color}"/>`);
    parts.push(
      renderTextLines(wrapLines(`${sl.label} (${pct})`, 40, 1), 404, ly, 14, {
        fontSize: 12,
        fill: palette.text,
        weight: '600',
        anchor: 'start',
      })
    );
    angle = nextAngle;
  });

  parts.push(`<circle cx="${cx}" cy="${cy}" r="54" fill="#FFFFFF"/>`);
  return wrapSvgShell(width, height, spec.title || 'Distribution', palette, parts.join('\n'));
}

/**
 * 10. Infographic Cards
 * spec: { title, cards: [{ metric, label, detail? }] }
 */
function renderInfographicSvg(spec, palette) {
  const cards = Array.isArray(spec.cards) ? spec.cards.filter((c) => c && (c.metric || c.label)).slice(0, 6) : [];
  if (cards.length === 0) return '';
  const cols = Math.min(3, cards.length);
  const width = 900;
  const padX = 28;
  const gap = 16;
  const cardW = (width - padX * 2 - gap * (cols - 1)) / cols;
  const rows = Math.ceil(cards.length / cols);
  const cardH = 128;
  const height = 76 + rows * (cardH + 16);
  const parts = [];

  cards.forEach((c, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const x = padX + col * (cardW + gap);
    const y = 62 + row * (cardH + 16);
    const color = SERIES_COLORS[idx % SERIES_COLORS.length];

    parts.push(`<rect x="${x}" y="${y}" width="${cardW}" height="${cardH}" rx="10" fill="${palette.surface}" stroke="${palette.border}" stroke-width="1.2"/>`);
    parts.push(`<rect x="${x}" y="${y}" width="${cardW}" height="5" rx="3" fill="${color}"/>`);
    parts.push(`<text x="${x + 16}" y="${y + 42}" font-family="Inter, sans-serif" font-size="24" font-weight="800" fill="${color}">${escapeXml(c.metric || '')}</text>`);
    parts.push(
      renderTextLines(wrapLines(c.label || '', 26, 2), x + 16, y + 66, 15, {
        fontSize: 12.5,
        fill: palette.text,
        weight: '700',
        anchor: 'start',
      })
    );
    if (c.detail) {
      parts.push(
        renderTextLines(wrapLines(c.detail, 30, 2), x + 16, y + 96, 13, {
          fontSize: 10.5,
          fill: palette.muted,
          anchor: 'start',
        })
      );
    }
  });

  return wrapSvgShell(width, height, spec.title || 'Key Highlights', palette, parts.join('\n'));
}

/**
 * 11. Circular Life-Cycle / Closed-Loop Diagram
 * spec: { title, center?, stages: [{ step?, label, detail? }] }
 */
function renderCycleSvg(spec, palette) {
  const stages = Array.isArray(spec.stages)
    ? spec.stages.filter((st) => st && isMeaningful(st.label)).slice(0, 10)
    : [];
  if (stages.length < 2) return '';

  const width = 920;
  const height = 620;
  const cx = width / 2;
  const cy = height / 2 + 18;
  const rx = 275;
  const ry = 205;
  const parts = [];

  // Background cycle ring
  parts.push(
    `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="none" stroke="${palette.border}" stroke-width="2.5" stroke-dasharray="6 5"/>`
  );

  // Center label
  const centerLines = wrapLines(spec.center || spec.title || 'Cycle', 18, 3);
  const centerH = Math.max(76, 28 + centerLines.length * 16);
  parts.push(
    `<rect x="${cx - 88}" y="${cy - centerH / 2}" width="176" height="${centerH}" rx="18" fill="${palette.primary}" stroke="#FFFFFF" stroke-width="3"/>`
  );
  parts.push(
    renderTextLines(centerLines, cx, cy - ((centerLines.length - 1) * 15) / 2 + 4, 15, {
      fontSize: 13,
      fill: '#FFFFFF',
      weight: '700',
      anchor: 'middle',
    })
  );

  // Place stage nodes around the ellipse
  stages.forEach((st, idx) => {
    const angle = -Math.PI / 2 + (idx / stages.length) * Math.PI * 2;
    const nx = cx + rx * Math.cos(angle);
    const ny = cy + ry * Math.sin(angle);
    const color = SERIES_COLORS[idx % SERIES_COLORS.length];

    // Directional arc arrow to next stage
    const nextAngle = -Math.PI / 2 + ((idx + 1) / stages.length) * Math.PI * 2;
    const midAngle = angle + (nextAngle - angle) * 0.5;
    const ax1 = cx + rx * Math.cos(angle + 0.18);
    const ay1 = cy + ry * Math.sin(angle + 0.18);
    const ax2 = cx + rx * Math.cos(midAngle + 0.12);
    const ay2 = cy + ry * Math.sin(midAngle + 0.12);
    parts.push(
      `<line x1="${ax1.toFixed(1)}" y1="${ay1.toFixed(1)}" x2="${ax2.toFixed(1)}" y2="${ay2.toFixed(1)}" stroke="${palette.secondary}" stroke-width="2" marker-end="url(#arrow)"/>`
    );

    const boxW = 148;
    const titleText = `${st.step || idx + 1}. ${st.label || ''}`;
    const titleLines = wrapLines(titleText, 18, 2);
    const detailLines = st.detail ? wrapLines(st.detail, 22, 2) : [];
    const boxH = Math.max(50, 20 + titleLines.length * 14 + detailLines.length * 13);
    const bx = Math.max(16, Math.min(width - boxW - 16, nx - boxW / 2));
    const by = Math.max(54, Math.min(height - boxH - 14, ny - boxH / 2));

    parts.push(
      `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${boxW}" height="${boxH}" rx="9" fill="#FFFFFF" stroke="${color}" stroke-width="2"/>`
    );
    parts.push(
      `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${boxW}" height="6" rx="4" fill="${color}"/>`
    );
    parts.push(
      renderTextLines(titleLines, bx + boxW / 2, by + 22, 14, {
        fontSize: 11.5,
        fill: palette.text,
        weight: '700',
        anchor: 'middle',
      })
    );
    if (detailLines.length) {
      parts.push(
        renderTextLines(detailLines, bx + boxW / 2, by + 24 + titleLines.length * 14, 13, {
          fontSize: 10,
          fill: palette.muted,
          anchor: 'middle',
        })
      );
    }
  });

  return wrapSvgShell(width, height, spec.title || 'Life Cycle Diagram', palette, parts.join('\n'));
}

const RENDERERS = {
  roadmap: renderRoadmapSvg,
  mindmap: renderMindMapSvg,
  flowchart: renderFlowchartSvg,
  architecture: renderArchitectureSvg,
  timeline: renderTimelineSvg,
  hierarchy: renderHierarchySvg,
  comparison: renderComparisonSvg,
  bar_chart: renderBarChartSvg,
  pie_chart: renderPieChartSvg,
  infographic: renderInfographicSvg,
  cycle: renderCycleSvg,
};

/**
 * Render a structured diagram spec into a valid standalone SVG string.
 */
export function renderDiagramSvg(spec = {}, palette = DEFAULT_PALETTE) {
  const type = String(spec.type || 'flowchart').toLowerCase().replace(/[\s-]+/g, '_');
  const renderer = RENDERERS[type] || renderFlowchartSvg;
  const mergedPalette = { ...DEFAULT_PALETTE, ...(palette || {}) };
  return renderer(spec, mergedPalette);
}

export const SUPPORTED_DIAGRAM_TYPES = Object.keys(RENDERERS);
