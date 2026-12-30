import fs from 'node:fs';
import db from '../database/db.js';
import {
  connectGoogleForm,
  disconnectGoogleSheetConnection,
  ensureCentralizedGoogleFormConnection,
  getCentralizedGoogleFormConfig,
  getServiceAccountConfig,
  listGoogleSheetConnections,
  syncConnectionRows,
  verifyAndConnectSheet,
} from '../services/googleSheetSyncService.js';
import {
  approveManagedUser,
  banManagedUser,
  createManagedUser,
  deleteManagedUser,
  listManagedUsers,
  rejectManagedUser,
  restoreManagedUser,
  suspendManagedUser,
  updateManagedUserEmail,
  updateManagedUserRole,
  updateManagedUserStatus,
} from '../services/userManagementService.js';
import { listAuditLogs } from '../services/auditLogService.js';
import {
  isAdminOrMainAdminRole,
  isMainAdminRole,
  isRecruitmentReadRole,
  isViewerRole,
} from '../middleware/auth.js';

function isMainAdminUser(req) {
  return isMainAdminRole(req.user?.role);
}

function isAdminUser(req) {
  return isAdminOrMainAdminRole(req.user?.role);
}

function canReadAllCandidates(req) {
  return isRecruitmentReadRole(req.user?.role);
}

function isViewerUser(req) {
  return isViewerRole(req.user?.role);
}

function isRestrictedSubmissionSource(source) {
  const s = String(source || '').trim();
  return s.startsWith('google_sheets') || s === 'public_form' || s === 'form_submissions';
}
import {
  createShortlistJob,
  deleteShortlistCandidate,
  exportCandidatesExcelBuffer,
  getAuthorizedCandidatePdf,
  getShortlistCandidateDetail,
  getShortlistJobById,
  listShortlistCandidates,
  listShortlistJobs,
  processBulkResumeUploads,
  retryCandidateAnalysis,
  updateCandidateDecision,
} from '../services/resumeShortlisterService.js';
import { readResumePdf } from '../services/objectStorageService.js';
import { recoverDriveResumePdf } from '../services/googleSheetSyncService.js';
import {
  generateCandidateReportPdfBuffer,
  sanitizeReportFilename,
} from '../services/candidateReportPdfService.js';

export async function listJobsHandler(req, res, next) {
  try {
    const jobs = await listShortlistJobs(req.user.id, undefined, {
      includeAll: canReadAllCandidates(req),
    });
    return res.json({ jobs });
  } catch (err) {
    return next(err);
  }
}

export async function createJobHandler(req, res, next) {
  try {
    if (isViewerUser(req)) {
      return res.status(403).json({ error: 'Viewer accounts have read-only access.' });
    }
    const job = await createShortlistJob(req.user.id, req.body || {});
    return res.status(201).json({ job });
  } catch (err) {
    return next(err);
  }
}

export async function listCandidatesHandler(req, res, next) {
  try {
    const canReadAll = canReadAllCandidates(req);
    const requestedSource = String(req.query.source || '').trim().toLowerCase();
    if (!canReadAll && isRestrictedSubmissionSource(requestedSource)) {
      return res.status(403).json({
        error: 'Administrator privileges required to access Google Form submissions.',
      });
    }
    const data = await listShortlistCandidates(req.user.id, {
      jobId: req.query.jobId,
      search: req.query.search,
      minScore: req.query.minScore,
      status: req.query.status,
      source: canReadAll ? requestedSource || 'all' : 'manual_pdf',
      includeGoogleForm: canReadAll,
      includeAllUsers: canReadAll,
    });
    return res.json(data);
  } catch (err) {
    return next(err);
  }
}

export async function getCandidateHandler(req, res, next) {
  try {
    const canReadAll = canReadAllCandidates(req);
    const detail = await getShortlistCandidateDetail(req.user.id, req.params.id, undefined, {
      includeAllUsers: canReadAll,
    });
    if (!detail) {
      return res.status(404).json({ error: 'Candidate not found.' });
    }
    if (!canReadAll && isRestrictedSubmissionSource(detail.candidate?.source)) {
      return res.status(403).json({
        error: 'Administrator privileges required to access Google Form candidates.',
      });
    }
    return res.json(detail);
  } catch (err) {
    return next(err);
  }
}

export async function uploadResumesHandler(req, res, next) {
  try {
    if (isViewerUser(req)) {
      return res.status(403).json({ error: 'Viewer accounts cannot upload resumes.' });
    }
    const jobId = String(req.body?.jobId || '').trim();
    if (!jobId) {
      return res.status(400).json({ error: 'Target jobId is required.' });
    }
    const job = await getShortlistJobById(req.user.id, jobId, undefined, {
      includeAll: isAdminUser(req),
    });
    if (!job) {
      return res.status(404).json({ error: 'Job opening not found.' });
    }
    const files = Array.isArray(req.files) ? req.files : [];
    if (files.length === 0) {
      return res.status(400).json({ error: 'At least one PDF resume file is required.' });
    }
    const results = await processBulkResumeUploads({
      userId: req.user.id,
      job,
      files,
    });
    return res.status(201).json({ results });
  } catch (err) {
    return next(err);
  }
}

export async function retryCandidateHandler(req, res, next) {
  try {
    if (isViewerUser(req)) {
      return res.status(403).json({ error: 'Viewer accounts cannot re-analyze candidates.' });
    }
    const admin = isAdminUser(req);
    const existing = await getShortlistCandidateDetail(req.user.id, req.params.id, undefined, {
      includeAllUsers: admin,
    });
    if (!existing) {
      return res.status(404).json({ error: 'Candidate not found.' });
    }
    if (!admin && isRestrictedSubmissionSource(existing.candidate?.source)) {
      return res.status(403).json({
        error: 'Administrator privileges required to manage Google Form candidates.',
      });
    }
    const detail = await retryCandidateAnalysis(req.user.id, req.params.id, {
      includeAllUsers: admin,
      recoverDrivePdfImpl: recoverDriveResumePdf,
    });
    return res.json(detail);
  } catch (err) {
    return next(err);
  }
}

export async function updateDecisionHandler(req, res, next) {
  try {
    if (isViewerUser(req)) {
      return res.status(403).json({ error: 'Viewer accounts cannot modify candidate decisions.' });
    }
    const admin = isAdminUser(req);
    const existing = await getShortlistCandidateDetail(req.user.id, req.params.id, undefined, {
      includeAllUsers: admin,
    });
    if (!existing) {
      return res.status(404).json({ error: 'Candidate not found.' });
    }
    if (!admin && isRestrictedSubmissionSource(existing.candidate?.source)) {
      return res.status(403).json({
        error: 'Administrator privileges required to manage Google Form candidates.',
      });
    }
    const detail = await updateCandidateDecision(
      req.user.id,
      req.params.id,
      req.body || {},
      undefined,
      { includeAllUsers: admin }
    );
    return res.json(detail);
  } catch (err) {
    return next(err);
  }
}

export async function deleteCandidateHandler(req, res, next) {
  try {
    if (!isMainAdminUser(req)) {
      return res.status(403).json({ error: 'Main Admin privileges required to delete candidates.' });
    }
    const result = await deleteShortlistCandidate(req.user.id, req.params.id, {
      actor: req.user,
      includeAllUsers: true,
    });
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

function isValidPdfBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-';
}

function sendInlinePdfResponse(res, buffer, filename) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  return res.send(buffer);
}

export async function resolveCandidatePdfResult({
  userId,
  candidateId,
  existing,
  canReadAll,
  getAuthorizedPdfFn = getAuthorizedCandidatePdf,
  readResumePdfFn = readResumePdf,
  recoverDrivePdfFn = recoverDriveResumePdf,
  existsSyncFn = fs.existsSync,
}) {
  const driveFileId = existing?.candidate?.driveFileId || null;
  const pdfInfo = await getAuthorizedPdfFn(userId, candidateId, undefined, undefined, {
    includeAllUsers: canReadAll,
    allowDriveRecovery: true,
    driveFileId,
  });

  const resolvedDriveFileId = pdfInfo.driveFileId || null;
  const tryRecover = async () => {
    if (!resolvedDriveFileId) return null;
    try {
      const recovered = await recoverDrivePdfFn({
        candidateRow: {
          id: existing.candidate.id,
          user_id: pdfInfo.ownerUserId,
          drive_file_id: resolvedDriveFileId,
        },
      });
      if (!isValidPdfBuffer(recovered?.buffer)) {
        return null;
      }
      return recovered.buffer;
    } catch (recErr) {
      console.warn('[ResumeShortlister] Drive PDF recovery failed:', {
        candidateId: existing.candidate.id,
        code: recErr?.code || recErr?.name || 'RECOVERY_ERROR',
      });
      return null;
    }
  };

  if (pdfInfo.isRemote) {
    // Fetch remote R2/PostgreSQL PDF completely BEFORE setting download headers
    let pdfBuf = await readResumePdfFn({
      storageRef: pdfInfo.storageRef,
      ownerUserId: pdfInfo.ownerUserId,
    });
    if (!pdfBuf) {
      pdfBuf = await tryRecover();
    }
    if (!pdfBuf) {
      return { status: 'missing', error: 'Resume PDF file is unavailable.' };
    }
    return { status: 'buffer', buffer: pdfBuf, filename: pdfInfo.filename };
  }

  if (pdfInfo.missing || !pdfInfo.filePath || !existsSyncFn(pdfInfo.filePath)) {
    const recoveredBuf = await tryRecover();
    if (recoveredBuf) {
      return { status: 'buffer', buffer: recoveredBuf, filename: pdfInfo.filename };
    }
    return { status: 'missing', error: 'Resume PDF file is unavailable.' };
  }

  return { status: 'file', filePath: pdfInfo.filePath, filename: pdfInfo.filename };
}

export async function downloadCandidatePdfHandler(req, res, next) {
  try {
    const canReadAll = canReadAllCandidates(req);
    const existing = await getShortlistCandidateDetail(req.user.id, req.params.id, undefined, {
      includeAllUsers: canReadAll,
    });
    if (!existing) {
      return res.status(404).json({ error: 'Candidate not found.' });
    }
    if (!canReadAll && isRestrictedSubmissionSource(existing.candidate?.source)) {
      return res.status(403).json({
        error: 'Administrator privileges required to download Google Form resumes.',
      });
    }

    const result = await resolveCandidatePdfResult({
      userId: req.user.id,
      candidateId: req.params.id,
      existing,
      canReadAll,
    });

    if (result.status === 'missing') {
      return res.status(404).json({ error: result.error });
    }
    if (result.status === 'buffer') {
      return sendInlinePdfResponse(res, result.buffer, result.filename);
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${result.filename}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    const stream = fs.createReadStream(result.filePath);
    stream.on('error', (streamErr) => {
      if (!res.headersSent) {
        return next(streamErr);
      }
      res.destroy(streamErr);
    });
    return stream.pipe(res);
  } catch (err) {
    return next(err);
  }
}

export async function downloadCandidateReportPdfHandler(req, res, next) {
  try {
    const canReadAll = canReadAllCandidates(req);
    const detail = await getShortlistCandidateDetail(req.user.id, req.params.id, undefined, {
      includeAllUsers: canReadAll,
    });
    if (!detail?.candidate) {
      return res.status(404).json({ error: 'Candidate not found.' });
    }
    if (!canReadAll && isRestrictedSubmissionSource(detail.candidate.source)) {
      return res.status(403).json({
        error: 'Administrator privileges required to export Google Form candidate reports.',
      });
    }

    const pdfBuffer = await generateCandidateReportPdfBuffer(
      detail.candidate,
      detail.similarCandidates || []
    );
    const safeFilename = sanitizeReportFilename(detail.candidate.fullName);
    const encodedName = encodeURIComponent(safeFilename);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${safeFilename}"; filename*=UTF-8''${encodedName}`
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(pdfBuffer);
  } catch (err) {
    return next(err);
  }
}

export async function exportCandidatesExcelHandler(req, res, next) {
  try {
    const canReadAll = canReadAllCandidates(req);
    const rawSource = String(req.query.source || (canReadAll ? 'all' : 'manual_pdf'))
      .trim()
      .toLowerCase();
    const allowedSources = new Set([
      'google_sheets',
      'form_submissions',
      'public_form',
      'manual_pdf',
      'all',
    ]);
    const source = allowedSources.has(rawSource)
      ? rawSource
      : canReadAll
        ? 'all'
        : 'manual_pdf';
    if (!canReadAll && isRestrictedSubmissionSource(source)) {
      return res.status(403).json({
        error: 'Administrator privileges required to export Google Form submissions.',
      });
    }
    const scope = req.query.scope === 'all' ? 'all' : 'filtered';
    // Derive hyperlink baseUrl strictly from configured server URL to avoid Host-header injection
    const configuredBase = String(process.env.BACKEND_PUBLIC_URL || '').trim().replace(/\/+$/, '');
    const baseUrl =
      configuredBase && /^https?:\/\//i.test(configuredBase)
        ? configuredBase
        : process.env.NODE_ENV === 'production'
          ? ''
          : req.get('host')
            ? `${req.protocol}://${req.get('host')}`
            : '';

    const buffer = await exportCandidatesExcelBuffer(req.user.id, {
      jobId: req.query.jobId,
      search: req.query.search,
      minScore: req.query.minScore,
      status: req.query.status,
      scope,
      source: canReadAll ? source : 'manual_pdf',
      baseUrl,
      includeGoogleForm: canReadAll,
      includeAllUsers: canReadAll,
    });
    const baseName =
      source === 'all'
        ? 'resume-shortlister-report'
        : source === 'manual_pdf'
          ? 'manual-uploads-report'
          : source === 'public_form'
            ? 'legacy-form-report'
            : 'google-form-report';
    const filename = `${baseName}-${scope}.xlsx`;
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(buffer);
  } catch (err) {
    return next(err);
  }
}

export async function getGoogleSheetStatusHandler(req, res, next) {
  try {
    const config = getServiceAccountConfig();
    const centralizedForm = getCentralizedGoogleFormConfig();
    await ensureCentralizedGoogleFormConnection({
      actorUserId: req.user?.id || null,
      fetchHeaders: config.configured,
    }).catch(() => {});
    const connections = await listGoogleSheetConnections(req.user.id, {
      jobId: req.query.jobId || undefined,
      centralized: true,
    });
    return res.json({
      configured: config.configured,
      serviceAccountEmail: config.email,
      serviceAccountStatus: config.diagnostic,
      centralizedForm,
      connections,
    });
  } catch (err) {
    return next(err);
  }
}

export async function reconnectCentralizedGoogleFormHandler(req, res, next) {
  try {
    const result = await ensureCentralizedGoogleFormConnection({
      actorUserId: req.user?.id || null,
      forceReconnect: true,
      fetchHeaders: true,
    });
    if (!result.ensured || !result.connection?.id) {
      const status = result.reason === 'missing_central_config' ? 503 : 400;
      const msg =
        result.reason === 'no_job_opening'
          ? 'Create a job opening in Resume Shortlister first to connect the centralized Google Form.'
          : result.reason === 'missing_central_config'
            ? `Centralized Google Form configuration is incomplete (${(result.missing || []).join(', ')}).`
            : 'Unable to reconnect the centralized Google Form.';
      return res.status(status).json({ error: msg, reason: result.reason });
    }
    let syncResult = null;
    if (req.body?.syncImmediately !== false && getServiceAccountConfig().configured) {
      try {
        syncResult = await syncConnectionRows(req.user.id, result.connection.id, {
          triggerType: 'manual',
          centralized: true,
        });
      } catch (syncErr) {
        syncResult = { status: 'failed', error: syncErr?.message || 'Initial sync failed.' };
      }
    }
    return res.json({
      connected: true,
      connection: result.connection,
      warning: result.warning || null,
      syncResult,
    });
  } catch (err) {
    return next(err);
  }
}

export async function connectGoogleSheetHandler(req, res, next) {
  try {
    const result = await verifyAndConnectSheet(req.user.id, req.body || {});
    let syncResult = null;
    if (req.body?.syncImmediately !== false) {
      try {
        syncResult = await syncConnectionRows(req.user.id, result.connection.id, {
          triggerType: 'initial',
          centralized: true,
        });
      } catch (syncErr) {
        syncResult = { status: 'failed', error: syncErr?.message || 'Initial sync failed.' };
      }
    }
    return res.status(201).json({
      ...result,
      syncResult,
    });
  } catch (err) {
    return next(err);
  }
}

export async function syncGoogleSheetNowHandler(req, res, next) {
  try {
    const result = await syncConnectionRows(req.user.id, req.params.id, {
      triggerType: 'manual',
      centralized: true,
    });
    return res.json({ syncResult: result });
  } catch (err) {
    return next(err);
  }
}

export async function connectGoogleFormHandler(req, res, next) {
  try {
    const result = await connectGoogleForm(req.user.id, req.body || {});
    if (result.needsResponseSheetUrl) {
      return res.status(200).json(result);
    }
    let syncResult = null;
    if (req.body?.syncImmediately !== false && result.connection?.id) {
      try {
        syncResult = await syncConnectionRows(req.user.id, result.connection.id, {
          triggerType: 'initial',
          centralized: true,
        });
      } catch (syncErr) {
        syncResult = { status: 'failed', error: syncErr?.message || 'Initial sync failed.' };
      }
    }
    return res.status(201).json({
      ...result,
      syncResult,
    });
  } catch (err) {
    return next(err);
  }
}

export async function getAdminOverviewHandler(req, res, next) {
  try {
    const config = getServiceAccountConfig();
    const centralizedForm = getCentralizedGoogleFormConfig();
    const bootstrapResult = await ensureCentralizedGoogleFormConnection({
      actorUserId: req.user?.id || null,
      fetchHeaders: config.configured,
    }).catch((bootErr) => ({ ensured: false, reason: 'error', warning: bootErr?.message || null }));
    const [jobs, connections, legacyConnRows, sourceCountRows, userData] = await Promise.all([
      listShortlistJobs(req.user.id, undefined, { includeAll: true }),
      listGoogleSheetConnections(req.user.id, { centralized: true }),
      db.query(
        `SELECT COUNT(*) AS cnt
         FROM shortlist_google_connections
         WHERE auth_mode != 'service_account' AND status != 'disconnected'`
      ),
      db.query(
        `SELECT COALESCE(source, 'manual_pdf') AS source, COUNT(*) AS cnt
         FROM shortlist_candidates
         GROUP BY COALESCE(source, 'manual_pdf')`
      ),
      listManagedUsers({ limit: 1 }),
    ]);
    const legacyConnectionsCount = Number(legacyConnRows?.[0]?.cnt) || 0;
    let googleFormCount = 0;
    let manualUploadCount = 0;
    let publicFormCount = 0;
    let totalCandidates = 0;
    for (const r of sourceCountRows || []) {
      const s = String(r.source || 'manual_pdf');
      const cnt = Number(r.cnt) || 0;
      totalCandidates += cnt;
      if (s.startsWith('google_sheets')) googleFormCount += cnt;
      else if (s === 'public_form') publicFormCount += cnt;
      else if (s === 'manual_pdf') manualUploadCount += cnt;
    }
    const summary = userData?.summary || {};
    return res.json({
      configured: config.configured,
      serviceAccountEmail: config.email,
      serviceAccountStatus: config.diagnostic,
      centralizedForm: {
        ...centralizedForm,
        disconnected: bootstrapResult?.reason === 'disconnected',
        missingJobOpening: bootstrapResult?.reason === 'no_job_opening',
      },
      counts: {
        jobs: jobs.length,
        connectedForms: connections.length,
        legacyConnectionsCount,
        googleFormCandidates: googleFormCount,
        publicFormCandidates: publicFormCount,
        manualUploadCandidates: manualUploadCount,
        totalCandidates,
        users: summary.total ?? 0,
        activeUsers: summary.active ?? 0,
        ...summary,
      },
      jobs,
      connections,
    });
  } catch (err) {
    return next(err);
  }
}

export async function disconnectGoogleSheetHandler(req, res, next) {
  try {
    const result = await disconnectGoogleSheetConnection(req.user.id, req.params.id, undefined, {
      centralized: true,
    });
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

export async function listUsersHandler(req, res, next) {
  try {
    const result = await listManagedUsers({
      search: req.query.search,
      role: req.query.role,
      status: req.query.status,
      provider: req.query.provider,
      sortBy: req.query.sortBy,
      sortDir: req.query.sortDir,
      includeDeleted: req.query.includeDeleted === 'true',
      page: req.query.page,
      limit: req.query.limit,
    });
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

export async function createUserHandler(req, res, next) {
  try {
    const user = await createManagedUser(req.body || {}, { actor: req.user });
    return res.status(201).json({ user });
  } catch (err) {
    return next(err);
  }
}

export async function approveUserHandler(req, res, next) {
  try {
    const user = await approveManagedUser(req.params.id, req.body || {}, { actor: req.user });
    return res.json({ user });
  } catch (err) {
    return next(err);
  }
}

export async function rejectUserHandler(req, res, next) {
  try {
    const user = await rejectManagedUser(req.params.id, req.body || {}, { actor: req.user });
    return res.json({ user });
  } catch (err) {
    return next(err);
  }
}

export async function suspendUserHandler(req, res, next) {
  try {
    const user = await suspendManagedUser(req.params.id, req.body || {}, { actor: req.user });
    return res.json({ user });
  } catch (err) {
    return next(err);
  }
}

export async function banUserHandler(req, res, next) {
  try {
    const user = await banManagedUser(req.params.id, req.body || {}, { actor: req.user });
    return res.json({ user });
  } catch (err) {
    return next(err);
  }
}

export async function restoreUserHandler(req, res, next) {
  try {
    const user = await restoreManagedUser(req.params.id, req.body || {}, { actor: req.user });
    return res.json({ user });
  } catch (err) {
    return next(err);
  }
}

export async function deleteUserHandler(req, res, next) {
  try {
    const result = await deleteManagedUser(req.params.id, req.body || {}, { actor: req.user });
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

export async function updateUserEmailHandler(req, res, next) {
  try {
    const user = await updateManagedUserEmail(req.params.id, req.body?.email, {
      actor: req.user,
    });
    return res.json({ user });
  } catch (err) {
    return next(err);
  }
}

export async function updateUserRoleHandler(req, res, next) {
  try {
    const user = await updateManagedUserRole(req.params.id, req.body?.role, { actor: req.user });
    return res.json({ user });
  } catch (err) {
    return next(err);
  }
}

export async function updateUserStatusHandler(req, res, next) {
  try {
    const user = await updateManagedUserStatus(req.params.id, req.body?.isActive, {
      actor: req.user,
    });
    return res.json({ user });
  } catch (err) {
    return next(err);
  }
}

export async function listAuditLogsHandler(req, res, next) {
  try {
    const result = await listAuditLogs({
      targetType: req.query.targetType,
      action: req.query.action,
      search: req.query.search,
      page: req.query.page,
      limit: req.query.limit,
    });
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}
