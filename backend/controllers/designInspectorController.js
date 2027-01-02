import crypto from 'node:crypto';
import {
  deleteDesignAudit,
  getAllSettings,
  getDesignAuditById,
  listDesignAudits,
  saveDesignAudit,
} from '../database/db.js';
import {
  completeAIChat,
  getActiveProvider,
  isQuotaError,
  resolveModelForProvider,
  resolveOllamaFallbackModel,
} from '../services/aiService.js';
import { completeOllamaChat } from '../services/ollamaService.js';
import {
  captureDesignPageScreenshots,
  discoverDesignInspectorPages,
  runDesignInspection,
} from '../services/designInspectorService.js';
import { normalizePerformanceSettings } from '../services/performanceService.js';
import {
  buildDesignPdfFilename,
  generateDesignReportPdfBuffer,
} from '../services/designReportPdfService.js';

const JOB_TTL_MS = 30 * 60 * 1000;
const JOB_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_ACTIVE_PER_USER = 2;
const MAX_STORED_JOBS = 80;
const AI_FIX_TIMEOUT_MS = 35000;

const designJobs = new Map();

function pruneJobs(now = Date.now()) {
  for (const [id, job] of designJobs.entries()) {
    if (job.status !== 'running' && now - job.updatedAt > JOB_TTL_MS) {
      designJobs.delete(id);
    }
  }
  if (designJobs.size > MAX_STORED_JOBS) {
    const finished = Array.from(designJobs.entries())
      .filter(([, j]) => j.status !== 'running')
      .sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    for (const [id] of finished) {
      if (designJobs.size <= MAX_STORED_JOBS) break;
      designJobs.delete(id);
    }
  }
}

function validatePublicHttpUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return { ok: false, error: 'Website URL is required.' };
  if (
    (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) && !/^https?:\/\//i.test(trimmed)) ||
    /^(javascript|data|vbscript|file|ftp|mailto|tel):/i.test(trimmed)
  ) {
    return { ok: false, error: 'Only http:// and https:// URLs are supported.' };
  }
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'Only http:// and https:// URLs are supported.' };
    }
    return { ok: true, normalizedUrl: parsed.href };
  } catch {
    return { ok: false, error: 'Please enter a valid website URL (e.g. https://example.com).' };
  }
}

export async function discoverDesignPagesHandler(req, res) {
  const check = validatePublicHttpUrl(req.body?.url);
  if (!check.ok) return res.status(400).json({ error: check.error });

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onClose);
  try {
    const discovery = await discoverDesignInspectorPages(
      check.normalizedUrl,
      { maxPages: req.body?.maxPages, maxDepth: req.body?.maxDepth },
      controller.signal
    );
    return res.json({ discovery });
  } catch (err) {
    return res.status(400).json({ error: err?.message || 'Unable to discover public pages.' });
  } finally {
    res.off('close', onClose);
  }
}

function buildAuditDbPayload({ id, userId, targetUrl, selectedUrls, discoveredUrls, excludedCount = 0, status, result = null, batchSnapshot = null, errorMessage = null }) {
  let origin = targetUrl;
  let domain = targetUrl;
  try {
    const u = new URL(targetUrl);
    origin = u.origin;
    domain = u.hostname;
  } catch {
    // ignore
  }
  const s = result?.scores || {};
  const cov = result?.coverage || {};
  const analysedCount = cov.analysedCount ?? batchSnapshot?.auditedPages?.length ?? 0;
  const failedPages = result?.failedPages || batchSnapshot?.failedPages || [];
  const totalDisc = cov.totalDiscovered ?? Math.max(discoveredUrls.length, selectedUrls.length);
  const coveragePct = cov.coveragePercent ?? (totalDisc > 0 ? Math.round((analysedCount / totalDisc) * 100) : 0);

  return {
    id,
    userId,
    targetUrl,
    origin,
    domain,
    status,
    inspectionMode: result?.inspectionMode || (batchSnapshot?.browserInspectionUsed ? 'browser_simulated_viewports' : 'static_fallback'),
    overallScore: s.overall ?? null,
    designQualityScore: s.summary?.designQuality ?? s.consistency ?? null,
    accessibilityScore: s.summary?.accessibility ?? null,
    responsiveScore: s.summary?.responsiveQuality ?? s.responsive ?? null,
    crossPageScore: s.summary?.crossPageConsistency ?? null,
    technicalHealthScore: s.summary?.technicalHealth ?? s.technicalHealth ?? null,
    grade: s.grade || null,
    discoveredCount: totalDisc,
    selectedCount: cov.totalSelected ?? selectedUrls.length,
    analysedCount,
    failedCount: failedPages.length,
    coveragePercent: coveragePct,
    selectedUrls,
    discoveredUrls,
    failedPages,
    excludedCount,
    report: result || (batchSnapshot ? {
      id,
      targetUrl,
      origin,
      auditedAt: new Date().toISOString(),
      pages: batchSnapshot.auditedPages,
      failedPages,
      partialSnapshot: batchSnapshot,
    } : null),
    errorMessage,
  };
}

function launchDesignAuditJob({ userId, targetUrl, selectedUrls, discoveredUrls, excludedCount = 0, existingAuditId = null, initialState = null, maxAllowedPages = null, auditMode = null, performanceSettings = null }) {
  const jobId = existingAuditId || `design_${crypto.randomUUID()}`;
  const controller = new AbortController();
  const job = {
    id: jobId,
    userId,
    targetUrl,
    selectedUrls,
    controller,
    status: 'running',
    progress: {
      phase: 'queued',
      totalDiscovered: Math.max(discoveredUrls.length, selectedUrls.length),
      totalSelected: selectedUrls.length,
      completedPages: initialState?.auditedPages?.length || 0,
      currentlyProcessing: [],
      failedCount: 0,
      remainingPages: Math.max(0, selectedUrls.length - (initialState?.auditedPages?.length || 0)),
      progressPercent: 0,
      totalPages: Math.max(1, selectedUrls.length),
      message: 'Starting Website Design Auditor…',
    },
    result: null,
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  designJobs.set(jobId, job);

  saveDesignAudit(
    buildAuditDbPayload({ id: jobId, userId, targetUrl, selectedUrls, discoveredUrls, excludedCount, status: 'running' })
  ).catch(() => {});

  let timedOut = false;
  const timer = setTimeout(() => {
    if (job.status === 'running') {
      timedOut = true;
      controller.abort();
    }
  }, JOB_TIMEOUT_MS);
  timer.unref?.();

  runDesignInspection(
    targetUrl,
    {
      selectedUrls,
      discoveredUrls,
      excludedCount,
      initialState,
      maxAllowedPages,
      auditMode,
      performanceSettings,
      onProgress: (p) => {
        job.progress = p;
        job.updatedAt = Date.now();
      },
      onBatchComplete: async (snapshot) => {
        await saveDesignAudit(
          buildAuditDbPayload({
            id: jobId,
            userId,
            targetUrl,
            selectedUrls,
            discoveredUrls,
            excludedCount,
            status: job.status === 'cancelled' ? 'cancelled' : 'running',
            batchSnapshot: snapshot,
          })
        ).catch(() => {});
      },
    },
    controller.signal
  )
    .then(async (result) => {
      const hasPending = (result.coverage?.pendingSelectedCount || 0) > 0;
      const finalStatus =
        job.status === 'cancelled'
          ? 'cancelled'
          : timedOut || hasPending || (result.failedPages?.length || 0) > 0 || result.coverage?.completeCoverage === false
            ? 'partial'
            : 'completed';
      if (job.status !== 'cancelled') {
        job.status = timedOut || hasPending ? 'partial' : 'completed';
      }
      job.result = { ...result, timedOut };
      job.progress = {
        phase: job.status === 'cancelled' ? 'cancelled' : job.status === 'partial' ? 'partial' : 'completed',
        totalDiscovered: result.coverage?.totalDiscovered ?? discoveredUrls.length,
        totalSelected: result.coverage?.totalSelected ?? selectedUrls.length,
        completedPages: result.pages?.length || 0,
        currentlyProcessing: [],
        failedCount: result.failedPages?.length || 0,
        remainingPages: result.coverage?.pendingSelectedCount ?? result.coverage?.notYetAnalysedCount ?? 0,
        progressPercent:
          job.status === 'cancelled' || job.status === 'partial'
            ? Math.min(99, Math.round(((result.pages?.length || 0) / Math.max(1, selectedUrls.length)) * 100))
            : 100,
        totalPages: result.coverage?.totalSelected ?? (result.pages?.length || 0),
        message:
          job.status === 'cancelled'
            ? 'Design audit paused — partial results saved.'
            : job.status === 'partial'
              ? `Audit paused (${result.pages?.length || 0}/${selectedUrls.length} pages analysed) — click Resume Audit to finish remaining pages.`
              : 'Design audit completed.',
      };
      job.updatedAt = Date.now();
      await saveDesignAudit(
        buildAuditDbPayload({
          id: jobId,
          userId,
          targetUrl,
          selectedUrls,
          discoveredUrls,
          excludedCount,
          status: finalStatus,
          result,
        })
      ).catch(() => {});
    })
    .catch(async (err) => {
      if (job.status === 'cancelled') return;
      job.status = 'failed';
      job.error = controller.signal.aborted
        ? 'Design inspection timed out or was cancelled.'
        : err?.message || 'Design inspection failed.';
      job.progress = { ...job.progress, phase: 'failed', message: job.error };
      job.updatedAt = Date.now();
      await saveDesignAudit(
        buildAuditDbPayload({
          id: jobId,
          userId,
          targetUrl,
          selectedUrls,
          discoveredUrls,
          excludedCount,
          status: 'failed',
          errorMessage: job.error,
        })
      ).catch(() => {});
    })
    .finally(() => {
      clearTimeout(timer);
      pruneJobs();
    });

  return job;
}

export async function startDesignAuditHandler(req, res) {
  pruneJobs();
  const check = validatePublicHttpUrl(req.body?.url);
  if (!check.ok) return res.status(400).json({ error: check.error });

  const userId = String(req.user?.id || '');
  const rawSelectedUrls = Array.isArray(req.body?.selectedUrls) ? req.body.selectedUrls : [];
  const discoveredUrls = Array.isArray(req.body?.discoveredUrls) ? req.body.discoveredUrls : [];
  const excludedCount = Number(req.body?.excludedCount || 0);
  const auditMode = typeof req.body?.auditMode === 'string' ? req.body.auditMode : null;
  const performanceSettings = normalizePerformanceSettings(req.body?.performanceSettings);
  const requestedLimit = Number(req.body?.selectedPageLimit);
  const maxAllowedPages =
    Number.isFinite(requestedLimit) && requestedLimit >= 1
      ? Math.min(1000, Math.floor(requestedLimit))
      : null;
  const selectedUrls = maxAllowedPages ? rawSelectedUrls.slice(0, maxAllowedPages) : rawSelectedUrls;

  // Prevent duplicate concurrent audit job for same URL & selection
  for (const existingJob of designJobs.values()) {
    if (
      existingJob.status === 'running' &&
      existingJob.userId === userId &&
      existingJob.targetUrl === check.normalizedUrl &&
      existingJob.selectedUrls.length === selectedUrls.length
    ) {
      return res.status(202).json({
        jobId: existingJob.id,
        status: existingJob.status,
        progress: existingJob.progress,
        deduplicated: true,
      });
    }
  }

  let activeForUser = 0;
  for (const job of designJobs.values()) {
    if (job.status === 'running' && job.userId === userId) activeForUser += 1;
  }
  if (activeForUser >= MAX_ACTIVE_PER_USER) {
    return res.status(429).json({
      error: 'You already have 2 design inspections running. Please wait or cancel one.',
    });
  }

  const job = launchDesignAuditJob({
    userId,
    targetUrl: check.normalizedUrl,
    selectedUrls,
    discoveredUrls,
    excludedCount,
    maxAllowedPages,
    auditMode,
    performanceSettings,
  });

  return res.status(202).json({ jobId: job.id, status: job.status, progress: job.progress });
}

export async function listDesignHistoryHandler(req, res) {
  const userId = String(req.user?.id || '');
  const search = String(req.query?.search || '').trim();
  const limit = Number(req.query?.limit) || 30;
  const offset = Number(req.query?.offset) || 0;
  const audits = await listDesignAudits(userId, { search, limit, offset });
  return res.json({ audits });
}

export async function getDesignHistoryItemHandler(req, res) {
  const userId = String(req.user?.id || '');
  const id = String(req.params?.id || '').trim();
  const audit = await getDesignAuditById(id, userId);
  if (!audit) return res.status(404).json({ error: 'Audit history record not found.' });
  return res.json({ audit });
}

export async function deleteDesignHistoryItemHandler(req, res) {
  const userId = String(req.user?.id || '');
  const id = String(req.params?.id || '').trim();
  const deleted = await deleteDesignAudit(id, userId);
  if (!deleted) return res.status(404).json({ error: 'Audit history record not found.' });
  return res.json({ deleted: true, id });
}

export async function resumeDesignAuditHandler(req, res) {
  pruneJobs();
  const userId = String(req.user?.id || '');
  const id = String(req.params?.id || '').trim();
  const audit = await getDesignAuditById(id, userId);
  if (!audit) return res.status(404).json({ error: 'Audit history record not found.' });

  const existingRunning = designJobs.get(id);
  if (existingRunning && existingRunning.status === 'running') {
    return res.status(202).json({ jobId: existingRunning.id, status: existingRunning.status, progress: existingRunning.progress });
  }

  const initialState = audit.report?.partialSnapshot || (audit.report ? {
    auditedPages: audit.report.pages || [],
    rawIssues: audit.report.issues || [],
    pageProfiles: audit.report.pageProfiles || [],
    browserInspectionUsed: audit.report.inspectionMode === 'browser_simulated_viewports',
  } : null);

  const selectedUrls = audit.selectedUrls?.length > 0 ? audit.selectedUrls : [audit.targetUrl];
  const job = launchDesignAuditJob({
    userId,
    targetUrl: audit.targetUrl,
    selectedUrls,
    discoveredUrls: audit.discoveredUrls || selectedUrls,
    existingAuditId: id,
    initialState,
  });

  return res.status(202).json({ jobId: job.id, status: job.status, progress: job.progress, resumed: true });
}

export async function retryFailedDesignPagesHandler(req, res) {
  pruneJobs();
  const userId = String(req.user?.id || '');
  const id = String(req.params?.id || '').trim();
  const audit = await getDesignAuditById(id, userId);
  if (!audit) return res.status(404).json({ error: 'Audit history record not found.' });

  const failedUrls = (audit.failedPages || []).map((f) => f.url).filter(Boolean);
  if (failedUrls.length === 0) {
    return res.status(400).json({ error: 'No failed pages to retry for this audit.' });
  }

  const initialState = audit.report?.partialSnapshot || (audit.report ? {
    auditedPages: audit.report.pages || [],
    rawIssues: audit.report.issues || [],
    pageProfiles: audit.report.pageProfiles || [],
    browserInspectionUsed: audit.report.inspectionMode === 'browser_simulated_viewports',
  } : null);

  const allUrls = Array.from(new Set([...(audit.selectedUrls || []), ...failedUrls]));
  const job = launchDesignAuditJob({
    userId,
    targetUrl: audit.targetUrl,
    selectedUrls: allUrls,
    discoveredUrls: audit.discoveredUrls || allUrls,
    existingAuditId: id,
    initialState,
  });

  return res.status(202).json({ jobId: job.id, status: job.status, progress: job.progress, retryingFailed: failedUrls.length });
}

export async function getDesignAuditStatusHandler(req, res) {
  pruneJobs();
  const jobId = String(req.params?.jobId || '').trim();
  const userId = String(req.user?.id || '');
  const job = designJobs.get(jobId);
  if (!job || job.userId !== userId) {
    return res.status(404).json({
      error: 'Design inspection job not found or expired.',
      code: 'DESIGN_JOB_NOT_FOUND',
    });
  }
  return res.json({
    jobId: job.id,
    status: job.status,
    progress: job.progress,
    result: job.status === 'completed' ? job.result : null,
    error: job.status === 'failed' ? job.error : null,
  });
}

export async function cancelDesignAuditHandler(req, res) {
  const jobId = String(req.params?.jobId || '').trim();
  const userId = String(req.user?.id || '');
  const job = designJobs.get(jobId);
  if (!job || job.userId !== userId) {
    return res.status(404).json({ error: 'Design inspection job not found.' });
  }
  if (job.status === 'running') {
    job.status = 'cancelled';
    job.controller.abort();
    job.progress = { ...job.progress, phase: 'cancelled', message: 'Design inspection cancelled.' };
    job.updatedAt = Date.now();
  }
  return res.json({ jobId: job.id, status: job.status });
}

export function buildDeterministicDesignFix(issue) {
  const sel = issue?.selector || '.target-element';
  const isResponsive = issue?.category === 'responsive';
  const breakpoint =
    issue?.viewport === 'mobile' || issue?.viewport === 'small_mobile'
      ? '@media (max-width: 767px)'
      : issue?.viewport === 'tablet'
        ? '@media (max-width: 1024px)'
        : 'All viewports';

  const currentCode = issue?.currentStyle
    ? `/* Observed style on page (snippet — verify exact source CSS) */\n${sel} {\n  ${issue.currentStyle};\n}`
    : `/* Source CSS unavailable — observed on ${issue?.pageUrl || 'page'} (${issue?.viewport || 'all'}) */\n${sel} { /* ... */ }`;

  const recBody = issue?.recommendedStyle || 'max-width: 100%;\n  box-sizing: border-box;';
  const recommendedCode =
    breakpoint !== 'All viewports' && isResponsive
      ? `/* Suggested example CSS */\n${breakpoint} {\n  ${sel} {\n    ${recBody}\n  }\n}`
      : `/* Suggested example CSS */\n${sel} {\n  ${recBody}\n}`;

  return {
    provider: 'local_deterministic',
    explanation: issue?.explanation || 'This layout or design issue affects visual consistency or usability.',
    rootCause: issue?.observedBehavior || 'Observed DOM/CSS geometry or contrast deviation.',
    selector: sel,
    currentCode,
    recommendedCode,
    beforeCode: currentCode,
    afterCode: recommendedCode,
    cssHtmlFix: issue?.recommendation || 'Apply responsive CSS constraints and consistent design tokens.',
    whyItWorks:
      issue?.explanation ||
      'Constraining width, wrapping, or contrast tokens aligns the element with the target viewport and WCAG thresholds.',
    expectedResult:
      issue?.expectedBehavior ||
      `Resolves "${issue?.title || 'the issue'}" without horizontal clipping or layout breakage.`,
    breakpoint,
    isExampleCode: true,
    safety: issue?.category === 'functionality' ? 'needs_manual_review' : 'safe',
    safetyReason:
      issue?.category === 'functionality'
        ? 'Functionality fixes may affect interactive handlers or routing; review in staging first.'
        : 'Suggested CSS adjustment with low regression risk; verify across viewports before applying.',
  };
}

function extractJsonObject(text) {
  if (!text || typeof text !== 'string') return null;
  const fenced = text.trim().match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text.trim();
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(candidate.slice(start, end + 1));
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function createDesignAiFixHandler({ aiChatFn = completeAIChat } = {}) {
  return async function generateDesignAiFixHandler(req, res) {
    const issue = req.body?.issue;
    if (!issue || typeof issue !== 'object' || !issue.title) {
      return res.status(400).json({ error: 'A valid issue object is required.' });
    }

    const fallback = buildDeterministicDesignFix(issue);
    const sanitizedEvidence = {
      category: String(issue.category || '').slice(0, 40),
      severity: String(issue.severity || '').slice(0, 20),
      pageUrl: String(issue.pageUrl || '').slice(0, 240),
      viewport: String(issue.viewport || '').slice(0, 40),
      selector: String(issue.selector || '').slice(0, 120),
      title: String(issue.title || '').slice(0, 200),
      observedBehavior: String(issue.observedBehavior || '').slice(0, 300),
      currentStyle: String(issue.currentStyle || '').slice(0, 200),
      recommendedStyle: String(issue.recommendedStyle || '').slice(0, 200),
    };

    try {
      const settings = await getAllSettings(req.user?.id || null);
      const model = resolveModelForProvider(null, settings?.defaultModel);
      const signal = AbortSignal.timeout(AI_FIX_TIMEOUT_MS);
      const messages = [
        {
          role: 'system',
          content: [
            'You are Gnanesh AI Design & Frontend Engineer.',
            'Analyze ONLY the sanitized issue evidence in <issue_evidence> tags. Never invent selectors, files, or unverified website behavior.',
            'Respond strictly with valid JSON: {"explanation": string, "why": string, "cssHtmlFix": string, "beforeCode": string, "afterCode": string, "safety": "safe"|"needs_manual_review", "safetyReason": string}.',
          ].join('\n'),
        },
        {
          role: 'user',
          content: `<issue_evidence>\n${JSON.stringify(sanitizedEvidence).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')}\n</issue_evidence>`,
        },
      ];

      let raw;
      let provider = getActiveProvider();
      try {
        raw = await aiChatFn({
          ollamaUrl: settings?.ollamaUrl,
          model,
          messages,
          temperature: 0.15,
          jsonMode: true,
          timeoutMs: AI_FIX_TIMEOUT_MS,
          signal,
        });
      } catch (err) {
        if (getActiveProvider() === 'gemini' && isQuotaError(err)) {
          const fbModel = await resolveOllamaFallbackModel(settings?.ollamaUrl);
          if (fbModel) {
            raw = await completeOllamaChat({
              ollamaUrl: settings?.ollamaUrl,
              model: fbModel,
              messages,
              temperature: 0.15,
              signal,
            });
            provider = `ollama (${fbModel})`;
          } else {
            return res.json({ fix: fallback });
          }
        } else {
          return res.json({ fix: fallback });
        }
      }

      const parsed = extractJsonObject(typeof raw === 'string' ? raw : raw?.text || '');
      if (!parsed || typeof parsed.explanation !== 'string' || !parsed.explanation.trim()) {
        return res.json({ fix: fallback });
      }

      return res.json({
        fix: {
          provider,
          explanation: parsed.explanation.trim().slice(0, 600),
          rootCause: typeof parsed.rootCause === 'string' ? parsed.rootCause.trim().slice(0, 500) : fallback.rootCause,
          selector: fallback.selector,
          currentCode: typeof parsed.beforeCode === 'string' ? parsed.beforeCode.trim().slice(0, 900) : fallback.currentCode,
          recommendedCode: typeof parsed.afterCode === 'string' ? parsed.afterCode.trim().slice(0, 900) : fallback.recommendedCode,
          beforeCode: typeof parsed.beforeCode === 'string' ? parsed.beforeCode.trim().slice(0, 900) : fallback.beforeCode,
          afterCode: typeof parsed.afterCode === 'string' ? parsed.afterCode.trim().slice(0, 900) : fallback.afterCode,
          cssHtmlFix: typeof parsed.cssHtmlFix === 'string' ? parsed.cssHtmlFix.trim().slice(0, 600) : fallback.cssHtmlFix,
          whyItWorks: typeof parsed.why === 'string' ? parsed.why.trim().slice(0, 600) : fallback.whyItWorks,
          expectedResult: typeof parsed.expectedResult === 'string' ? parsed.expectedResult.trim().slice(0, 400) : fallback.expectedResult,
          breakpoint: fallback.breakpoint,
          isExampleCode: true,
          safety: parsed.safety === 'safe' || parsed.safety === 'needs_manual_review' ? parsed.safety : fallback.safety,
          safetyReason: typeof parsed.safetyReason === 'string' ? parsed.safetyReason.trim().slice(0, 400) : fallback.safetyReason,
        },
      });
    } catch {
      return res.json({ fix: fallback });
    }
  };
}

export const generateDesignAiFixHandler = createDesignAiFixHandler();

export async function downloadDesignReportPdfHandler(req, res, next) {
  try {
    const report = req.body?.report;
    const aiFixes = req.body?.aiFixes && typeof req.body.aiFixes === 'object' ? req.body.aiFixes : {};
    if (!report || typeof report !== 'object' || !report.targetUrl) {
      return res.status(400).json({ error: 'A completed Website Design Inspector report is required.' });
    }
    const pdfBuffer = await generateDesignReportPdfBuffer(report, aiFixes);
    const filename = buildDesignPdfFilename(report.auditedAt);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(pdfBuffer);
  } catch (err) {
    return next(err);
  }
}

export async function captureDesignPageScreenshotHandler(req, res) {
  const check = validatePublicHttpUrl(req.body?.url);
  if (!check.ok) return res.status(400).json({ error: check.error });

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onClose);
  try {
    const result = await captureDesignPageScreenshots(check.normalizedUrl, controller.signal);
    return res.json(result);
  } catch (err) {
    return res.status(400).json({ error: err?.message || 'Unable to capture page screenshots.' });
  } finally {
    res.off('close', onClose);
  }
}
