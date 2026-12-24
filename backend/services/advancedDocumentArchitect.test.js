import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import {
  DOCUMENT_STUDIO_AI_TIMEOUT_MS,
  SECTION_BATCH_SIZE,
  SECTION_GENERATION_CONCURRENCY,
  areHeadingsSemanticallyDuplicate,
  balanceUnderfilledFinalPage,
  callAiWithFallback,
  computeDynamicWordBudget,
  computeIncrementalEnrichmentPlan,
  computeOutlineMaxTokens,
  deduplicateSections,
  ensureMandatoryConclusionPlan,
  extractRequestedSections,
  fetchBiographicalGrounding,
  generateAdvancedDocument,
  hasConclusionSection,
  hasCustomEndingRequest,
  isInstructionOnlyHeading,
  isPlaceholderText,
  runWithBoundedConcurrency,
  selectVisualStrategyForSection,
  stripLeadingFigureLabel,
  stripLeadingSectionNumber,
  validateAndSanitizeDocument,
  verifySectionCoverage,
} from './advancedDocumentArchitect.js';
import { DEFAULT_GEMINI_TIMEOUT_MS, completeGeminiChat } from './geminiService.js';
import { completeOllamaChat } from './ollamaService.js';
import {
  buildDocumentHtml,
  findChromeExecutable,
  measurePdfPageOccupancy,
  renderHtmlToPdfWithChrome,
} from './documentHtmlRenderer.js';

function makeParagraph(seed, wordCount = 35) {
  const words = [];
  for (let i = 0; i < wordCount; i += 1) {
    words.push(`${seed}-${i + 1}`);
  }
  return `${words.join(' ')}.`;
}

function buildMockAiCaller({
  outlineSections,
  wordsPerSection = 45,
  omitFromOutline = false,
  chapters = null,
  compressionBehavior = 'tighten',
  callsLog = [],
} = {}) {
  return async ({ messages }) => {
    const sys = String(messages?.[0]?.content || '');
    const usr = String(messages?.[1]?.content || '');
    callsLog.push({ sys, usr });

    // Strict lossless compression pass
    if (sys.includes('STRICT LOSSLESS COMPRESSION')) {
      const payload = JSON.parse(usr);
      if (compressionBehavior === 'drop-section') {
        return {
          text: JSON.stringify({ sections: payload.sections.slice(0, -1) }),
          provider: 'mock',
          model: 'mock-model',
        };
      }
      const tightened = payload.sections.map((s) => ({
        heading: s.heading,
        summary: s.summary || `Summary of ${s.heading}`,
        paragraphs: [makeParagraph(`tight-${s.heading.toLowerCase().replace(/\W+/g, '')}`, 18)],
        bullets: ['Concise takeaway'],
      }));
      return {
        text: JSON.stringify({ sections: tightened }),
        provider: 'mock',
        model: 'mock-model',
      };
    }

    // Hierarchical chapter outline (>10 pages)
    if (sys.includes('major chapters')) {
      const chList = chapters || [
        { heading: 'Foundations and Context', focus: 'Scope and goals' },
        { heading: 'Architecture and Design', focus: 'Core design' },
        { heading: 'Implementation Strategy', focus: 'Execution details' },
        { heading: 'Operations and Validation', focus: 'Testing and rollout' },
        { heading: 'Outcomes and Governance', focus: 'Metrics and closure' },
      ];
      return {
        text: JSON.stringify({
          title: 'Comprehensive Enterprise Architecture Guide',
          subtitle: 'Structured technical overview',
          executiveSummary: 'A comprehensive multi-chapter technical document.',
          chapters: chList,
        }),
        provider: 'mock',
        model: 'mock-model',
      };
    }

    // Chapter expansion
    if (sys.includes('Expand Chapter')) {
      const headingMatch = usr.match(/Expand chapter:\s*(.+)/);
      const chName = headingMatch ? headingMatch[1].trim() : 'Chapter';
      return {
        text: JSON.stringify({
          sections: [
            {
              heading: `${chName} — Overview`,
              purpose: `Core overview for ${chName}`,
              keyPoints: ['Context', 'Key concepts'],
              diagramType: 'none',
            },
            {
              heading: `${chName} — Implementation`,
              purpose: `Applied patterns for ${chName}`,
              keyPoints: ['Patterns', 'Verification'],
              diagramType: 'none',
            },
          ],
        }),
        provider: 'mock',
        model: 'mock-model',
      };
    }

    // Batched section writing (fast parallel path)
    if (sys.includes('BATCH SECTION WRITER')) {
      const lines = sys.split('\n').filter((l) => /^\d+\.\s+Heading:\s*"/.test(l));
      const headings = lines.map((l) => l.match(/Heading:\s*"([^"]+)"/)?.[1]).filter(Boolean);
      return {
        text: JSON.stringify({
          sections: headings.map((heading) => {
            const token = heading.toLowerCase().replace(/[^a-z0-9]+/g, '') || 'sec';
            return {
              heading,
              summary: `Key insight on ${heading}.`,
              paragraphs: [makeParagraph(token, wordsPerSection)],
              bullets: [`Core point for ${heading}`, `Practical note on ${heading}`],
              callout: null,
              codeBlock: null,
              table: null,
            };
          }),
        }),
        provider: 'mock',
        model: 'mock-model',
      };
    }

    // Section writing
    if (sys.includes('You are writing Section')) {
      const headingMatch = usr.match(/Write section:\s*(.+)/);
      const heading = headingMatch ? headingMatch[1].trim() : 'Untitled Section';
      const token = heading.toLowerCase().replace(/[^a-z0-9]+/g, '') || 'sec';
      return {
        text: JSON.stringify({
          heading,
          summary: `Key insight on ${heading}.`,
          paragraphs: [makeParagraph(token, wordsPerSection)],
          bullets: [`Core point for ${heading}`, `Practical note on ${heading}`],
          callout: null,
          codeBlock: null,
          table: null,
        }),
        provider: 'mock',
        model: 'mock-model',
      };
    }

    // Standard outline (<= 10 pages)
    const planned = omitFromOutline
      ? outlineSections.slice(0, Math.max(1, outlineSections.length - 2))
      : outlineSections;
    return {
      text: JSON.stringify({
        title: 'AI Technical Guide',
        subtitle: 'Structured summary',
        executiveSummary: 'Focused overview covering every requested section concisely.',
        sections: planned.map((h) => ({
          heading: h,
          purpose: `Explain ${h}`,
          keyPoints: [`${h} basics`, `${h} practice`],
          diagramType: 'none',
        })),
      }),
      provider: 'mock',
      model: 'mock-model',
    };
  };
}

test('extractRequestedSections parses numbered lists, bullets, markdown headings, and inline clauses', () => {
  const prompt = `Create a 5-page report with these sections:
1. Executive Summary
2. Market Landscape
3. Product Architecture
- Security Controls
- Cost Breakdown
## Future Roadmap
Do not add filler.`;
  const sections = extractRequestedSections(prompt);
  assert.deepEqual(sections, [
    'Executive Summary',
    'Market Landscape',
    'Product Architecture',
    'Security Controls',
    'Cost Breakdown',
    'Future Roadmap',
  ]);
});

test('extractRequestedSections parses inline comma-separated clauses and deduplicates', () => {
  const prompt =
    'Write a technical guide covering authentication, authorization, caching, and observability. Keep it under 5 pages.';
  const sections = extractRequestedSections(prompt);
  assert.deepEqual(sections, ['authentication', 'authorization', 'caching', 'observability']);
});

test('hasCustomEndingRequest detects explicit no-conclusion instructions', () => {
  assert.equal(hasCustomEndingRequest('Write a guide with no conclusion, end with References.'), true);
  assert.equal(hasCustomEndingRequest('Without a conclusion, summarize APIs.'), true);
  assert.equal(hasCustomEndingRequest('Create a 5-page report on renewable energy.'), false);
});

test('ensureMandatoryConclusionPlan appends Conclusion unless custom ending requested', () => {
  const base = [{ heading: 'Intro' }, { heading: 'Details' }];
  const withConc = ensureMandatoryConclusionPlan(base, 'Create a report on cloud security');
  assert.equal(withConc[withConc.length - 1].heading, 'Conclusion');

  const withoutConc = ensureMandatoryConclusionPlan(base, 'Create a report without a conclusion');
  assert.equal(hasConclusionSection(withoutConc), false);

  const reordered = ensureMandatoryConclusionPlan(
    [{ heading: 'Intro' }, { heading: 'Conclusion' }, { heading: 'Appendix' }],
    'Create a report'
  );
  assert.equal(reordered[reordered.length - 1].heading, 'Conclusion');
});

test('verifySectionCoverage detects covered and missing required headings accurately', () => {
  const generated = [
    { heading: '1. Executive Summary', summary: '' },
    { heading: 'Database Architecture & Indexing', summary: '' },
    { heading: 'Security Hardening Controls', summary: '' },
    { heading: 'Conclusion', summary: '' },
  ];
  const reqs = ['Executive Summary', 'Database Architecture', 'Monitoring & Alerts', 'Security Controls'];
  const cov = verifySectionCoverage(generated, reqs);
  assert.equal(cov.allCovered, false);
  assert.deepEqual(cov.covered, ['Executive Summary', 'Database Architecture', 'Security Controls']);
  assert.deepEqual(cov.missing, ['Monitoring & Alerts']);
});

test('computeDynamicWordBudget removes old 240-word floor for dense 5-page requests', () => {
  const budget = computeDynamicWordBudget({
    requestedPages: 5,
    sectionCount: 10,
    detailLevel: 'comprehensive',
    diagramCount: 1,
    hasDedicatedToc: false,
  });
  assert.equal(budget.tightBudget, true);
  assert.ok(budget.wordsPerSection < 240, `Expected <240 words/section, got ${budget.wordsPerSection}`);
  assert.ok(budget.wordsPerSection >= 45);
});

test('Test A: 5 pages max with 9 explicit sections keeps all 9 + Conclusion and respects <= 5 PDF pages', async () => {
  const reqSections = [
    'Project Overview',
    'System Architecture',
    'Authentication Flow',
    'Database Schema',
    'API Endpoints',
    'Security Controls',
    'Testing Strategy',
    'Deployment Pipeline',
    'Monitoring Plan',
  ];
  const prompt = `Create a 5-page technical specification with these sections:\n${reqSections
    .map((s, i) => `${i + 1}. ${s}`)
    .join('\n')}`;

  const doc = await generateAdvancedDocument({
    instructions: prompt,
    requestedPages: 5,
    detailLevel: 'comprehensive',
    _aiCaller: buildMockAiCaller({
      outlineSections: reqSections,
      wordsPerSection: 35,
      omitFromOutline: true, // intentionally omit 2 from AI outline to prove recovery
    }),
  });

  // All 9 mandatory sections + Conclusion MUST be present
  assert.equal(doc.metadata.sectionCoverage.allCovered, true);
  assert.deepEqual(doc.metadata.missingSections, []);
  assert.equal(doc.metadata.hasConclusion, true);
  assert.equal(doc.sections[doc.sections.length - 1].heading, 'Conclusion');

  // When Chrome is installed locally, verify REAL rendered PDF page count <= 5
  if (findChromeExecutable()) {
    assert.equal(doc.metadata.pageLimitVerified, true);
    assert.ok(
      doc.metadata.actualPages <= 5,
      `Expected actual PDF <= 5 pages, got ${doc.metadata.actualPages}`
    );
    assert.equal(doc.metadata.pageLimitSatisfied, true);
    assert.equal(doc.metadata.pageLimitExceeded, false);
  }
});

test('Test B: 10 pages max detailed document preserves all sections and respects hard maximum', async () => {
  const reqSections = [
    'Problem Statement',
    'Literature Review',
    'Data Collection',
    'Model Architecture',
    'Training Pipeline',
    'Evaluation Metrics',
    'Error Analysis',
    'Deployment Notes',
  ];
  const doc = await generateAdvancedDocument({
    instructions: `Create a detailed 10-page guide covering:\n${reqSections.map((s) => `- ${s}`).join('\n')}`,
    requestedPages: 10,
    detailLevel: 'detailed',
    _aiCaller: buildMockAiCaller({ outlineSections: reqSections, wordsPerSection: 120 }),
    _measurePagesFn: async () => 8,
  });

  assert.equal(doc.metadata.actualPages, 8);
  assert.equal(doc.metadata.maxPages, 10);
  assert.equal(doc.metadata.pageLimitSatisfied, true);
  assert.equal(doc.metadata.sectionCoverage.allCovered, true);
  assert.equal(doc.metadata.hasConclusion, true);
});

test('Test C: 20 pages max comprehensive uses hierarchical chapters and guarantees Conclusion & coverage', async () => {
  const callsLog = [];
  const prompt = `Create a 20-page comprehensive handbook covering:
1. Executive Overview
2. Regulatory Compliance
3. Disaster Recovery`;
  const doc = await generateAdvancedDocument({
    instructions: prompt,
    requestedPages: 20,
    detailLevel: 'comprehensive',
    _aiCaller: buildMockAiCaller({ wordsPerSection: 90, callsLog }),
    _measurePagesFn: async () => 18,
  });

  assert.ok(callsLog.some((c) => c.sys.includes('major chapters')));
  assert.equal(doc.metadata.actualPages, 18);
  assert.equal(doc.metadata.pageLimitSatisfied, true);
  assert.equal(doc.metadata.sectionCoverage.allCovered, true);
  assert.equal(doc.metadata.hasConclusion, true);
});

test('Test D: short content with 10-page selection does NOT trigger filler expansion', async () => {
  const callsLog = [];
  const doc = await generateAdvancedDocument({
    instructions: 'Write a short brief covering:\n- Purpose\n- Quick Steps',
    requestedPages: 10,
    detailLevel: 'brief',
    _aiCaller: buildMockAiCaller({
      outlineSections: ['Purpose', 'Quick Steps'],
      wordsPerSection: 40,
      callsLog,
    }),
    _measurePagesFn: async () => 3,
  });

  // Must NOT call any continuation/expansion prompt
  assert.equal(
    callsLog.some((c) => c.sys.includes('below the requested')),
    false
  );
  assert.equal(doc.sections.length, 3); // Purpose, Quick Steps, Conclusion
  assert.equal(doc.metadata.actualPages, 3);
  assert.equal(doc.metadata.maxPages, 10);
  assert.equal(doc.metadata.pageLimitSatisfied, true);
  assert.equal(doc.metadata.hasConclusion, true);
});

test('Test E: custom page limit (3 pages) triggers compression and succeeds without losing sections', async () => {
  const measureCalls = [];
  const doc = await generateAdvancedDocument({
    instructions: 'Create a 3-page summary covering:\n1. Goal\n2. Plan\n3. Risks',
    requestedPages: 3,
    detailLevel: 'standard',
    _aiCaller: buildMockAiCaller({
      outlineSections: ['Goal', 'Plan', 'Risks'],
      wordsPerSection: 150,
    }),
    _measurePagesFn: async (_candidate, density) => {
      measureCalls.push(density);
      if (density === 'standard') return 5;
      if (density === 'comfortable') return 4;
      if (density === 'balanced') return 4;
      if (density === 'tight' && measureCalls.length === 4) return 4;
      return 3; // after AI compression
    },
  });

  assert.deepEqual(measureCalls.slice(0, 4), ['standard', 'comfortable', 'balanced', 'tight']);
  assert.equal(doc.metadata.actualPages, 3);
  assert.equal(doc.metadata.maxPages, 3);
  assert.equal(doc.metadata.pageLimitSatisfied, true);
  assert.equal(doc.metadata.densityProfile, 'tight');
  assert.equal(doc.metadata.sectionCoverage.allCovered, true);
  assert.equal(doc.metadata.hasConclusion, true);
});

test('Test F: unachievable page limit reports honest warning and never silently drops mandatory sections', async () => {
  const reqSections = ['Alpha', 'Beta', 'Gamma', 'Delta'];
  const doc = await generateAdvancedDocument({
    instructions: `Write a guide with sections:\n${reqSections.map((s) => `- ${s}`).join('\n')}`,
    requestedPages: 2,
    detailLevel: 'detailed',
    _aiCaller: buildMockAiCaller({
      outlineSections: reqSections,
      wordsPerSection: 80,
      compressionBehavior: 'drop-section', // simulate bad AI trying to drop a section
    }),
    _measurePagesFn: async () => 4,
  });

  assert.equal(doc.metadata.pageLimitExceeded, true);
  assert.equal(doc.metadata.pageLimitSatisfied, false);
  assert.match(doc.metadata.limitWarning, /exceeding the requested 2-page maximum/i);
  assert.equal(doc.metadata.sectionCoverage.allCovered, true);
  assert.equal(doc.metadata.hasConclusion, true);
  assert.equal(doc.sections.length, 5); // 4 required + Conclusion preserved intact
});

test('buildDocumentHtml densityProfile tight keeps body font readable (>= 9pt) and avoids dedicated TOC page', async () => {
  const sampleDoc = {
    title: 'Density Check',
    subtitle: 'Readable compaction test',
    categoryId: 'technical_documentation',
    designProfile: {
      categoryName: 'Technical Documentation',
      palette: {
        primary: '#1E3A8A',
        secondary: '#3B82F6',
        accent: '#0EA5E9',
        surface: '#F8FAFC',
        border: '#CBD5E1',
        text: '#0F172A',
        muted: '#475569',
        calloutBg: '#EFF6FF',
      },
      typography: {
        bodySize: 10.5,
        h1Size: 16,
        lineHeight: 1.5,
      },
    },
    sections: Array.from({ length: 9 }, (_, i) => ({
      heading: `Section ${i + 1}`,
      summary: 'Brief summary.',
      paragraphs: [makeParagraph(`p${i}`, 25)],
      bullets: ['Key point'],
    })),
  };

  const tightHtml = await buildDocumentHtml(sampleDoc, {
    allowExternalPortrait: false,
    densityProfile: 'tight',
  });
  const bodySizeMatch = tightHtml.match(/body\s*\{[\s\S]*?font-size:\s*([\d.]+)pt/);
  assert.ok(bodySizeMatch, 'body font-size rule must exist');
  assert.ok(Number(bodySizeMatch[1]) >= 9, `body font must stay >= 9pt, got ${bodySizeMatch[1]}pt`);
  assert.equal(tightHtml.includes('class="toc-page"'), false, 'tight mode must use inline TOC to save a page');
  assert.equal(tightHtml.includes('class="toc-inline"'), true);

  if (findChromeExecutable()) {
    const pdfBuf = await renderHtmlToPdfWithChrome(tightHtml);
    const pdf = await PDFDocument.load(pdfBuf);
    assert.ok(pdf.getPageCount() <= 4, `Expected tight 9-section PDF <= 4 pages, got ${pdf.getPageCount()}`);
  }
});

test('computeOutlineMaxTokens scales dynamically for 10+ mandatory sections with bounded cap', () => {
  assert.equal(computeOutlineMaxTokens(0), 4096);
  assert.equal(computeOutlineMaxTokens(5), 4096);
  assert.ok(computeOutlineMaxTokens(10) >= 5248);
  assert.ok(computeOutlineMaxTokens(11) >= 5568);
  assert.equal(computeOutlineMaxTokens(50), 8192);
});

test('main outline, chapter outline, and sub-outline all pass dynamic maxTokens and jsonMode: true', async () => {
  const seenCalls = [];
  const baseCaller = buildMockAiCaller({
    outlineSections: Array.from({ length: 10 }, (_, i) => `Topic ${i + 1}`),
    wordsPerSection: 40,
  });
  const trackingCaller = async (params) => {
    seenCalls.push({
      sys: String(params.messages?.[0]?.content || ''),
      maxTokens: params.maxTokens,
      jsonMode: params.jsonMode,
    });
    return baseCaller(params);
  };

  const reqPrompt = `Create a 5-page guide with sections:\n${Array.from(
    { length: 10 },
    (_, i) => `${i + 1}. Topic ${i + 1}`
  ).join('\n')}`;

  await generateAdvancedDocument({
    instructions: reqPrompt,
    requestedPages: 5,
    _aiCaller: trackingCaller,
    _measurePagesFn: async () => 5,
  });

  const mainOutlineCall = seenCalls.find((c) => c.sys.includes('Return ONLY valid JSON with this schema'));
  assert.ok(mainOutlineCall, 'Main outline call must occur');
  assert.equal(mainOutlineCall.jsonMode, true);
  assert.ok(mainOutlineCall.maxTokens >= 5248, `Expected >=5248 tokens, got ${mainOutlineCall.maxTokens}`);

  const chapterCalls = [];
  const chapterCaller = async (params) => {
    chapterCalls.push({
      sys: String(params.messages?.[0]?.content || ''),
      maxTokens: params.maxTokens,
      jsonMode: params.jsonMode,
    });
    return baseCaller(params);
  };

  await generateAdvancedDocument({
    instructions: `Create a 20-page handbook:\n${Array.from({ length: 10 }, (_, i) => `- Topic ${i + 1}`).join('\n')}`,
    requestedPages: 20,
    _aiCaller: chapterCaller,
    _measurePagesFn: async () => 16,
  });

  const chOutlineCall = chapterCalls.find((c) => c.sys.includes('major chapters'));
  const subOutlineCalls = chapterCalls.filter((c) => c.sys.includes('Expand Chapter'));
  assert.ok(chOutlineCall, 'Chapter outline call must occur');
  assert.equal(chOutlineCall.jsonMode, true);
  assert.ok(chOutlineCall.maxTokens >= 5248);
  assert.ok(subOutlineCalls.length > 0, 'Sub-outline calls must occur');
  for (const sub of subOutlineCalls) {
    assert.equal(sub.jsonMode, true);
    assert.ok(sub.maxTokens >= 5248);
  }
});

test('completeGeminiChat preserves string return, enables responseMimeType, and reports MAX_TOKENS metadata', async () => {
  const prevFetch = globalThis.fetch;
  const prevKey = process.env.GEMINI_API_KEY;
  let capturedBody = null;
  let capturedMeta = null;

  process.env.GEMINI_API_KEY = 'test-dummy-key';
  globalThis.fetch = async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            finishReason: 'MAX_TOKENS',
            content: { parts: [{ text: '{"title":"Truncated' }] },
          },
        ],
        usageMetadata: {
          promptTokenCount: 628,
          candidatesTokenCount: 1349,
          thoughtsTokenCount: 695,
          totalTokenCount: 2672,
        },
      }),
    };
  };

  try {
    const out = await completeGeminiChat({
      model: 'gemini-3.5-flash',
      messages: [{ role: 'user', content: 'Outline' }],
      maxTokens: 2048,
      jsonMode: true,
      onMeta: (m) => {
        capturedMeta = m;
      },
    });
    assert.equal(out, '{"title":"Truncated');
    assert.equal(capturedBody.generationConfig.responseMimeType, 'application/json');
    assert.equal(capturedMeta.finishReason, 'MAX_TOKENS');
    assert.equal(capturedMeta.usageMetadata.thoughtsTokenCount, 695);
    assert.equal(capturedMeta.usageMetadata.candidatesTokenCount, 1349);

    // Backward-compatible default (jsonMode omitted)
    await completeGeminiChat({
      model: 'gemini-3.5-flash',
      messages: [{ role: 'user', content: 'Hello' }],
      maxTokens: 512,
    });
    assert.equal(capturedBody.generationConfig.responseMimeType, undefined);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});

test('completeOllamaChat preserves string return, enables format:json when requested, and reports done_reason', async () => {
  const prevFetch = globalThis.fetch;
  let capturedBody = null;
  let capturedMeta = null;

  globalThis.fetch = async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        done_reason: 'stop',
        prompt_eval_count: 500,
        eval_count: 820,
        message: { content: '{"title":"Ollama Outline","sections":[]}' },
      }),
    };
  };

  try {
    const out = await completeOllamaChat({
      ollamaUrl: 'http://127.0.0.1:11434',
      model: 'qwen2.5-coder:3b',
      messages: [{ role: 'user', content: 'Outline' }],
      maxTokens: 4096,
      jsonMode: true,
      onMeta: (m) => {
        capturedMeta = m;
      },
    });
    assert.equal(out, '{"title":"Ollama Outline","sections":[]}');
    assert.equal(capturedBody.format, 'json');
    assert.equal(capturedMeta.finishReason, 'stop');
    assert.equal(capturedMeta.usageMetadata.candidatesTokenCount, 820);

    await completeOllamaChat({
      ollamaUrl: 'http://127.0.0.1:11434',
      model: 'qwen2.5-coder:3b',
      messages: [{ role: 'user', content: 'Plain chat' }],
    });
    assert.equal(capturedBody.format, undefined);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('truncated outline triggers exactly one controlled retry with higher maxTokens and recovers all sections', async () => {
  const reqSections = [
    'Intro', 'HTML', 'CSS', 'JavaScript', 'React',
    'Node.js', 'SQL', 'Security', 'Deployment', 'Testing',
  ];
  const outlineAttempts = [];
  const baseCaller = buildMockAiCaller({ outlineSections: reqSections, wordsPerSection: 35 });

  const doc = await generateAdvancedDocument({
    instructions: `Create a 5-page Full Stack guide:\n${reqSections.map((s, i) => `${i + 1}. ${s}`).join('\n')}`,
    requestedPages: 5,
    _aiCaller: async (params) => {
      const sys = String(params.messages?.[0]?.content || '');
      if (sys.includes('Return ONLY valid JSON with this schema')) {
        outlineAttempts.push({
          maxTokens: params.maxTokens,
          temperature: params.temperature,
          jsonMode: params.jsonMode,
          userMsg: String(params.messages?.[1]?.content || ''),
        });
        if (outlineAttempts.length === 1) {
          return {
            text: '{"title":"Full Stack","sections":[{"heading":"Intro","purpose":"cut',
            provider: 'gemini',
            model: 'gemini-3.5-flash',
            finishReason: 'MAX_TOKENS',
          };
        }
      }
      return baseCaller(params);
    },
    _measurePagesFn: async () => 5,
  });

  assert.equal(outlineAttempts.length, 2, 'Must perform exactly one controlled retry');
  assert.equal(outlineAttempts[0].jsonMode, true);
  assert.equal(outlineAttempts[1].jsonMode, true);
  assert.ok(outlineAttempts[1].maxTokens > outlineAttempts[0].maxTokens);
  assert.match(outlineAttempts[1].userMsg, /truncated before completing the JSON/i);
  assert.equal(doc.metadata.sectionCoverage.allCovered, true);
  assert.equal(doc.metadata.hasConclusion, true);
  assert.equal(doc.metadata.pageLimitSatisfied, true);
});

test('outline retry failure distinguishes MAX_TOKENS truncation, malformed JSON, and provider errors', async () => {
  // 1. MAX_TOKENS twice -> OUTLINE_TRUNCATED
  await assert.rejects(
    () =>
      generateAdvancedDocument({
        instructions: 'Create a 5-page guide:\n1. One\n2. Two',
        requestedPages: 5,
        _aiCaller: async () => ({
          text: '{"title":"Still cut',
          provider: 'gemini',
          model: 'gemini-3.5-flash',
          finishReason: 'MAX_TOKENS',
        }),
        _measurePagesFn: async () => 3,
      }),
    (err) => {
      assert.equal(err.code, 'OUTLINE_TRUNCATED');
      assert.match(err.message, /output token limit/i);
      assert.match(err.message, /gemini\/gemini-3\.5-flash/);
      return true;
    }
  );

  // 2. Malformed JSON with finishReason STOP -> OUTLINE_INVALID_JSON
  await assert.rejects(
    () =>
      generateAdvancedDocument({
        instructions: 'Create a 5-page guide:\n1. One\n2. Two',
        requestedPages: 5,
        _aiCaller: async () => ({
          text: 'not valid json at all',
          provider: 'gemini',
          model: 'gemini-3.5-flash',
          finishReason: 'STOP',
        }),
        _measurePagesFn: async () => 3,
      }),
    (err) => {
      assert.equal(err.code, 'OUTLINE_INVALID_JSON');
      assert.match(err.message, /Failed to parse document outline JSON/i);
      return true;
    }
  );

  // 3. Provider error on retry propagates clearly instead of being masked as JSON error
  let calls = 0;
  await assert.rejects(
    () =>
      generateAdvancedDocument({
        instructions: 'Create a 5-page guide:\n1. One\n2. Two',
        requestedPages: 5,
        _aiCaller: async () => {
          calls += 1;
          if (calls === 1) {
            return {
              text: '{"title":"Cut',
              provider: 'gemini',
              model: 'gemini-3.5-flash',
              finishReason: 'MAX_TOKENS',
            };
          }
          const e = new Error('AI service is temporarily busy. Please try again in a moment.');
          e.status = 503;
          throw e;
        },
        _measurePagesFn: async () => 3,
      }),
    (err) => {
      assert.equal(err.status, 503);
      assert.match(err.message, /temporarily busy/i);
      return true;
    }
  );
});

test('completeGeminiChat preserves 45s default timeout and creates independent timeout signals per 503 retry', async () => {
  assert.equal(DEFAULT_GEMINI_TIMEOUT_MS, 45000);
  const prevFetch = globalThis.fetch;
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-dummy-key';

  const seenSignals = [];
  let attempt = 0;
  globalThis.fetch = async (_url, init) => {
    attempt += 1;
    seenSignals.push(init.signal);
    if (attempt === 1) {
      return {
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        body: { cancel: async () => {} },
        json: async () => ({ error: { message: 'busy' } }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }],
      }),
    };
  };

  try {
    const out = await completeGeminiChat({
      model: 'gemini-3.5-flash',
      messages: [{ role: 'user', content: 'Hi' }],
      retryDelayMs: 5,
    });
    assert.equal(out, 'ok');
    assert.equal(seenSignals.length, 2);
    assert.ok(seenSignals[0] instanceof AbortSignal);
    assert.ok(seenSignals[1] instanceof AbortSignal);
    assert.notEqual(
      seenSignals[0],
      seenSignals[1],
      'Each 503 retry attempt must receive its own fresh independent timeout signal'
    );

    // Custom timeoutMs is honored (triggers TimeoutError quickly when exceeded)
    globalThis.fetch = async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      });

    await assert.rejects(
      () =>
        completeGeminiChat({
          model: 'gemini-3.5-flash',
          messages: [{ role: 'user', content: 'Slow' }],
          timeoutMs: 25,
        }),
      (err) => err?.name === 'TimeoutError'
    );

    // User AbortSignal cancels immediately with AbortError
    const userController = new AbortController();
    setTimeout(() => userController.abort(), 15);
    await assert.rejects(
      () =>
        completeGeminiChat({
          model: 'gemini-3.5-flash',
          messages: [{ role: 'user', content: 'Cancel me' }],
          timeoutMs: 5000,
          signal: userController.signal,
        }),
      (err) => err?.name === 'AbortError'
    );
  } finally {
    globalThis.fetch = prevFetch;
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});

test('callAiWithFallback uses 90s timeout, retries transient TimeoutError once, and never retries user AbortError', async () => {
  assert.equal(DOCUMENT_STUDIO_AI_TIMEOUT_MS, 90000);

  // 1. Transient TimeoutError -> single retry succeeds and preserves 90s timeoutMs
  const seenTimeouts = [];
  let calls = 0;
  const recovered = await callAiWithFallback({
    settings: { defaultModel: 'qwen2.5-coder:3b' },
    messages: [{ role: 'user', content: 'Write section 5' }],
    stageLabel: 'section 5 (Frontend Frameworks)',
    _getProviderFn: () => 'gemini',
    _completeAiFn: async (opts) => {
      calls += 1;
      seenTimeouts.push(opts.timeoutMs);
      if (calls === 1) {
        const t = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        throw t;
      }
      return '{"heading":"Frontend Frameworks","paragraphs":["Recovered cleanly"]}';
    },
  });
  assert.equal(calls, 2);
  assert.deepEqual(seenTimeouts, [90000, 90000]);
  assert.equal(recovered.provider, 'gemini');
  assert.match(recovered.text, /Recovered cleanly/);

  // 2. Persistent TimeoutError across both attempts -> clear sanitized stage error
  let failCalls = 0;
  await assert.rejects(
    () =>
      callAiWithFallback({
        settings: { defaultModel: 'qwen2.5-coder:3b' },
        messages: [{ role: 'user', content: 'Write section 5' }],
        stageLabel: 'section 5 (Frontend Frameworks)',
        _getProviderFn: () => 'gemini',
        _completeAiFn: async () => {
          failCalls += 1;
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        },
      }),
    (err) => {
      assert.equal(err.code, 'DOCUMENT_AI_TIMEOUT');
      assert.equal(err.status, 504);
      assert.match(err.message, /section 5 \(Frontend Frameworks\)/i);
      assert.match(err.message, /gemini\//i);
      return true;
    }
  );
  assert.equal(failCalls, 2, 'Must stop after exactly one retry');

  // 3. User-triggered AbortError -> ZERO retries
  let abortCalls = 0;
  const userController = new AbortController();
  await assert.rejects(
    () =>
      callAiWithFallback({
        settings: { defaultModel: 'qwen2.5-coder:3b' },
        messages: [{ role: 'user', content: 'Cancel' }],
        signal: userController.signal,
        _getProviderFn: () => 'gemini',
        _completeAiFn: async () => {
          abortCalls += 1;
          userController.abort();
          const e = new Error('Aborted');
          e.name = 'AbortError';
          throw e;
        },
      }),
    (err) => err?.name === 'AbortError'
  );
  assert.equal(abortCalls, 1, 'Must never retry user cancellation');

  // 4. Gemini 429 quota error still falls back cleanly to Ollama
  const fbRes = await callAiWithFallback({
    settings: { ollamaUrl: 'http://127.0.0.1:11434', defaultModel: 'qwen2.5-coder:3b' },
    messages: [{ role: 'user', content: 'Fallback' }],
    _getProviderFn: () => 'gemini',
    _completeAiFn: async () => {
      const e = new Error('Free-tier AI request limit reached');
      e.status = 429;
      throw e;
    },
    _resolveFallbackFn: async () => 'qwen2.5-coder:3b',
    _completeOllamaFn: async () => '{"ok":true}',
  });
  assert.equal(fbRes.provider, 'ollama-fallback');
  assert.equal(fbRes.model, 'qwen2.5-coder:3b');
});

test('areHeadingsSemanticallyDuplicate catches duplicate intros without collapsing distinct topics', () => {
  assert.equal(
    areHeadingsSemanticallyDuplicate(
      '1. Introduction to Full Stack Development',
      'Introduction to Full Stack Web Development'
    ),
    true
  );
  assert.equal(
    areHeadingsSemanticallyDuplicate(
      'Introduction to Full Stack Development',
      '13. Introduction to Full Stack Development'
    ),
    true
  );
  assert.equal(
    areHeadingsSemanticallyDuplicate('Conclusion', 'Conclusion and Key Takeaways'),
    true
  );

  // Distinct topics MUST remain distinct
  assert.equal(
    areHeadingsSemanticallyDuplicate('Authentication and Security', 'Authorization and Security'),
    false
  );
  assert.equal(
    areHeadingsSemanticallyDuplicate('Frontend Frameworks', 'Backend Frameworks'),
    false
  );
  assert.equal(
    areHeadingsSemanticallyDuplicate('HTML and Semantic Markup', 'CSS and Responsive Design'),
    false
  );
  assert.equal(
    areHeadingsSemanticallyDuplicate('JavaScript Fundamentals', 'TypeScript Fundamentals'),
    false
  );
});

test('deduplicateSections merges duplicate intro sections, keeps Conclusion last, and preserves distinct order', () => {
  const input = [
    { heading: '1. Introduction to Full Stack Development', paragraphs: ['Core intro content.'], bullets: [] },
    { heading: 'Conclusion', paragraphs: ['Closing remarks.'], bullets: [] },
    { heading: 'HTML and Semantic Markup', paragraphs: ['Semantic tags improve accessibility.'], bullets: [] },
    { heading: '11. Introduction to Full Stack Web Development', paragraphs: ['Unique client-server detail.'], bullets: ['Takeaway A'] },
    { heading: '13. Introduction to Full Stack Development', paragraphs: ['Core intro content.'], bullets: [] },
  ];
  const notes = [];
  const out = deduplicateSections(input, { notes });
  assert.deepEqual(
    out.map((s) => s.heading),
    ['Introduction to Full Stack Development', 'HTML and Semantic Markup', 'Conclusion']
  );
  assert.ok(notes.length >= 2);
  assert.equal(out[0].paragraphs.includes('Unique client-server detail.'), true);
  assert.equal(out[0].bullets.includes('Takeaway A'), true);
});

test('extractRequestedSections does not add fuzzy inline duplicates when explicit list is present', () => {
  const prompt = `Create a 5-page Full Stack Web Development guide covering HTML, CSS, JavaScript, and Security with these sections:
1. Introduction to Full Stack Development
2. HTML and Semantic Markup
3. CSS and Responsive Design
4. JavaScript Fundamentals
5. Frontend Frameworks
6. Backend APIs and Node.js
7. Databases and SQL
8. Authentication and Security
9. Deployment and DevOps
10. Testing and Performance Optimization`;
  const reqs = extractRequestedSections(prompt);
  assert.equal(reqs.length, 10);
  assert.equal(reqs[0], 'Introduction to Full Stack Development');
  assert.equal(reqs[9], 'Testing and Performance Optimization');
});

test('validateAndSanitizeDocument strips AI placeholder instructions and duplicate figure labels', () => {
  assert.equal(
    isPlaceholderText('Concise substantive paragraph explaining what full stack development entails.'),
    true
  );
  assert.equal(isPlaceholderText('Key point 1'), true);
  assert.equal(isPlaceholderText('1 sentence summary for continuity'), true);
  assert.equal(
    isPlaceholderText('Full stack engineers build client interfaces, backend APIs, and database schemas.'),
    false
  );
  assert.equal(stripLeadingFigureLabel('Figure 1: Figure: System Architecture'), 'System Architecture');
  assert.equal(stripLeadingSectionNumber('11. Introduction to Full Stack Web Development'), 'Introduction to Full Stack Web Development');

  const validated = validateAndSanitizeDocument({
    sections: [
      {
        heading: '1. Overview',
        summary: '1 sentence summary for continuity',
        paragraphs: [
          'Concise substantive paragraph explaining what full stack development entails.',
          'Modern web apps separate presentation, API orchestration, and persistent storage.',
        ],
        bullets: ['Key point 1', 'Use semantic HTML elements for accessibility'],
        diagram: {
          caption: 'Figure 1: Figure: Web Stack Layers',
          explanation: 'Brief explanation describing the layers here',
          spec: {
            type: 'architecture',
            title: 'Web Stack Layers',
            layers: [{ name: 'Client', components: ['Browser'] }],
          },
        },
      },
    ],
  });

  const sec = validated.sections[0];
  assert.equal(sec.heading, 'Overview');
  assert.equal(sec.summary, '');
  assert.deepEqual(sec.paragraphs, ['Modern web apps separate presentation, API orchestration, and persistent storage.']);
  assert.deepEqual(sec.bullets, ['Use semantic HTML elements for accessibility']);
  assert.equal(sec.diagram.caption, 'Web Stack Layers');
});

test('Full Stack 10-section 5-page end-to-end pipeline removes duplicate intros, syncs TOC, and ends with Conclusion', async () => {
  const reqSections = [
    'Introduction to Full Stack Development',
    'HTML and Semantic Markup',
    'CSS and Responsive Design',
    'JavaScript Fundamentals',
    'Frontend Frameworks',
    'Backend APIs and Node.js',
    'Databases and SQL',
    'Authentication and Security',
    'Deployment and DevOps',
    'Testing and Performance Optimization',
  ];
  const prompt = `Create a 5-page Full Stack Web Development guide with these sections:\n${reqSections
    .map((s, i) => `${i + 1}. ${s}`)
    .join('\n')}`;

  const doc = await generateAdvancedDocument({
    instructions: prompt,
    requestedPages: 5,
    language: 'english',
    detailLevel: 'standard',
    designStyle: 'modern',
    _aiCaller: async ({ messages }) => {
      const sys = String(messages?.[0]?.content || '');
      const usr = String(messages?.[1]?.content || '');
      if (sys.includes('Return ONLY valid JSON with this schema')) {
        // Deliberately inject duplicate intro sections (like real PDF bug: #1, #11, #13)
        return {
          text: JSON.stringify({
            title: 'Full Stack Web Development Guide',
            subtitle: 'Core Concepts from Frontend to Deployment',
            executiveSummary: 'A practical overview of full stack web engineering.',
            sections: [
              ...reqSections.map((h) => ({ heading: h, purpose: `Explain ${h}`, keyPoints: [`${h} core`], diagramType: 'none' })),
              { heading: 'Introduction to Full Stack Web Development', purpose: 'Duplicate intro', keyPoints: ['dup'], diagramType: 'none' },
              { heading: 'Conclusion', purpose: 'Wrap up', keyPoints: ['summary'], diagramType: 'none' },
              { heading: '13. Introduction to Full Stack Development', purpose: 'Another dup intro', keyPoints: ['dup2'], diagramType: 'none' },
            ],
          }),
          provider: 'mock',
          model: 'mock-model',
          finishReason: 'STOP',
        };
      }
      const m = usr.match(/Write section:\s*(.+)/);
      const heading = m ? m[1].trim() : 'Section';
      return {
        text: JSON.stringify({
          heading,
          summary: `${heading} provides core engineering concepts.`,
          paragraphs: [
            'Concise substantive paragraph explaining this topic for learners.',
            `${heading} enables maintainable, secure, and responsive web applications in real teams.`,
          ],
          bullets: ['Key point 1', `Apply ${heading} best practices in production projects.`],
        }),
        provider: 'mock',
        model: 'mock-model',
        finishReason: 'STOP',
      };
    },
    _measurePagesFn: async () => 5,
  });

  // 1. No duplicate intro sections (exactly 10 requested + 1 Conclusion = 11)
  assert.equal(doc.sections.length, 11);
  assert.equal(
    doc.sections.filter((s) => /introduction/i.test(s.heading)).length,
    1,
    'Must contain exactly one Introduction section'
  );
  // 2. All 10 requested sections present in exact user order
  assert.deepEqual(doc.sections.slice(0, 10).map((s) => s.heading), reqSections);
  // 3. Conclusion strictly last
  assert.equal(doc.sections[doc.sections.length - 1].heading, 'Conclusion');
  // 4. TOC matches final section list 1-to-1
  assert.deepEqual(
    doc.tableOfContents.map((t) => t.heading),
    doc.sections.map((s) => s.heading)
  );
  // 5. No placeholder instructions survived
  for (const s of doc.sections) {
    assert.equal(s.paragraphs.some((p) => isPlaceholderText(p)), false);
    assert.equal(s.bullets.some((b) => isPlaceholderText(b)), false);
  }

  // 6. Rendered HTML checks: restored reference cover page on Page 1, inline TOC card, no double figure label
  const html = await buildDocumentHtml(doc, { allowExternalPortrait: false });
  assert.equal(html.includes('class="cover-page"'), true, 'Restored dedicated cover page must be present');
  assert.equal(html.includes('@page :first'), true, 'Cover page must use zero page margin');
  assert.equal(html.includes('class="cover-summary-card"'), true);
  assert.equal(html.includes('class="toc-page"'), false, '5-page doc must use compact inline TOC');
  assert.equal(html.includes('class="toc-inline"'), true);
  assert.equal(/Figure\s*\d*:\s*Figure/i.test(html), false);
});

test('isInstructionOnlyHeading filters prompt instructions out of requested sections and TOC', () => {
  assert.equal(isInstructionOnlyHeading('Include charts'), true);
  assert.equal(isInstructionOnlyHeading('Create an attractive cover'), true);
  assert.equal(isInstructionOnlyHeading('Clearly label assumptions'), true);
  assert.equal(isInstructionOnlyHeading('Ensure 80% page fill'), true);
  assert.equal(isInstructionOnlyHeading('Do not duplicate sections'), true);

  assert.equal(isInstructionOnlyHeading('Smart City Concept'), false);
  assert.equal(isInstructionOnlyHeading('AI and IoT Technology'), false);
  assert.equal(isInstructionOnlyHeading('Business and Revenue Model'), false);
  assert.equal(isInstructionOnlyHeading('Competitor Analysis'), false);
  assert.equal(isInstructionOnlyHeading('Financial Roadmap'), false);
  assert.equal(isInstructionOnlyHeading('Conclusion'), false);

  const prompt = `NEON CITY — The Future of Smart Urban Living
1. Smart City Concept
2. AI and IoT Technology
3. Include charts
4. Create an attractive cover
5. Label assumptions
6. Business and Revenue Model
7. Competitor Analysis
8. Financial Roadmap`;
  const reqs = extractRequestedSections(prompt);
  assert.deepEqual(reqs, [
    'Smart City Concept',
    'AI and IoT Technology',
    'Business and Revenue Model',
    'Competitor Analysis',
    'Financial Roadmap',
  ]);
});

test('selectVisualStrategyForSection maps section themes to pure-SVG visuals without raster image generation', () => {
  const allowed = ['architecture', 'flowchart', 'infographic', 'pie_chart', 'bar_chart', 'comparison', 'roadmap', 'timeline'];
  assert.equal(
    selectVisualStrategyForSection({ heading: 'Smart City Concept' }, { allowedVisuals: allowed }).kind,
    'none'
  );
  assert.equal(
    selectVisualStrategyForSection({ heading: 'AI and IoT Technology' }, { allowedVisuals: allowed }).diagramType,
    'architecture'
  );
  assert.equal(
    selectVisualStrategyForSection({ heading: 'Product Features and Benefits' }, { allowedVisuals: allowed }).diagramType,
    'infographic'
  );
  const rev = selectVisualStrategyForSection({ heading: 'Business and Revenue Model' }, { allowedVisuals: allowed });
  assert.equal(rev.diagramType, 'pie_chart');
  assert.equal(rev.illustrativeData, true);
  assert.equal(
    selectVisualStrategyForSection({ heading: 'Competitor Analysis' }, { allowedVisuals: allowed }).diagramType,
    'comparison'
  );
  assert.equal(
    selectVisualStrategyForSection({ heading: 'Financial Roadmap' }, { allowedVisuals: allowed }).diagramType,
    'roadmap'
  );
  assert.equal(
    selectVisualStrategyForSection({ heading: 'Conclusion' }, { allowedVisuals: allowed }).kind,
    'none'
  );
});

test('Document Studio never generates raster images, drops broken image placeholders, and keeps SVG charts', async () => {
  const reqSections = [
    'Smart City Concept',
    'AI and IoT Technology',
    'Business and Revenue Model',
  ];

  const doc = await generateAdvancedDocument({
    instructions: reqSections.map((s, i) => `${i + 1}. ${s}`).join('\n'),
    requestedPages: 5,
    detailLevel: 'standard',
    _aiCaller: async ({ messages }) => {
      const sys = String(messages?.[0]?.content || '');
      const usr = String(messages?.[1]?.content || '');
      if (sys.includes('Return ONLY valid JSON with this schema')) {
        return {
          text: JSON.stringify({
            title: 'NEON CITY',
            subtitle: 'The Future of Smart Urban Living',
            executiveSummary: 'Proposal overview.',
            sections: [
              ...reqSections.map((h) => ({ heading: h, purpose: h, keyPoints: ['A'], diagramType: 'none' })),
              { heading: 'Include charts', purpose: 'bad instruction heading', keyPoints: ['x'], diagramType: 'none' },
            ],
          }),
          provider: 'mock',
          model: 'mock',
          finishReason: 'STOP',
        };
      }
      if (/incremental\s+enrichment/i.test(sys)) {
        return { text: JSON.stringify({ updates: [] }), provider: 'mock', model: 'mock', finishReason: 'STOP' };
      }
      const m = usr.match(/Write section:\s*(.+)/);
      const h = m ? m[1].trim() : 'Section';
      return {
        text: JSON.stringify({
          heading: h,
          summary: `${h} summary.`,
          paragraphs: [`${h} delivers measurable urban efficiency gains.`],
          bullets: [`Action item for ${h}`],
          diagramCaption: h.includes('Revenue') ? 'Projected Revenue Mix' : undefined,
          diagramSpec: h.includes('Revenue')
            ? { type: 'pie_chart', title: 'Projected Revenue Mix', slices: [{ label: 'SaaS', value: 60 }, { label: 'Services', value: 40 }] }
            : h.includes('IoT')
              ? { type: 'architecture', title: 'IoT Platform', layers: [{ name: 'Edge', components: ['Sensors'] }] }
              : undefined,
        }),
        provider: 'mock',
        model: 'mock',
        finishReason: 'STOP',
      };
    },
    _measurePagesFn: async () => 5,
  });

  assert.equal(doc.tableOfContents.some((t) => /include charts/i.test(t.heading)), false);
  assert.equal(doc.metadata.imageCount, 0);
  assert.ok(doc.metadata.diagramCount >= 1);
  const revSec = doc.sections.find((s) => /revenue/i.test(s.heading));
  assert.ok(revSec?.diagram?.caption);
  assert.match(revSec.diagram.caption, /illustrative assumption/i);
  assert.equal(doc.sections[doc.sections.length - 1].heading, 'Conclusion');

  // Empty/broken image placeholders are stripped cleanly by validateAndSanitizeDocument
  const sanitized = validateAndSanitizeDocument({
    sections: [
      {
        heading: 'Smart City Concept',
        paragraphs: ['Real content.'],
        image: { dataUrl: 'https://broken.example/placeholder.png' },
      },
    ],
  });
  assert.equal(sanitized.sections[0].image, null);
});

test('underfilled final page triggers enrichment pass and reports honest occupancy status', async () => {
  let occCall = 0;
  const doc = await generateAdvancedDocument({
    instructions: '1. Smart City Concept\n2. AI and IoT Technology\n3. Financial Roadmap',
    requestedPages: 5,
    detailLevel: 'standard',
    _aiCaller: async ({ messages }) => {
      const sys = String(messages?.[0]?.content || '');
      if (/incremental\s+enrichment/i.test(sys)) {
        return {
          text: JSON.stringify({
            updates: [
              {
                index: 0,
                addParagraphs: ['Expanded architectural analysis describing district-level energy grids and transit coordination.'],
                addBullets: ['Smart grid load balancing reduces peak demand.'],
              },
            ],
          }),
          provider: 'mock',
          model: 'mock',
          finishReason: 'STOP',
        };
      }
      return buildMockAiCaller({
        outlineSections: ['Smart City Concept', 'AI and IoT Technology', 'Financial Roadmap'],
        wordsPerSection: 45,
      })({ messages });
    },
    _measureOccupancyFn: async (candidate) => {
      const hasBreak = candidate.sections.some((s) => s.pageBreakBefore);
      const sec0Len = candidate.sections[0]?.paragraphs?.length || 0;
      if (hasBreak || sec0Len <= 1) {
        occCall += 1;
        return {
          pageCount: 5,
          coverExcluded: true,
          targetOccupancyPct: 80,
          densityProfile: 'standard',
          pages: [
            { pageNumber: 1, isCover: true, bottomFillPct: 68, bandFillPct: 35, occupancyPct: 68 },
            { pageNumber: 2, isCover: false, bottomFillPct: 92, bandFillPct: 78, occupancyPct: 92 },
            { pageNumber: 3, isCover: false, bottomFillPct: 90, bandFillPct: 75, occupancyPct: 90 },
            { pageNumber: 4, isCover: false, bottomFillPct: 88, bandFillPct: 74, occupancyPct: 88 },
            { pageNumber: 5, isCover: false, bottomFillPct: 24, bandFillPct: 18, occupancyPct: 24 },
          ],
          contentPages: [],
          underfilledPages: [{ pageNumber: 5, isCover: false, bottomFillPct: 24, bandFillPct: 18, occupancyPct: 24 }],
          minContentOccupancyPct: 24,
          lastContentOccupancyPct: 24,
          allContentPagesFilled80: false,
        };
      }
      return {
        pageCount: 5,
        coverExcluded: true,
        targetOccupancyPct: 80,
        densityProfile: 'standard',
        pages: [
          { pageNumber: 1, isCover: true, bottomFillPct: 68, bandFillPct: 35, occupancyPct: 68 },
          { pageNumber: 2, isCover: false, bottomFillPct: 93, bandFillPct: 80, occupancyPct: 93 },
          { pageNumber: 3, isCover: false, bottomFillPct: 91, bandFillPct: 77, occupancyPct: 91 },
          { pageNumber: 4, isCover: false, bottomFillPct: 89, bandFillPct: 75, occupancyPct: 89 },
          { pageNumber: 5, isCover: false, bottomFillPct: 84, bandFillPct: 68, occupancyPct: 84 },
        ],
        contentPages: [],
        underfilledPages: [],
        minContentOccupancyPct: 84,
        lastContentOccupancyPct: 84,
        allContentPagesFilled80: true,
      };
    },
  });

  assert.equal(doc.metadata.enrichmentAttempts, 1);
  assert.equal(doc.metadata.lastContentOccupancyPct, 84);
  assert.equal(doc.metadata.pageFillSatisfied, true);
  assert.equal(doc.metadata.limitWarning, null);

  const underfilledDoc = await generateAdvancedDocument({
    instructions: '1. Overview\n2. Plan',
    requestedPages: 5,
    detailLevel: 'standard',
    _aiCaller: async ({ messages }) => {
      const sys = String(messages?.[0]?.content || '');
      if (sys.includes('deepening underfilled content pages')) {
        return { text: JSON.stringify({ updates: [] }), provider: 'mock', model: 'mock', finishReason: 'STOP' };
      }
      return buildMockAiCaller({ outlineSections: ['Overview', 'Plan'], wordsPerSection: 30 })({ messages });
    },
    _measureOccupancyFn: async () => ({
      pageCount: 5,
      coverExcluded: true,
      targetOccupancyPct: 80,
      densityProfile: 'standard',
      pages: [
        { pageNumber: 1, isCover: true, bottomFillPct: 65, bandFillPct: 35, occupancyPct: 65 },
        { pageNumber: 5, isCover: false, bottomFillPct: 28, bandFillPct: 20, occupancyPct: 28 },
      ],
      contentPages: [{ pageNumber: 5, isCover: false, bottomFillPct: 28, bandFillPct: 20, occupancyPct: 28 }],
      underfilledPages: [{ pageNumber: 5, isCover: false, bottomFillPct: 28, bandFillPct: 20, occupancyPct: 28 }],
      minContentOccupancyPct: 28,
      lastContentOccupancyPct: 28,
      allContentPagesFilled80: false,
    }),
  });
  assert.equal(underfilledDoc.metadata.pageFillSatisfied, false);
  assert.match(underfilledDoc.metadata.limitWarning, /80%.*Page 5 \(28%\)/i);
});

test('measurePdfPageOccupancy measures real rendered Chrome PDF content pages with dedicated Page 1 cover excluded', async () => {
  if (!findChromeExecutable()) return;
  const html = await buildDocumentHtml(
    {
      title: 'Occupancy Test Doc',
      subtitle: 'Real Chrome Measurement',
      executiveSummary: 'Testing PDF content-page occupancy accuracy with restored cover page.',
      categoryId: 'business_report',
      sections: Array.from({ length: 6 }, (_, i) => ({
        heading: `Topic ${i + 1}`,
        summary: `Summary for topic ${i + 1}.`,
        paragraphs: [makeParagraph(`occ${i}`, 60)],
        bullets: [`Bullet A for ${i + 1}`, `Bullet B for ${i + 1}`],
      })),
      metadata: { maxPages: 5, requestedPages: 5, densityProfile: 'standard' },
    },
    { allowExternalPortrait: false, densityProfile: 'standard' }
  );
  assert.match(html, /class="cover-page"/);
  assert.match(html, /class="cover-summary-card"/);
  assert.match(html, /class="toc-inline"/);
  const buf = await renderHtmlToPdfWithChrome(html);
  const occ = await measurePdfPageOccupancy(buf, { densityProfile: 'standard', targetOccupancyPct: 80 });
  assert.ok(occ.pageCount >= 2);
  assert.equal(occ.coverExcluded, true);
  assert.equal(occ.pages[0].isCover, true);
  assert.equal(occ.contentPages.length, occ.pageCount - 1);
  assert.ok(occ.contentPages[0].occupancyPct >= 60, `Expected Page 2 content occupancy >=60%, got ${occ.contentPages[0].occupancyPct}%`);
});

test('computeIncrementalEnrichmentPlan scales small word-count steps to actual deficit', () => {
  const tiny = computeIncrementalEnrichmentPlan({ pageCount: 5, targetPages: 5, lastContentOccupancyPct: 74 });
  assert.ok(tiny.targetTotalWords <= 75 && tiny.maxSections === 1);

  const medium = computeIncrementalEnrichmentPlan({ pageCount: 5, targetPages: 5, lastContentOccupancyPct: 58 });
  assert.ok(medium.targetTotalWords <= 130 && medium.maxSections === 2);

  const large = computeIncrementalEnrichmentPlan({ pageCount: 5, targetPages: 5, lastContentOccupancyPct: 35 });
  assert.ok(large.targetTotalWords <= 200 && large.maxSections === 2);

  assert.equal(isPlaceholderText('Diagram Title (Illustrative Assumption)'), true);
});

test('balanceUnderfilledFinalPage moves cohesive section cleanly and rejects worse penultimate page drops', async () => {
  const sections = [
    { heading: 'Intro' },
    { heading: 'Tech' },
    { heading: 'Competitor Analysis' },
    { heading: 'Financial Roadmap' },
    { heading: 'Conclusion' },
  ];
  const baseOcc = {
    pageCount: 5,
    underfilledPages: [{ pageNumber: 5, occupancyPct: 47 }],
    minContentOccupancyPct: 47,
    lastContentOccupancyPct: 47,
    allContentPagesFilled80: false,
  };

  // Case 1: Redistribution balances both P4 (84%) and P5 (89%) -> ACCEPTED
  const okRes = await balanceUnderfilledFinalPage({
    sections,
    buildCandidateDoc: (s) => ({ sections: s }),
    targetPages: 5,
    currentOccupancy: baseOcc,
    measureOccupancy: async (cand) => {
      if (cand.sections[2].pageBreakBefore) {
        return {
          pageCount: 5,
          underfilledPages: [],
          minContentOccupancyPct: 84,
          lastContentOccupancyPct: 89,
          allContentPagesFilled80: true,
        };
      }
      return {
        pageCount: 6, // overflowing candidate rejected
        underfilledPages: [],
        minContentOccupancyPct: 80,
        lastContentOccupancyPct: 80,
        allContentPagesFilled80: false,
      };
    },
  });
  assert.equal(okRes.applied, true);
  assert.equal(okRes.movedSectionHeading, 'Competitor Analysis');
  assert.equal(okRes.occupancy.allContentPagesFilled80, true);

  // Case 2: Redistribution creates a second underfilled page (P4 drops to 34%) -> REJECTED
  const badRes = await balanceUnderfilledFinalPage({
    sections,
    buildCandidateDoc: (s) => ({ sections: s }),
    targetPages: 5,
    currentOccupancy: baseOcc,
    measureOccupancy: async () => ({
      pageCount: 5,
      underfilledPages: [{ pageNumber: 4, occupancyPct: 34 }, { pageNumber: 5, occupancyPct: 80 }],
      minContentOccupancyPct: 34,
      lastContentOccupancyPct: 80,
      allContentPagesFilled80: false,
    }),
  });
  assert.equal(badRes.applied, false);
});

test('incremental enrichment stops and rolls back immediately before creating a sixth page', async () => {
  let occStep = 0;
  const doc = await generateAdvancedDocument({
    instructions: '1. Smart City Concept\n2. Financial Roadmap',
    requestedPages: 5,
    detailLevel: 'standard',
    _aiCaller: async ({ messages }) => {
      const sys = String(messages?.[0]?.content || '');
      if (/small,\s*incremental\s+enrichment/i.test(sys)) {
        return {
          text: JSON.stringify({
            updates: [
              { index: 0, addParagraphs: ['First safe concrete paragraph adding architectural depth.'] },
              { index: 1, addParagraphs: ['Second paragraph that would spill onto page six.'] },
            ],
          }),
          provider: 'mock',
          model: 'mock',
          finishReason: 'STOP',
        };
      }
      return buildMockAiCaller({ outlineSections: ['Smart City Concept', 'Financial Roadmap'], wordsPerSection: 35 })({ messages });
    },
    _measureOccupancyFn: async (candidate) => {
      const sec0Len = candidate.sections[0]?.paragraphs?.length || 0;
      const sec1Len = candidate.sections[1]?.paragraphs?.length || 0;
      occStep += 1;
      if (sec1Len >= 2) {
        // Simulate 6th page overflow -> must be rolled back!
        return {
          pageCount: 6,
          coverExcluded: true,
          targetOccupancyPct: 80,
          densityProfile: 'standard',
          pages: [],
          contentPages: [],
          underfilledPages: [],
          minContentOccupancyPct: 20,
          lastContentOccupancyPct: 20,
          allContentPagesFilled80: false,
        };
      }
      if (sec0Len >= 2) {
        return {
          pageCount: 5,
          coverExcluded: true,
          targetOccupancyPct: 80,
          densityProfile: 'standard',
          pages: [],
          contentPages: [],
          underfilledPages: [],
          minContentOccupancyPct: 84,
          lastContentOccupancyPct: 86,
          allContentPagesFilled80: true,
        };
      }
      return {
        pageCount: 5,
        coverExcluded: true,
        targetOccupancyPct: 80,
        densityProfile: 'standard',
        pages: [],
        contentPages: [],
        underfilledPages: [{ pageNumber: 5, occupancyPct: 55 }],
        minContentOccupancyPct: 55,
        lastContentOccupancyPct: 55,
        allContentPagesFilled80: false,
      };
    },
  });

  // First update kept, second overflowing update never landed; stays at exact 5 pages!
  assert.equal(doc.metadata.actualPages, 5);
  assert.equal(doc.metadata.pageFillSatisfied, true);
  assert.equal(doc.sections[0].paragraphs.length, 2);
  assert.equal(doc.sections[1].paragraphs.length, 1);
  assert.ok(occStep >= 2);
});

test('runWithBoundedConcurrency caps parallel workers, preserves order, and honors AbortSignal', async () => {
  let active = 0;
  let peak = 0;
  const out = await runWithBoundedConcurrency([10, 20, 30, 40, 50], 2, async (v) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 15));
    active -= 1;
    return v * 2;
  });
  assert.deepEqual(out, [20, 40, 60, 80, 100]);
  assert.equal(peak, 2);

  const controller = new AbortController();
  let started = 0;
  await assert.rejects(
    () =>
      runWithBoundedConcurrency(
        [1, 2, 3, 4],
        2,
        async (v) => {
          started += 1;
          controller.abort();
          return v;
        },
        controller.signal
      ),
    (err) => err?.name === 'AbortError'
  );
  assert.ok(started <= 2, `Should stop queueing after abort, started=${started}`);
});

test('batched parallel generation cuts API calls, preserves order, and falls back only for missing sections', async () => {
  assert.equal(SECTION_GENERATION_CONCURRENCY, 3);
  assert.equal(SECTION_BATCH_SIZE, 3);

  const reqSections = [
    'Smart City Concept',
    'AI and IoT Technology',
    'Product Features and Citizen Services',
    'Business and Revenue Model',
    'Competitor Analysis',
    'Financial Roadmap',
  ];
  let callCount = 0;
  let singleFallbackCalls = [];

  const doc = await generateAdvancedDocument({
    instructions: reqSections.map((s, i) => `${i + 1}. ${s}`).join('\n'),
    requestedPages: 5,
    detailLevel: 'standard',
    _aiCaller: async ({ messages }) => {
      callCount += 1;
      const sys = String(messages?.[0]?.content || '');
      const usr = String(messages?.[1]?.content || '');
      if (sys.includes('Return ONLY valid JSON with this schema')) {
        return {
          text: JSON.stringify({
            title: 'NEON CITY',
            subtitle: 'Smart Urban Living',
            executiveSummary: 'Proposal summary.',
            sections: reqSections.map((h) => ({ heading: h, purpose: h, keyPoints: ['A'], diagramType: 'none' })),
          }),
          provider: 'mock',
          model: 'mock',
          finishReason: 'STOP',
        };
      }
      if (sys.includes('BATCH SECTION WRITER')) {
        // Parse numbered headings requested in this batch
        const lines = sys.split('\n').filter((l) => /^\d+\.\s+Heading:\s*"/.test(l));
        const headings = lines.map((l) => l.match(/Heading:\s*"([^"]+)"/)?.[1]).filter(Boolean);
        // Intentionally omit the 2nd section in batch 1 to prove ONLY that missing section falls back!
        const returned = headings
          .filter((h) => h !== 'AI and IoT Technology')
          .map((h) => ({
            heading: h,
            summary: `${h} summary.`,
            paragraphs: [`${h} provides substantive urban value.`],
            bullets: [`Actionable step for ${h}`],
          }));
        return {
          text: JSON.stringify({ sections: returned }),
          provider: 'mock',
          model: 'mock',
          finishReason: 'STOP',
        };
      }
      if (sys.includes('You are writing Section')) {
        const m = usr.match(/Write section:\s*(.+)/);
        const h = m ? m[1].trim() : 'Section';
        singleFallbackCalls.push(h);
        return {
          text: JSON.stringify({
            heading: h,
            summary: `${h} summary.`,
            paragraphs: [`${h} recovered individually without regenerating siblings.`],
            bullets: [`Recovered bullet for ${h}`],
          }),
          provider: 'mock',
          model: 'mock',
          finishReason: 'STOP',
        };
      }
      return { text: JSON.stringify({ updates: [] }), provider: 'mock', model: 'mock', finishReason: 'STOP' };
    },
    _measurePagesFn: async () => 5,
  });

  // 7 sections total -> 1 outline + 3 batches ([0,1,2], [3,4,5], [6 single]) + 1 fallback for 'AI and IoT Technology' = 5 calls (vs 8 sequential!)
  assert.equal(callCount, 5);
  assert.deepEqual([...singleFallbackCalls].sort(), ['AI and IoT Technology', 'Conclusion']);
  assert.deepEqual(
    doc.sections.map((s) => s.heading),
    [...reqSections, 'Conclusion']
  );
  assert.equal(doc.metadata.performance.aiCallCount, 5);
  assert.equal(doc.metadata.performance.batchCount, 3);
  assert.equal(doc.metadata.performance.concurrencyLimit, 3);
  assert.ok(doc.metadata.performance.totalMs >= 0);
});

test('enrichment stops when shorter doc is already >=80% filled and rejects sparse extra-page spillover', async () => {
  let enrichCalls = 0;
  const wellFilled4Page = await generateAdvancedDocument({
    instructions: '1. Smart City Concept\n2. Financial Roadmap',
    requestedPages: 5,
    detailLevel: 'standard',
    _aiCaller: async ({ messages }) => {
      const sys = String(messages?.[0]?.content || '');
      if (/small,\s*incremental\s+enrichment/i.test(sys)) {
        enrichCalls += 1;
        return { text: JSON.stringify({ updates: [] }), provider: 'mock', model: 'mock', finishReason: 'STOP' };
      }
      return buildMockAiCaller({ outlineSections: ['Smart City Concept', 'Financial Roadmap'], wordsPerSection: 45 })({ messages });
    },
    _measureOccupancyFn: async () => ({
      pageCount: 4,
      coverExcluded: false,
      targetOccupancyPct: 80,
      densityProfile: 'standard',
      pages: [1, 2, 3, 4].map((p) => ({ pageNumber: p, isCover: false, bottomFillPct: 86, bandFillPct: 76, occupancyPct: 86 })),
      contentPages: [],
      underfilledPages: [],
      minContentOccupancyPct: 86,
      lastContentOccupancyPct: 86,
      allContentPagesFilled80: true,
    }),
  });
  assert.equal(enrichCalls, 0);
  assert.equal(wellFilled4Page.metadata.actualPages, 4);
  assert.equal(wellFilled4Page.metadata.pageFillSatisfied, true);
  assert.equal(wellFilled4Page.metadata.limitWarning, null);

  // Sparse spillover from 4 -> 5 pages (30% on Page 5) must be rolled back
  const noSpillDoc = await generateAdvancedDocument({
    instructions: '1. Smart City Concept\n2. Financial Roadmap',
    requestedPages: 5,
    detailLevel: 'standard',
    _aiCaller: async ({ messages }) => {
      const sys = String(messages?.[0]?.content || '');
      if (/small,\s*incremental\s+enrichment/i.test(sys)) {
        return {
          text: JSON.stringify({
            updates: [{ index: 0, addParagraphs: ['Update that would spill 30% onto page 5.'] }],
          }),
          provider: 'mock',
          model: 'mock',
          finishReason: 'STOP',
        };
      }
      return buildMockAiCaller({ outlineSections: ['Smart City Concept', 'Financial Roadmap'], wordsPerSection: 45 })({ messages });
    },
    _measureOccupancyFn: async (cand) => {
      if ((cand.sections[0]?.paragraphs?.length || 0) >= 2) {
        return {
          pageCount: 5,
          coverExcluded: false,
          targetOccupancyPct: 80,
          densityProfile: 'standard',
          pages: [
            { pageNumber: 5, isCover: false, bottomFillPct: 30, bandFillPct: 24, occupancyPct: 30 },
          ],
          contentPages: [],
          underfilledPages: [{ pageNumber: 5, isCover: false, bottomFillPct: 30, bandFillPct: 24, occupancyPct: 30 }],
          minContentOccupancyPct: 30,
          lastContentOccupancyPct: 30,
          allContentPagesFilled80: false,
        };
      }
      return {
        pageCount: 4,
        coverExcluded: false,
        targetOccupancyPct: 80,
        densityProfile: 'standard',
        pages: [{ pageNumber: 4, isCover: false, bottomFillPct: 68, bandFillPct: 60, occupancyPct: 68 }],
        contentPages: [{ pageNumber: 4, isCover: false, bottomFillPct: 68, bandFillPct: 60, occupancyPct: 68 }],
        underfilledPages: [{ pageNumber: 4, isCover: false, bottomFillPct: 68, bandFillPct: 60, occupancyPct: 68 }],
        minContentOccupancyPct: 68,
        lastContentOccupancyPct: 68,
        allContentPagesFilled80: false,
      };
    },
  });
  assert.equal(noSpillDoc.metadata.actualPages, 4);
  assert.equal(noSpillDoc.sections[0].paragraphs.length, 1);
});

test('buildDocumentHtml keeps section heading and italic summary together inside .section-head', async () => {
  const html = await buildDocumentHtml(
    {
      title: 'Split Guard Doc',
      sections: [{ heading: 'Business and Revenue Model', summary: 'Revenue streams and partner strategy.', paragraphs: ['Details.'] }],
      metadata: { maxPages: 5, requestedPages: 5 },
    },
    { allowExternalPortrait: false }
  );
  assert.match(html, /\.section-head\s*\{[^}]*break-inside:\s*avoid;[^}]*break-after:\s*avoid;/s);
  assert.match(html, /<div class="section-head">\s*<h2 class="section-heading">/s);
  assert.match(html, /\.section-summary\s*\{[^}]*break-inside:\s*avoid;/s);
});

test('validateAndSanitizeDocument labels unlabelled financial projections idempotently and balanceUnderfilledFinalPage works below targetPages', async () => {
  const firstPass = validateAndSanitizeDocument({
    sections: [
      {
        heading: 'Financial Roadmap',
        summary: 'Estimated investment and revenue.',
        paragraphs: ['Initial investments of $10 million are planned, targeting $480 million annual revenue.'],
        bullets: [],
      },
      {
        heading: 'Pricing Strategy',
        summary: 'Already labeled.',
        paragraphs: ['Illustrative assumption: starter plans are $20 per month.'],
        bullets: [],
      },
    ],
  });
  assert.match(firstPass.sections[0].paragraphs.join(' '), /illustrative assumptions/i);
  assert.equal(firstPass.sections[0].paragraphs.length, 2);
  assert.equal(firstPass.sections[1].paragraphs.length, 1);

  // Idempotent on second sanitization pass
  const secondPass = validateAndSanitizeDocument({ sections: firstPass.sections });
  assert.equal(secondPass.sections[0].paragraphs.length, 2);

  // Redistribution supports well-formed 4/5-page docs without adding a 5th page
  const res = await balanceUnderfilledFinalPage({
    sections: [{ heading: 'Intro' }, { heading: 'Tech' }, { heading: 'Business Model' }, { heading: 'Conclusion' }],
    buildCandidateDoc: (s) => ({ sections: s }),
    targetPages: 5,
    currentOccupancy: {
      pageCount: 4,
      underfilledPages: [{ pageNumber: 4, occupancyPct: 77 }],
      minContentOccupancyPct: 77,
      lastContentOccupancyPct: 77,
      allContentPagesFilled80: false,
    },
    measureOccupancy: async (cand) => ({
      pageCount: cand.sections[2].pageBreakBefore ? 4 : 5,
      underfilledPages: [],
      minContentOccupancyPct: 84,
      lastContentOccupancyPct: 88,
      allContentPagesFilled80: true,
    }),
  });
  assert.equal(res.applied, true);
  assert.equal(res.occupancy.pageCount, 4);
  assert.equal(res.occupancy.allContentPagesFilled80, true);
});

test('M6, L9, L14: Ollama fallback enforces timeout, omits Gemini model ID as preferredModel, and retry checks MAX_TOKENS', async () => {
  let seenPreferred = 'UNSET';
  const prevProvider = process.env.AI_PROVIDER;
  process.env.AI_PROVIDER = 'gemini';
  try {
    // M6 + L14: Quota triggers Ollama fallback with undefined preferredModel (not gemini-*) and timeoutMs fires 504
    await assert.rejects(
      () =>
        callAiWithFallback({
          settings: { ollamaUrl: 'http://127.0.0.1:11434', defaultModel: 'gemini-2.5-flash' },
          requestedModel: 'gemini-2.5-flash',
          messages: [{ role: 'user', content: 'Hi' }],
          timeoutMs: 25,
          stageLabel: 'section fallback test',
          _completeAiFn: async () => {
            const e = new Error('429 RESOURCE_EXHAUSTED');
            e.status = 429;
            throw e;
          },
          _resolveFallbackFn: async (_url, preferred) => {
            seenPreferred = preferred;
            return 'qwen2.5-coder:3b';
          },
          _completeOllamaFn: async ({ signal }) =>
            new Promise((_resolve, reject) => {
              signal?.addEventListener('abort', () => reject(signal.reason || new DOMException('Aborted', 'TimeoutError')));
            }),
        }),
      (err) => err?.code === 'DOCUMENT_AI_TIMEOUT' && err?.status === 504 && /ollama-fallback/.test(err.message)
    );
    assert.equal(seenPreferred, undefined);

    // M6: Caller AbortError on Ollama fallback propagates directly without wrapping as timeout
    const userCtrl = new AbortController();
    await assert.rejects(
      () =>
        callAiWithFallback({
          settings: { ollamaUrl: 'http://127.0.0.1:11434', defaultModel: 'gemini-2.5-flash' },
          requestedModel: 'gemini-2.5-flash',
          messages: [{ role: 'user', content: 'Hi' }],
          timeoutMs: 5000,
          signal: userCtrl.signal,
          _completeAiFn: async () => {
            const e = new Error('429 quota exceeded');
            e.status = 429;
            throw e;
          },
          _resolveFallbackFn: async () => 'qwen2.5-coder:3b',
          _completeOllamaFn: async ({ signal }) => {
            userCtrl.abort();
            const ae = new Error('User cancelled');
            ae.name = 'AbortError';
            if (signal?.aborted) throw ae;
            return 'never';
          },
        }),
      (err) => err?.name === 'AbortError'
    );

    // L9: Outline retry returning finishReason: MAX_TOKENS fails even if repair JSON parses
    let calls = 0;
    await assert.rejects(
      () =>
        generateAdvancedDocument({
          instructions: '1. Intro\n2. Details',
          requestedPages: 2,
          _aiCaller: async () => {
            calls += 1;
            return {
              text: JSON.stringify({ title: 'Cut', sections: [{ heading: 'Intro' }] }),
              provider: 'mock',
              model: 'mock',
              finishReason: 'MAX_TOKENS',
            };
          },
          _measurePagesFn: async () => 2,
        }),
      (err) => err?.code === 'OUTLINE_TRUNCATED'
    );
    assert.equal(calls, 2);
  } finally {
    if (prevProvider === undefined) delete process.env.AI_PROVIDER;
    else process.env.AI_PROVIDER = prevProvider;
  }
});

test('Low #3 & #4: biography portrait dataUri is sanitized and Wikipedia grounding rejects disallowed redirects', async () => {
  // Low #3: SVG/javascript portrait dataUri dropped; valid raster PNG kept
  const unsafeHtml = await buildDocumentHtml(
    {
      title: 'Bio Test',
      categoryId: 'biography',
      executiveSummary: 'Life overview.',
      sections: [{ heading: 'Early Life', paragraphs: ['Details.'] }],
    },
    {
      portrait: {
        dataUri: 'data:image/svg+xml;base64,PHN2Zy8+',
        attribution: 'Test',
      },
    }
  );
  assert.doesNotMatch(unsafeHtml, /image\/svg\+xml/i);
  assert.doesNotMatch(unsafeHtml, /class="cover-portrait-img"/);

  const safeHtml = await buildDocumentHtml(
    {
      title: 'Bio Test',
      categoryId: 'biography',
      executiveSummary: 'Life overview.',
      sections: [{ heading: 'Early Life', paragraphs: ['Details.'] }],
    },
    {
      portrait: {
        dataUri: 'data:image/png;base64,iVBORw0KGgo=',
        attribution: 'Wikimedia Test',
      },
    }
  );
  assert.match(safeHtml, /src="data:image\/png;base64,iVBORw0KGgo="/);

  // Low #4: fetchBiographicalGrounding blocks redirect to non-Wikimedia host
  let calls = 0;
  const blocked = await fetchBiographicalGrounding('Biography of Ada Lovelace', async (_url, opts) => {
    calls += 1;
    assert.equal(opts.redirect, 'manual');
    return {
      status: 302,
      ok: false,
      headers: { get: (k) => (k.toLowerCase() === 'location' ? 'https://evil.example/steal' : null) },
    };
  });
  assert.equal(blocked, '');
  assert.equal(calls, 1);

  // Low #2 & #5: inline palette colors sanitized & .cover-divider placed inside .cover-top
  const injHtml = await buildDocumentHtml(
    {
      title: 'Palette Guard',
      subtitle: 'Subtitle',
      categoryId: 'biography',
      executiveSummary: 'Summary.',
      designProfile: {
        categoryName: 'Biography',
        palette: {
          primary: 'red" onclick="alert(1)',
          secondary: '#111111',
          accent: '#D97706',
          surface: '#F8FAFC',
          calloutBg: '#EEF2FF',
          border: '#CBD5E1',
          text: '#0F172A',
          muted: '#64748B',
        },
        typography: {
          headingFont: 'Georgia, serif',
          bodyFont: 'Arial, sans-serif',
          monoFont: 'monospace',
          h1Size: 16,
          bodySize: 10,
          lineHeight: 1.5,
        },
      },
      sections: [{ heading: 'Section', paragraphs: ['Text.'] }],
    },
    { allowExternalPortrait: false }
  );
  assert.doesNotMatch(injHtml, /onclick="alert\(1\)/i);
  assert.match(injHtml, /<div class="cover-top">[\s\S]*?<div class="cover-divider"/);
});
