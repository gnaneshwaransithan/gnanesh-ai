import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import db from '../database/db.js';
import { parseUploadedDocument, sanitizeDocFilename } from './documentParser.js';
export const MAX_RESUME_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB consistent across manual & Google Form sync
import {
  analyzeResumeAgainstJob,
  normalizeSubmittedPortfolioUrl,
} from './resumeAnalysisService.js';
import {
  UNCONFIGURED_JOB_ID,
  areRolesRelated,
  formatJobNotConfiguredMessage,
  isJobNotConfiguredError,
} from './roleJobMatcher.js';
import {
  ROLE_PROFILE_ID_PREFIX,
  getRoleRequirementById,
  isSubstantiveCompanyJob,
  resolveRoleRequirements,
} from './roleRequirementLibrary.js';
import { recordAuditLog } from './auditLogService.js';
import {
  deleteResumePdf,
  isPgRef,
  isR2Ref,
  parsePgRef,
  parseR2Ref,
  readResumePdf,
  sanitizeKeySegment,
  storeResumePdf,
} from './objectStorageService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const RESUME_STORAGE_ROOT = path.resolve(__dirname, '../uploads/resumes');
export const SCANNED_PDF_ERROR_MESSAGE =
  'Scanned or image-only PDF detected (0 selectable text). Ask the candidate to upload a text-based PDF.';
const DEFAULT_BULK_CONCURRENCY = 2;

export function isScannedPdfError(message) {
  return /scanned or image-only pdf/i.test(String(message || ''));
}

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function sanitizeSegment(val) {
  return String(val || 'user').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'user';
}

export function isPdfMagicBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 5) return false;
  return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
}

export function validatePdfUpload(file) {
  if (!file || !Buffer.isBuffer(file.buffer)) {
    const err = new Error('No PDF file provided.');
    err.status = 400;
    throw err;
  }
  const safeName = sanitizeDocFilename(file.originalname || 'resume.pdf');
  const ext = path.extname(safeName).toLowerCase();
  if (ext !== '.pdf') {
    const err = new Error('Only PDF resume files (.pdf) are allowed.');
    err.status = 400;
    throw err;
  }
  if (file.size > MAX_RESUME_SIZE_BYTES || file.buffer.length > MAX_RESUME_SIZE_BYTES) {
    const err = new Error('Resume PDF exceeds the 5 MB size limit.');
    err.status = 400;
    throw err;
  }
  if (!isPdfMagicBytes(file.buffer)) {
    const err = new Error('Invalid PDF file signature.');
    err.status = 400;
    throw err;
  }
  return safeName;
}

function mapJobRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    description: row.description,
    requiredSkills: safeJsonParse(row.required_skills_json, []),
    experienceRequirement: row.experience_requirement || '',
    shortlistThreshold: Number(row.shortlist_threshold) || 75,
    sheetWebhookUrl: row.sheet_webhook_url || '',
    publicApplySlug: row.public_apply_slug || null,
    publicApplyEnabled: Boolean(row.public_apply_enabled),
    publicApplyUpdatedAt: row.public_apply_updated_at || null,
    publicPositionOptions: safeJsonParse(row.public_position_options_json, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapCandidateRow(row, job = null) {
  if (!row) return null;
  const virtualProfile =
    !job && String(row.job_id || '').startsWith(ROLE_PROFILE_ID_PREFIX)
      ? getRoleRequirementById(row.job_id)
      : null;
  const effectiveJobTitle = job?.title || virtualProfile?.title || row.job_title || null;
  const hasRealJob = Boolean(
    row.job_id && row.job_id !== UNCONFIGURED_JOB_ID && effectiveJobTitle
  );
  const displayRole = row.applied_position || (hasRealJob ? effectiveJobTitle : '') || '';
  const jobNotConfigured =
    row.job_id === UNCONFIGURED_JOB_ID || isJobNotConfiguredError(row.analysis_error);
  const isSystemBaseline = Boolean(
    job ? job.isSystemBaseline : virtualProfile?.isSystemBaseline
  );
  const jobMetaForSubstantive = job
    ? job
    : row.job_description !== undefined || row.job_required_skills_json !== undefined
      ? {
          description: row.job_description || '',
          requiredSkills: safeJsonParse(row.job_required_skills_json, []),
        }
      : null;
  const requirementSource = virtualProfile || job?.isSystemBaseline
    ? 'system_baseline'
    : !hasRealJob
      ? null
      : jobMetaForSubstantive && !isSubstantiveCompanyJob(jobMetaForSubstantive)
        ? 'placeholder_jd'
        : 'company_jd';
  const normalizedPortfolio = normalizeSubmittedPortfolioUrl(row.portfolio_url);
  return {
    id: row.id,
    userId: row.user_id,
    jobId: row.job_id,
    jobTitle: hasRealJob ? effectiveJobTitle : displayRole,
    matchedJobTitle: hasRealJob ? effectiveJobTitle : null,
    jobNotConfigured,
    isSystemBaseline,
    requirementSource,
    portfolioUrl: normalizedPortfolio?.url || null,
    portfolioUrlKind: normalizedPortfolio?.kind || null,
    fullName: row.full_name,
    email: row.email || null,
    phone: row.phone || null,
    experienceLabel: row.experience_label || 'Not specified',
    resumeFilename: row.resume_filename || '',
    hasPdf: Boolean(row.resume_storage_path),
    resumeSha256: row.resume_sha256 || null,
    resumeSizeBytes: Number(row.resume_size_bytes) || 0,
    matchScore: row.match_score === null || row.match_score === undefined ? null : Number(row.match_score),
    scoreBreakdown: safeJsonParse(row.score_breakdown_json, {}),
    matchedSkills: safeJsonParse(row.matched_skills_json, []),
    partialSkills: safeJsonParse(row.partial_skills_json, []),
    missingSkills: safeJsonParse(row.missing_skills_json, []),
    keyStrengths: safeJsonParse(row.key_strengths_json, []),
    missingEvidence: safeJsonParse(row.missing_evidence_json, []),
    educationSummary: row.education_summary || '',
    aiSummary: row.ai_summary || '',
    analysisModel: row.analysis_model || '',
    status: row.status || 'in_review',
    analysisError: row.analysis_error || null,
    recruiterNotes: row.recruiter_notes || '',
    verifiedOutcome: row.verified_outcome || null,
    sheetSyncStatus: row.sheet_sync_status || 'local',
    source: row.source || 'manual_pdf',
    appliedAt: row.applied_at || row.created_at,
    appliedPosition: row.applied_position || job?.title || row.job_title || '',
    submittedSkills: safeJsonParse(row.submitted_skills_json, []),
    driveFileId: row.drive_file_id || null,
    analyzedAt: row.analyzed_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(job ? { job } : {}),
  };
}

export async function createShortlistJob(
  userId,
  { title, description, requiredSkills = [], experienceRequirement = '', shortlistThreshold = 75 },
  dbClient = db
) {
  const cleanTitle = String(title || '').trim();
  const cleanDesc = String(description || '').trim();
  if (!cleanTitle || !cleanDesc) {
    const err = new Error('Job title and description are required.');
    err.status = 400;
    throw err;
  }
  const id = `job_${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const skills = Array.isArray(requiredSkills)
    ? requiredSkills.map((s) => String(s).trim()).filter(Boolean)
    : String(requiredSkills || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
  const threshold = Math.max(1, Math.min(100, Number(shortlistThreshold) || 75));

  await dbClient.execute(
    `INSERT INTO shortlist_jobs
      (id, user_id, title, description, required_skills_json, experience_requirement, shortlist_threshold, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      userId,
      cleanTitle,
      cleanDesc,
      JSON.stringify(skills),
      String(experienceRequirement || '').trim(),
      threshold,
      now,
      now,
    ]
  );

  const row = await dbClient.queryOne('SELECT * FROM shortlist_jobs WHERE id = ? AND user_id = ?', [
    id,
    userId,
  ]);
  return mapJobRow(row);
}

export async function listShortlistJobs(userId, dbClient = db, { includeAll = false } = {}) {
  const rows = includeAll
    ? await dbClient.query('SELECT * FROM shortlist_jobs ORDER BY created_at DESC')
    : await dbClient.query(
        'SELECT * FROM shortlist_jobs WHERE user_id = ? ORDER BY created_at DESC',
        [userId]
      );
  return (rows || []).map(mapJobRow);
}

export async function getShortlistJobById(
  userId,
  jobId,
  dbClient = db,
  { includeAll = false } = {}
) {
  const row = includeAll
    ? await dbClient.queryOne('SELECT * FROM shortlist_jobs WHERE id = ?', [jobId])
    : await dbClient.queryOne('SELECT * FROM shortlist_jobs WHERE id = ? AND user_id = ?', [
        jobId,
        userId,
      ]);
  return mapJobRow(row);
}

export function computeCandidateStats(candidates = []) {
  const totalApplicants = candidates.length;
  const shortlisted = candidates.filter((c) => c.status === 'shortlisted').length;
  const inReview = candidates.filter((c) => !c.status || c.status === 'in_review').length;
  const rejected = candidates.filter((c) => c.status === 'rejected').length;
  const failed = candidates.filter((c) => c.status === 'failed').length;

  const scored = candidates.filter((c) => typeof c.matchScore === 'number');
  const averageMatchScore =
    scored.length > 0
      ? Number((scored.reduce((sum, c) => sum + c.matchScore, 0) / scored.length).toFixed(1))
      : null;

  // Distinguish true Match Accuracy from Average Match Score:
  // only report matchAccuracy when verified hiring outcomes exist.
  const withOutcomes = candidates.filter(
    (c) =>
      c.verifiedOutcome &&
      (c.verifiedOutcome === 'hired' || c.verifiedOutcome === 'rejected') &&
      (c.status === 'shortlisted' || c.status === 'rejected')
  );
  let matchAccuracy = null;
  if (withOutcomes.length > 0) {
    const accurate = withOutcomes.filter(
      (c) =>
        (c.verifiedOutcome === 'hired' && c.status === 'shortlisted') ||
        (c.verifiedOutcome === 'rejected' && c.status === 'rejected')
    ).length;
    matchAccuracy = Number(((accurate / withOutcomes.length) * 100).toFixed(1));
  }

  return {
    totalApplicants,
    shortlisted,
    inReview,
    rejected,
    failed,
    averageMatchScore,
    matchAccuracy,
    verifiedOutcomeCount: withOutcomes.length,
  };
}

const SHORTLIST_CANDIDATE_LIST_COLS = `
  c.id, c.user_id, c.job_id, c.full_name, c.email, c.phone, c.experience_label,
  c.applied_position, c.submitted_skills_json, c.portfolio_url, c.resume_filename,
  c.resume_storage_path, c.resume_sha256, c.resume_size_bytes, c.match_score,
  c.score_breakdown_json, c.matched_skills_json, c.partial_skills_json,
  c.missing_skills_json, c.key_strengths_json, c.missing_evidence_json,
  c.education_summary, c.ai_summary, c.analysis_model, c.status, c.analysis_error,
  c.recruiter_notes, c.verified_outcome, c.sheet_sync_status, c.source,
  c.source_connection_id, c.source_row_key, c.applied_at, c.drive_file_id,
  c.analyzed_at, c.created_at, c.updated_at
`;

export async function listShortlistCandidates(
  userId,
  {
    jobId,
    search,
    minScore,
    status,
    source,
    includeGoogleForm = true,
    includeAllUsers = false,
  } = {},
  dbClient = db
) {
  const runListQuery = async (colsSql) =>
    includeAllUsers
      ? dbClient.query(
          `SELECT ${colsSql}, j.title AS job_title, j.description AS job_description, j.required_skills_json AS job_required_skills_json
           FROM shortlist_candidates c
           LEFT JOIN shortlist_jobs j ON j.id = c.job_id
           ORDER BY c.created_at DESC, c.id DESC`
        )
      : dbClient.query(
          `SELECT ${colsSql}, j.title AS job_title, j.description AS job_description, j.required_skills_json AS job_required_skills_json
           FROM shortlist_candidates c
           LEFT JOIN shortlist_jobs j ON j.id = c.job_id AND j.user_id = c.user_id
           WHERE c.user_id = ?
           ORDER BY c.created_at DESC, c.id DESC`,
          [userId]
        );

  let rows;
  try {
    rows = await runListQuery(SHORTLIST_CANDIDATE_LIST_COLS);
  } catch (err) {
    if (!dbClient.isPostgres && err?.code === 'SQLITE_ERROR' && /no such column/i.test(err.message || '')) {
      rows = await runListQuery('c.*');
    } else {
      throw err;
    }
  }

  const seenIds = new Set();
  const rawMapped = [];
  for (const r of rows || []) {
    const mapped = mapCandidateRow(r);
    if (!mapped?.id || seenIds.has(mapped.id)) continue;
    seenIds.add(mapped.id);
    rawMapped.push(mapped);
  }
  const allMapped = includeGoogleForm
    ? rawMapped
    : rawMapped.filter((c) => {
        const s = String(c.source || 'manual_pdf').trim().toLowerCase();
        return !s.startsWith('google_sheets') && s !== 'public_form';
      });

  const q = String(search || '').trim().toLowerCase();
  const min = Number(minScore) || 0;
  const normalizedSource = String(source || 'all').trim().toLowerCase();
  const filtered = allMapped.filter((c) => {
    if (jobId && c.jobId !== jobId) return false;
    if (min > 0 && (Number(c.matchScore) || 0) < min) return false;
    if (status && status !== 'all' && c.status !== status) return false;
    if (normalizedSource && normalizedSource !== 'all') {
      const s = String(c.source || 'manual_pdf').trim().toLowerCase();
      if (normalizedSource === 'form_submissions') {
        if (s !== 'public_form' && !s.startsWith('google_sheets')) return false;
      } else if (normalizedSource === 'google_sheets') {
        if (!s.startsWith('google_sheets')) return false;
      } else if (s !== normalizedSource) {
        return false;
      }
    }
    if (q) {
      const hay = [
        c.fullName,
        c.email || '',
        c.jobTitle,
        c.appliedPosition || '',
        ...c.matchedSkills,
        ...c.partialSkills,
        ...c.submittedSkills,
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const stats = computeCandidateStats(filtered);

  return { candidates: filtered, stats };
}

export async function getShortlistCandidateDetail(
  userId,
  candidateId,
  dbClient = db,
  { includeAllUsers = false } = {}
) {
  const row = includeAllUsers
    ? await dbClient.queryOne('SELECT * FROM shortlist_candidates WHERE id = ?', [candidateId])
    : await dbClient.queryOne(
        'SELECT * FROM shortlist_candidates WHERE id = ? AND user_id = ?',
        [candidateId, userId]
      );
  if (!row) return null;

  let job = null;
  if (row.job_id && row.job_id !== UNCONFIGURED_JOB_ID) {
    if (String(row.job_id).startsWith(ROLE_PROFILE_ID_PREFIX)) {
      job = getRoleRequirementById(row.job_id);
    } else {
      const jobRow = includeAllUsers
        ? await dbClient.queryOne('SELECT * FROM shortlist_jobs WHERE id = ?', [row.job_id])
        : await dbClient.queryOne('SELECT * FROM shortlist_jobs WHERE id = ? AND user_id = ?', [
            row.job_id,
            userId,
          ]);
      job = mapJobRow(jobRow);
      if (job) {
        job.isSystemBaseline = false;
        job.requirementSource = isSubstantiveCompanyJob(job) ? 'company_jd' : 'placeholder_jd';
      }
    }
  }
  const candidate = mapCandidateRow(row, job);
  const targetRole = candidate.appliedPosition || candidate.jobTitle || '';

  const simRows = includeAllUsers
    ? await dbClient.query(
        `SELECT c.*, j.title AS job_title
         FROM shortlist_candidates c
         LEFT JOIN shortlist_jobs j ON j.id = c.job_id
         WHERE c.id != ? AND c.match_score IS NOT NULL AND c.status != 'failed'
         ORDER BY c.match_score DESC, c.created_at DESC
         LIMIT 50`,
        [candidateId]
      )
    : await dbClient.query(
        `SELECT c.*, j.title AS job_title
         FROM shortlist_candidates c
         LEFT JOIN shortlist_jobs j ON j.id = c.job_id AND j.user_id = c.user_id
         WHERE c.user_id = ? AND c.id != ? AND c.match_score IS NOT NULL AND c.status != 'failed'
         ORDER BY c.match_score DESC, c.created_at DESC
         LIMIT 50`,
        [userId, candidateId]
      );

  const similarCandidates = (simRows || [])
    .map((s) => ({
      id: s.id,
      fullName: s.full_name,
      matchScore: Number(s.match_score),
      status: s.status,
      roleLabel:
        s.applied_position || s.job_title || getRoleRequirementById(s.job_id)?.title || '',
    }))
    .filter((s) => areRolesRelated(targetRole, s.roleLabel))
    .slice(0, 4);

  return {
    candidate,
    similarCandidates,
  };
}

async function savePrivateResumePdf(userId, candidateId, buffer, storageRoot = RESUME_STORAGE_ROOT, env, fetchImpl, dbClient = db) {
  return storeResumePdf({
    userId,
    candidateId,
    buffer,
    storageRoot,
    maxBytes: MAX_RESUME_SIZE_BYTES,
    dbClient,
    ...(env ? { env } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

async function rollbackNewResumePdf(storageRef, ownerUserId, storageRoot, env, fetchImpl, dbClient = db) {
  if (!storageRef) return;
  try {
    await deleteResumePdf({
      storageRef,
      storageRoot,
      ownerUserId,
      dbClient,
      ...(env ? { env } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  } catch (rbErr) {
    console.warn('[Shortlister] Failed to roll back newly uploaded resume PDF', {
      code: rbErr?.code || 'ROLLBACK_DELETE_FAILED',
    });
  }
}

export async function processSingleResumeUpload({
  userId,
  job,
  file,
  dbClient = db,
  storageRoot = RESUME_STORAGE_ROOT,
  parseDocImpl = parseUploadedDocument,
  analyzeImpl = analyzeResumeAgainstJob,
  env,
  fetchImpl,
}) {
  const safeName = validatePdfUpload(file);
  const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');

  const existingDup = await dbClient.queryOne(
    `SELECT id, full_name, match_score, status
     FROM shortlist_candidates
     WHERE user_id = ? AND job_id = ? AND resume_sha256 = ?`,
    [userId, job.id, sha256]
  );
  if (existingDup) {
    return {
      candidateId: existingDup.id,
      filename: safeName,
      fullName: existingDup.full_name,
      matchScore: existingDup.match_score === null ? null : Number(existingDup.match_score),
      status: existingDup.status,
      duplicate: true,
    };
  }

  const candidateId = `cand_${crypto.randomUUID()}`;
  const storagePath = await savePrivateResumePdf(userId, candidateId, file.buffer, storageRoot, env, fetchImpl, dbClient);
  const now = new Date().toISOString();

  let extractedText = '';
  try {
    const parsed = await parseDocImpl({
      originalname: safeName,
      mimetype: 'application/pdf',
      size: file.size || file.buffer.length,
      buffer: file.buffer,
    });
    if (parsed?.metadata?.isScannedPdf === true) {
      const scanErr = new Error(SCANNED_PDF_ERROR_MESSAGE);
      scanErr.status = 400;
      throw scanErr;
    }
    extractedText = String(parsed?.extractedText || '').trim();
  } catch (parseErr) {
    try {
      await dbClient.execute(
        `INSERT INTO shortlist_candidates
          (id, user_id, job_id, full_name, resume_filename, resume_storage_path, resume_sha256, resume_size_bytes, extracted_text, status, analysis_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          candidateId,
          userId,
          job.id,
          safeName.replace(/\.pdf$/i, ''),
          safeName,
          storagePath,
          sha256,
          file.buffer.length,
          '',
          'failed',
          parseErr?.message || 'PDF text extraction failed',
          now,
          now,
        ]
      );
    } catch (insErr) {
      await rollbackNewResumePdf(storagePath, userId, storageRoot, env, fetchImpl, dbClient);
      throw insErr;
    }
    return {
      candidateId,
      filename: safeName,
      status: 'failed',
      error: parseErr?.message || 'PDF text extraction failed',
    };
  }

  let analysis;
  try {
    analysis = await analyzeImpl({ resumeText: extractedText, job });
  } catch (aiErr) {
    const failTime = new Date().toISOString();
    const rawMsg = aiErr?.message || 'AI resume analysis failed';
    const formattedMsg =
      aiErr?.code && /^AI_/.test(aiErr.code) && !rawMsg.includes(aiErr.code)
        ? `[${aiErr.code}] ${rawMsg}`
        : rawMsg;
    try {
      await dbClient.execute(
        `INSERT INTO shortlist_candidates
          (id, user_id, job_id, full_name, resume_filename, resume_storage_path, resume_sha256, resume_size_bytes, extracted_text, status, analysis_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          candidateId,
          userId,
          job.id,
          safeName.replace(/\.pdf$/i, ''),
          safeName,
          storagePath,
          sha256,
          file.buffer.length,
          extractedText,
          'failed',
          formattedMsg,
          now,
          failTime,
        ]
      );
    } catch (insErr) {
      await rollbackNewResumePdf(storagePath, userId, storageRoot, env, fetchImpl, dbClient);
      throw insErr;
    }
    return {
      candidateId,
      filename: safeName,
      status: 'failed',
      error: formattedMsg,
    };
  }

  const analyzedAt = new Date().toISOString();
  try {
    await dbClient.execute(
      `INSERT INTO shortlist_candidates
        (id, user_id, job_id, full_name, email, phone, experience_label, resume_filename, resume_storage_path, resume_sha256, resume_size_bytes, extracted_text,
         match_score, score_breakdown_json, matched_skills_json, partial_skills_json, missing_skills_json, key_strengths_json, missing_evidence_json,
         education_summary, ai_summary, analysis_model, status, analyzed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        candidateId,
        userId,
        job.id,
        analysis.fullName,
        analysis.email,
        analysis.phone,
        analysis.experienceLabel,
        safeName,
        storagePath,
        sha256,
        file.buffer.length,
        extractedText,
        analysis.matchScore,
        JSON.stringify(analysis.scoreBreakdown),
        JSON.stringify(analysis.matchedSkills),
        JSON.stringify(analysis.partialSkills),
        JSON.stringify(analysis.missingSkills),
        JSON.stringify(analysis.keyStrengths),
        JSON.stringify(analysis.missingEvidence),
        analysis.educationSummary,
        analysis.aiSummary,
        analysis.analysisModel,
        analysis.recommendedStatus,
        analyzedAt,
        now,
        analyzedAt,
      ]
    );
  } catch (insErr) {
    await rollbackNewResumePdf(storagePath, userId, storageRoot, env, fetchImpl, dbClient);
    throw insErr;
  }
  return {
    candidateId,
    filename: safeName,
    fullName: analysis.fullName,
    matchScore: analysis.matchScore,
    status: analysis.recommendedStatus,
    duplicate: false,
  };
}

export async function processBulkResumeUploads({
  userId,
  job,
  files = [],
  concurrency = DEFAULT_BULK_CONCURRENCY,
  dbClient = db,
  storageRoot = RESUME_STORAGE_ROOT,
  parseDocImpl = parseUploadedDocument,
  analyzeImpl = analyzeResumeAgainstJob,
}) {
  const queue = Array.from(files || []);
  const results = new Array(queue.length);
  let cursor = 0;

  async function worker() {
    while (cursor < queue.length) {
      const idx = cursor;
      cursor += 1;
      try {
        results[idx] = await processSingleResumeUpload({
          userId,
          job,
          file: queue[idx],
          dbClient,
          storageRoot,
          parseDocImpl,
          analyzeImpl,
        });
      } catch (err) {
        results[idx] = {
          filename: queue[idx]?.originalname || `file-${idx + 1}.pdf`,
          status: 'failed',
          error: err?.message || 'Invalid PDF upload',
        };
      }
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), Math.max(1, queue.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

export async function retryCandidateAnalysis(
  userId,
  candidateId,
  {
    dbClient = db,
    storageRoot = RESUME_STORAGE_ROOT,
    parseDocImpl = parseUploadedDocument,
    analyzeImpl = analyzeResumeAgainstJob,
    recoverDrivePdfImpl = null,
    env = process.env,
    fetchImpl = fetch,
    includeAllUsers = false,
  } = {}
) {
  const row = includeAllUsers
    ? await dbClient.queryOne('SELECT * FROM shortlist_candidates WHERE id = ?', [candidateId])
    : await dbClient.queryOne(
        'SELECT * FROM shortlist_candidates WHERE id = ? AND user_id = ?',
        [candidateId, userId]
      );
  if (!row) {
    const err = new Error('Candidate not found.');
    err.status = 404;
    throw err;
  }
  if (!String(row.extracted_text || '').trim() && isScannedPdfError(row.analysis_error)) {
    const scanErr = new Error(SCANNED_PDF_ERROR_MESSAGE);
    scanErr.status = 400;
    throw scanErr;
  }
  const isGoogleFormCandidate = String(row.source || '').startsWith('google_sheets');
  let job = null;
  if (isGoogleFormCandidate && row.applied_position) {
    const allJobs = await listShortlistJobs(row.user_id, dbClient, {
      includeAll: includeAllUsers,
    });
    job = resolveRoleRequirements(row.applied_position, allJobs);
    if (!job) {
      const msg = formatJobNotConfiguredMessage(row.applied_position);
      await dbClient.execute(
        `UPDATE shortlist_candidates
         SET job_id = ?, status = 'failed', match_score = NULL, ai_summary = '',
             analysis_error = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`,
        [UNCONFIGURED_JOB_ID, msg, new Date().toISOString(), candidateId, row.user_id]
      );
      const err = new Error(msg);
      err.status = 400;
      throw err;
    }
  } else {
    job = String(row.job_id || '').startsWith(ROLE_PROFILE_ID_PREFIX)
      ? getRoleRequirementById(row.job_id)
      : await getShortlistJobById(row.user_id, row.job_id, dbClient, {
          includeAll: includeAllUsers,
        });
    if (!job) {
      const err = new Error('Associated job opening not found.');
      err.status = 404;
      throw err;
    }
  }

  let text = String(row.extracted_text || '').trim();
  const validDriveFileId = normalizeValidDriveFileId(row.drive_file_id);
  let lastRecoveryError = '';

  if (!text) {
    let buf = null;
    if (row.resume_storage_path) {
      try {
        buf = await readResumePdf({
          storageRef: row.resume_storage_path,
          storageRoot,
          ownerUserId: row.user_id,
          dbClient,
          env,
          fetchImpl,
        });
      } catch {
        buf = null;
      }
    }

    if (!buf && validDriveFileId && typeof recoverDrivePdfImpl === 'function') {
      try {
        const recovered = await recoverDrivePdfImpl({
          candidateRow: {
            id: row.id,
            user_id: row.user_id,
            drive_file_id: validDriveFileId,
          },
          dbClient,
          storageRoot,
          env,
          fetchImpl,
        });
        if (recovered?.buffer) {
          if (recovered.buffer.length > MAX_RESUME_SIZE_BYTES) {
            const sizeErr = new Error('Resume PDF exceeds the 5 MB size limit.');
            sizeErr.status = 400;
            throw sizeErr;
          }
          if (!isPdfMagicBytes(recovered.buffer)) {
            const pdfErr = new Error('Recovered Drive file is not a valid PDF.');
            pdfErr.status = 400;
            throw pdfErr;
          }
          buf = recovered.buffer;
        }
      } catch (recErr) {
        if (recErr?.status === 400) {
          await dbClient.execute(
            `UPDATE shortlist_candidates
             SET status = 'failed', analysis_error = ?, updated_at = ?
             WHERE id = ? AND user_id = ?`,
            [recErr.message, new Date().toISOString(), candidateId, row.user_id]
          );
          throw recErr;
        }
        lastRecoveryError =
          recErr?.message ||
          'Drive PDF not accessible. Share the Google Form upload folder with the Service Account email as Viewer.';
      }
    }

    if (buf) {
      const parsed = await parseDocImpl({
        originalname: row.resume_filename || 'resume.pdf',
        mimetype: 'application/pdf',
        size: buf.length,
        buffer: buf,
      });
      if (parsed?.metadata?.isScannedPdf === true) {
        await dbClient.execute(
          `UPDATE shortlist_candidates
           SET status = 'failed', analysis_error = ?, updated_at = ?
           WHERE id = ? AND user_id = ?`,
          [SCANNED_PDF_ERROR_MESSAGE, new Date().toISOString(), candidateId, row.user_id]
        );
        const scanErr = new Error(SCANNED_PDF_ERROR_MESSAGE);
        scanErr.status = 400;
        throw scanErr;
      }
      text = String(parsed?.extractedText || '').trim();
    }
  }
  if (!text && isScannedPdfError(row.analysis_error)) {
    const scanErr = new Error(SCANNED_PDF_ERROR_MESSAGE);
    scanErr.status = 400;
    throw scanErr;
  }
  if (!text) {
    const missingMsg =
      lastRecoveryError ||
      (validDriveFileId
        ? 'Drive PDF not accessible. Please share the Google Form upload folder with the Service Account email as Viewer and retry.'
        : 'Resume PDF file is unavailable or did not contain readable text for analysis.');
    await dbClient.execute(
      `UPDATE shortlist_candidates
       SET status = 'failed', analysis_error = ?, updated_at = ?
       WHERE id = ? AND user_id = ?`,
      [missingMsg, new Date().toISOString(), candidateId, row.user_id]
    );
    const missingErr = new Error(missingMsg);
    missingErr.status = 400;
    throw missingErr;
  }

  const analysis = await analyzeImpl({
    resumeText: text,
    job,
    portfolioUrl: row.portfolio_url || null,
  });
  const now = new Date().toISOString();
  await dbClient.execute(
    `UPDATE shortlist_candidates
     SET job_id = ?, full_name = ?, email = ?, phone = ?, experience_label = ?, extracted_text = ?,
         match_score = ?, score_breakdown_json = ?, matched_skills_json = ?, partial_skills_json = ?,
         missing_skills_json = ?, key_strengths_json = ?, missing_evidence_json = ?,
         education_summary = ?, ai_summary = ?, analysis_model = ?, status = ?, analysis_error = NULL,
         analyzed_at = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
    [
      job.id,
      isGoogleFormCandidate ? row.full_name : analysis.fullName,
      isGoogleFormCandidate && row.email ? row.email : analysis.email,
      isGoogleFormCandidate && row.phone ? row.phone : analysis.phone,
      isGoogleFormCandidate && row.experience_label ? row.experience_label : analysis.experienceLabel,
      text,
      analysis.matchScore,
      JSON.stringify(analysis.scoreBreakdown),
      JSON.stringify(analysis.matchedSkills),
      JSON.stringify(analysis.partialSkills),
      JSON.stringify(analysis.missingSkills),
      JSON.stringify(analysis.keyStrengths),
      JSON.stringify(analysis.missingEvidence),
      analysis.educationSummary,
      analysis.aiSummary,
      analysis.analysisModel,
      analysis.recommendedStatus,
      now,
      now,
      candidateId,
      row.user_id,
    ]
  );
  return getShortlistCandidateDetail(userId, candidateId, dbClient, { includeAllUsers });
}

const ALLOWED_DECISIONS = new Set(['shortlisted', 'in_review', 'rejected']);

export async function updateCandidateDecision(
  userId,
  candidateId,
  { status, notes, verifiedOutcome },
  dbClient = db,
  { includeAllUsers = false } = {}
) {
  const existing = includeAllUsers
    ? await dbClient.queryOne('SELECT * FROM shortlist_candidates WHERE id = ?', [candidateId])
    : await dbClient.queryOne(
        'SELECT * FROM shortlist_candidates WHERE id = ? AND user_id = ?',
        [candidateId, userId]
      );
  if (!existing) {
    const err = new Error('Candidate not found.');
    err.status = 404;
    throw err;
  }
  const nextStatus = status !== undefined ? String(status).trim() : existing.status;
  if (!ALLOWED_DECISIONS.has(nextStatus)) {
    const err = new Error('Invalid decision status.');
    err.status = 400;
    throw err;
  }
  const nextNotes = notes !== undefined ? String(notes).slice(0, 4000) : existing.recruiter_notes;
  const nextOutcome =
    verifiedOutcome !== undefined ? verifiedOutcome : existing.verified_outcome;
  const now = new Date().toISOString();

  await dbClient.execute(
    `UPDATE shortlist_candidates
     SET status = ?, recruiter_notes = ?, verified_outcome = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
    [nextStatus, nextNotes, nextOutcome, now, candidateId, existing.user_id]
  );

  return getShortlistCandidateDetail(userId, candidateId, dbClient, { includeAllUsers });
}

const VALID_DRIVE_FILE_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;

function normalizeValidDriveFileId(rawId) {
  const clean = String(rawId || '').trim();
  return VALID_DRIVE_FILE_ID_RE.test(clean) ? clean : '';
}

export async function getAuthorizedCandidatePdf(
  userId,
  candidateId,
  dbClient = db,
  storageRoot = RESUME_STORAGE_ROOT,
  { includeAllUsers = false, allowDriveRecovery = false, driveFileId = null } = {}
) {
  const row = includeAllUsers
    ? await dbClient.queryOne(
        'SELECT id, user_id, resume_filename, resume_storage_path FROM shortlist_candidates WHERE id = ?',
        [candidateId]
      )
    : await dbClient.queryOne(
        'SELECT id, user_id, resume_filename, resume_storage_path FROM shortlist_candidates WHERE id = ? AND user_id = ?',
        [candidateId, userId]
      );
  if (!row) {
    const err = new Error('Resume PDF not found.');
    err.status = 404;
    throw err;
  }

  const safeFilename = sanitizeDocFilename(row.resume_filename || 'resume.pdf');

  let resolvedDriveFileId = normalizeValidDriveFileId(driveFileId);
  if (allowDriveRecovery && !resolvedDriveFileId) {
    try {
      const driveRow = await dbClient.queryOne(
        'SELECT drive_file_id FROM shortlist_candidates WHERE id = ? AND user_id = ?',
        [row.id, row.user_id]
      );
      resolvedDriveFileId = normalizeValidDriveFileId(driveRow?.drive_file_id);
    } catch {
      resolvedDriveFileId = '';
    }
  }

  const buildRecoverableMissing = () => ({
    storageRef: null,
    filePath: null,
    ownerUserId: row.user_id,
    isRemote: false,
    missing: true,
    driveFileId: resolvedDriveFileId,
    filename: safeFilename,
  });

  if (!row.resume_storage_path) {
    if (allowDriveRecovery && resolvedDriveFileId) {
      return buildRecoverableMissing();
    }
    const err = new Error('Resume PDF not found.');
    err.status = 404;
    throw err;
  }

  if (isR2Ref(row.resume_storage_path) || isPgRef(row.resume_storage_path)) {
    const key = isR2Ref(row.resume_storage_path)
      ? parseR2Ref(row.resume_storage_path)
      : parsePgRef(row.resume_storage_path);
    const expectedPrefix = `resumes/${sanitizeKeySegment(row.user_id)}/`;
    if (!key.startsWith(expectedPrefix)) {
      const err = new Error('Resume PDF ownership mismatch.');
      err.status = 403;
      throw err;
    }
    return {
      storageRef: row.resume_storage_path,
      filePath: null,
      ownerUserId: row.user_id,
      isRemote: true,
      missing: false,
      driveFileId: resolvedDriveFileId || null,
      filename: safeFilename,
    };
  }

  const resolvedRoot = path.resolve(storageRoot);
  const resolvedPath = path.resolve(row.resume_storage_path);
  const insideRoot = resolvedPath.startsWith(resolvedRoot + path.sep);
  if (!insideRoot || !fs.existsSync(resolvedPath)) {
    if (allowDriveRecovery && resolvedDriveFileId) {
      return buildRecoverableMissing();
    }
    const err = new Error('Resume PDF file is unavailable.');
    err.status = 404;
    throw err;
  }

  return {
    storageRef: resolvedPath,
    filePath: resolvedPath,
    ownerUserId: row.user_id,
    isRemote: false,
    missing: false,
    driveFileId: resolvedDriveFileId || null,
    filename: safeFilename,
  };
}

/**
 * Safely delete a candidate record inside a transaction, log an audit entry,
 * and unlink ONLY application-managed PDFs inside RESUME_STORAGE_ROOT.
 * NEVER deletes Google Drive files or shared Google Form source data.
 */
export async function deleteShortlistCandidate(
  userId,
  candidateId,
  {
    actor = null,
    includeAllUsers = false,
    dbClient = db,
    storageRoot = RESUME_STORAGE_ROOT,
  } = {}
) {
  const cleanId = String(candidateId || '').trim();
  if (!cleanId) {
    const err = new Error('Candidate ID is required.');
    err.status = 400;
    throw err;
  }

  const runDelete = async (tx) => {
    const existing = includeAllUsers
      ? await tx.queryOne(
          'SELECT id, user_id, full_name, applied_position, job_id, source, status, match_score, resume_storage_path FROM shortlist_candidates WHERE id = ?',
          [cleanId]
        )
      : await tx.queryOne(
          'SELECT id, user_id, full_name, applied_position, job_id, source, status, match_score, resume_storage_path FROM shortlist_candidates WHERE id = ? AND user_id = ?',
          [cleanId, userId]
        );
    if (!existing) {
      const err = new Error('Candidate not found.');
      err.status = 404;
      throw err;
    }

    const delRes = includeAllUsers
      ? await tx.execute('DELETE FROM shortlist_candidates WHERE id = ?', [cleanId])
      : await tx.execute('DELETE FROM shortlist_candidates WHERE id = ? AND user_id = ?', [
          cleanId,
          userId,
        ]);
    if (!delRes || delRes.changes === 0) {
      const err = new Error('Candidate not found or already deleted.');
      err.status = 404;
      throw err;
    }

    await recordAuditLog(
      {
        actor: actor || { id: userId },
        targetType: 'candidate',
        targetId: existing.id,
        targetLabel: existing.full_name || existing.id,
        action: 'candidate_deleted',
        metadata: {
          source: existing.source || 'manual_pdf',
          appliedPosition: existing.applied_position || null,
          status: existing.status || null,
          matchScore: existing.match_score ?? null,
        },
      },
      tx
    );

    return existing;
  };

  const deleted =
    typeof dbClient.transaction === 'function'
      ? await dbClient.transaction(runDelete)
      : await runDelete(dbClient);

  // Only remove application-managed PDF file strictly inside RESUME_STORAGE_ROOT or owned R2 prefix
  let pdfRemoved = false;
  if (deleted?.resume_storage_path) {
    try {
      pdfRemoved = await deleteResumePdf({
        storageRef: deleted.resume_storage_path,
        storageRoot,
        ownerUserId: deleted.user_id,
        dbClient,
      });
    } catch (delErr) {
      // Do not fail a committed DB deletion if the stored object cleanup fails,
      // but emit a sanitized warning (object key + error code only — never credentials/URLs).
      const safeKey = isR2Ref(deleted.resume_storage_path)
        ? parseR2Ref(deleted.resume_storage_path)
        : isPgRef(deleted.resume_storage_path)
          ? parsePgRef(deleted.resume_storage_path)
          : path.basename(String(deleted.resume_storage_path));
      console.warn('[Storage] Failed to delete candidate resume object after DB commit:', {
        key: safeKey,
        code: delErr?.code || 'DELETE_FAILED',
        status: delErr?.status || null,
      });
    }
  }

  return {
    deleted: true,
    candidateId: deleted.id,
    fullName: deleted.full_name,
    pdfRemoved,
  };
}

function neutralizeFormulaPrefix(val) {
  if (typeof val !== 'string') return val;
  if (/^[=+\-@\t\r]/.test(val)) return `'${val}`;
  return val;
}

function csvCell(val) {
  const str = String(neutralizeFormulaPrefix(String(val ?? '')));
  return `"${str.replace(/"/g, '""')}"`;
}

const EXCEL_BORDER_THIN = {
  top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
  left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
  bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
  right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
};

const EXCEL_HEADER_FILL = {
  type: 'pattern',
  pattern: 'solid',
  fgColor: { argb: 'FF1E293B' },
};

const EXCEL_COLUMNS = [
  { header: 'Candidate Name', key: 'fullName', width: 24, wrap: true },
  { header: 'Email', key: 'email', width: 28, wrap: true },
  { header: 'Phone', key: 'phone', width: 18, wrap: false },
  { header: 'Applied Position / Role', key: 'role', width: 25, wrap: true },
  { header: 'Match Score', key: 'matchScore', width: 13, wrap: false, align: 'center' },
  { header: 'Shortlist Status', key: 'status', width: 18, wrap: false, align: 'center' },
  { header: 'Source', key: 'source', width: 15, wrap: false, align: 'center' },
  { header: 'Skills', key: 'skills', width: 32, wrap: true },
  { header: 'Experience', key: 'experience', width: 16, wrap: true },
  { header: 'Education', key: 'education', width: 32, wrap: true },
  { header: 'Portfolio / LinkedIn URL', key: 'portfolioUrl', width: 30, wrap: true },
  { header: 'Resume Filename', key: 'resumeFilename', width: 26, wrap: true },
  { header: 'Resume Download Link', key: 'resumeDownloadUrl', width: 28, wrap: false },
  { header: 'Error Reason', key: 'errorReason', width: 36, wrap: true },
  { header: 'Application Date', key: 'applicationDate', width: 20, wrap: false, align: 'center' },
];

function classifyExcelStatusBucket(status) {
  const s = String(status || '').trim().toLowerCase();
  if (s === 'shortlisted') return 'shortlisted';
  if (s === 'rejected' || s === 'not_shortlisted') return 'rejected';
  if (s === 'failed') return 'failed';
  return 'pending';
}

function formatExcelStatusLabel(candidate) {
  const s = String(candidate?.status || '').trim().toLowerCase();
  if (s === 'shortlisted') return 'Shortlisted';
  if (s === 'rejected' || s === 'not_shortlisted') return 'Rejected';
  if (s === 'failed') {
    if (isScannedPdfError(candidate?.analysisError)) return 'Scanned PDF';
    if (candidate?.jobNotConfigured || candidate?.jobId === UNCONFIGURED_JOB_ID) {
      return 'Role Req. Missing';
    }
    return 'Failed';
  }
  if (s === 'processing') return 'Processing';
  if (s === 'pending') return 'Pending';
  return 'In Review';
}

function getStatusColors(bucket) {
  if (bucket === 'shortlisted') return { bg: 'FFDCFCE7', fg: 'FF166534' };
  if (bucket === 'rejected') return { bg: 'FFFEE2E2', fg: 'FF991B1B' };
  if (bucket === 'failed') return { bg: 'FFFEF3C7', fg: 'FF92400E' };
  return { bg: 'FFE0E7FF', fg: 'FF3730A3' };
}

function getScoreColors(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) {
    return { bg: null, fg: 'FF64748B', italic: true };
  }
  if (score >= 75) return { bg: 'FFDCFCE7', fg: 'FF166534', italic: false };
  if (score >= 50) return { bg: 'FFFEF3C7', fg: 'FF92400E', italic: false };
  return { bg: 'FFFEE2E2', fg: 'FF991B1B', italic: false };
}

function sanitizeExportBaseUrl(rawBaseUrl) {
  const val = String(rawBaseUrl || '').trim().replace(/\/+$/, '');
  if (!val) return '';
  try {
    const parsed = new URL(val);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

function naOrText(val, emptyTokens = []) {
  const clean = String(val ?? '').trim();
  if (!clean) return 'N/A';
  if (emptyTokens.some((t) => clean.toLowerCase() === t)) return 'N/A';
  return clean;
}

function buildSkillsSummary(candidate) {
  const seen = new Set();
  const list = [];
  for (const arr of [candidate?.matchedSkills, candidate?.submittedSkills, candidate?.partialSkills]) {
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      const clean = String(item || '').trim();
      const key = clean.toLowerCase();
      if (clean && !seen.has(key)) {
        seen.add(key);
        list.push(clean);
      }
    }
  }
  return list.length > 0 ? list.join(', ') : 'N/A';
}

function estimateRowHeight(values) {
  const textCandidates = [
    [values.skills, 32],
    [values.education, 32],
    [values.errorReason, 36],
    [values.role, 25],
    [values.resumeFilename, 26],
  ];
  let maxLines = 1;
  for (const [text, colWidth] of textCandidates) {
    const str = String(text || '');
    if (str.length <= colWidth) continue;
    const approx = Math.ceil(str.length / Math.max(12, colWidth - 3));
    if (approx > maxLines) maxLines = approx;
  }
  return Math.min(84, Math.max(22, maxLines * 14 + 8));
}

function buildExcelRowData(c, { baseUrl, sourceLabel, requirementSourceLabel }) {
  const bucket = classifyExcelStatusBucket(c.status);
  const statusLabel = formatExcelStatusLabel(c);
  const scoreVal = typeof c.matchScore === 'number' && Number.isFinite(c.matchScore)
    ? Math.round(c.matchScore)
    : 'N/A';
  const appDateRaw = c.appliedAt || c.createdAt || '';
  const appDateObj = appDateRaw ? new Date(appDateRaw) : null;
  const validDate = appDateObj && !Number.isNaN(appDateObj.getTime()) ? appDateObj : null;
  const normalizedPort = normalizeSubmittedPortfolioUrl(c.portfolioUrl);
  const pdfDownloadUrl = c.hasPdf && baseUrl && c.id
    ? `${baseUrl}/api/shortlister/candidates/${encodeURIComponent(c.id)}/pdf`
    : null;

  return {
    bucket,
    normalizedPort,
    pdfDownloadUrl,
    validDate,
    values: {
      fullName: naOrText(c.fullName),
      email: naOrText(c.email),
      phone: naOrText(c.phone),
      role: naOrText(c.appliedPosition || c.jobTitle),
      matchScore: scoreVal,
      status: statusLabel,
      source: sourceLabel(c.source),
      skills: buildSkillsSummary(c),
      experience: naOrText(c.experienceLabel, ['not specified']),
      education: naOrText(c.educationSummary, ['not specified in resume', 'not specified']),
      portfolioUrl: normalizedPort?.url || 'N/A',
      resumeFilename: naOrText(c.resumeFilename),
      resumeDownloadUrl: pdfDownloadUrl || 'N/A',
      errorReason: naOrText(c.analysisError),
      applicationDate: validDate || 'N/A',
    },
  };
}

function writeExcelHeaderRow(ws, rowNum, fillArgb = 'FF172554') {
  const headerRow = ws.getRow(rowNum);
  headerRow.height = 28;
  EXCEL_COLUMNS.forEach((col, idx) => {
    const cell = headerRow.getCell(idx + 1);
    cell.value = col.header;
    cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fillArgb } };
    cell.alignment = {
      vertical: 'middle',
      horizontal: col.align || 'left',
      wrapText: true,
    };
    cell.border = EXCEL_BORDER_THIN;
  });
}

function writeExcelDataRow(ws, rowNum, c, { altTintArgb = 'FFF8FAFC', baseUrl, sourceLabel, requirementSourceLabel, useAltTint = false }) {
  const { bucket, normalizedPort, pdfDownloadUrl, validDate, values } = buildExcelRowData(c, {
    baseUrl,
    sourceLabel,
    requirementSourceLabel,
  });
  const statusStyle = getStatusColors(bucket);
  const scoreStyle = getScoreColors(values.matchScore);
  const row = ws.getRow(rowNum);
  row.height = estimateRowHeight(values);
  const rowFill = useAltTint
    ? { type: 'pattern', pattern: 'solid', fgColor: { argb: altTintArgb } }
    : { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' } };

  EXCEL_COLUMNS.forEach((col, colIdx) => {
    const cell = row.getCell(colIdx + 1);
    const val = values[col.key];
    cell.border = EXCEL_BORDER_THIN;
    cell.fill = rowFill;
    cell.font = {
      name: 'Calibri',
      size: 10,
      color: { argb: val === 'N/A' ? 'FF64748B' : 'FF0F172A' },
      italic: val === 'N/A',
    };
    cell.alignment = {
      vertical: 'middle',
      horizontal: col.align || 'left',
      wrapText: Boolean(col.wrap),
    };

    if (col.key === 'matchScore') {
      cell.value = val;
      if (typeof val === 'number') {
        cell.numFmt = '0"%"';
        cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: scoreStyle.fg } };
        if (scoreStyle.bg) {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: scoreStyle.bg } };
        }
      }
    } else if (col.key === 'status') {
      cell.value = val;
      cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: statusStyle.fg } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: statusStyle.bg } };
    } else if (col.key === 'portfolioUrl' && normalizedPort?.url) {
      cell.value = { text: normalizedPort.url, hyperlink: normalizedPort.url };
      cell.font = { name: 'Calibri', size: 10, color: { argb: 'FF2563EB' }, underline: true };
    } else if (col.key === 'resumeDownloadUrl' && pdfDownloadUrl) {
      cell.value = { text: 'Download Resume PDF', hyperlink: pdfDownloadUrl };
      cell.font = { name: 'Calibri', size: 10, color: { argb: 'FF2563EB' }, underline: true };
    } else if (col.key === 'applicationDate' && validDate) {
      cell.value = validDate;
      cell.numFmt = 'yyyy-mm-dd hh:mm';
    } else {
      cell.value = typeof val === 'string' ? neutralizeFormulaPrefix(val) : val;
    }
  });
}

function groupCandidatesByRole(candidates = []) {
  const groups = new Map();
  for (const c of candidates) {
    const rawRole = String(c?.appliedPosition || c?.jobTitle || '').trim();
    const displayLabel = rawRole || 'Unspecified Role';
    const key = displayLabel.toLowerCase().replace(/\s+/g, ' ');
    if (!groups.has(key)) {
      groups.set(key, { key, label: displayLabel, candidates: [] });
    }
    groups.get(key).candidates.push(c);
  }
  return Array.from(groups.values()).sort((a, b) => {
    if (b.candidates.length !== a.candidates.length) {
      return b.candidates.length - a.candidates.length;
    }
    return a.label.localeCompare(b.label);
  });
}

function writeAllResumesSheet(ws, candidates, { summaryMeta, baseUrl = '', sourceLabel, requirementSourceLabel }) {
  const colCount = EXCEL_COLUMNS.length;
  EXCEL_COLUMNS.forEach((col, idx) => {
    ws.getColumn(idx + 1).width = col.width;
  });

  // Row 1: Title banner
  ws.getCell(1, 1).value = 'Gnanesh AI — Resume Shortlister Export';
  ws.getCell(1, 1).font = { name: 'Calibri', size: 14, bold: true, color: { argb: 'FF1E1B4B' } };
  ws.getCell(1, 1).alignment = { vertical: 'middle', horizontal: 'left' };
  ws.getRow(1).height = 28;
  for (let c = 1; c <= colCount; c += 1) {
    ws.getCell(1, c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEEF2FF' } };
  }

  // Row 2: Export metadata
  ws.getCell(2, 1).value = `Generated: ${summaryMeta.generatedLabel}`;
  ws.getCell(2, 1).font = { name: 'Calibri', size: 9.5, italic: true, color: { argb: 'FF475569' } };
  ws.getCell(2, 4).value = `Scope: ${summaryMeta.scopeLabel}`;
  ws.getCell(2, 4).font = { name: 'Calibri', size: 9.5, italic: true, color: { argb: 'FF475569' } };
  ws.getRow(2).height = 18;

  // Rows 3–4: Summary KPI cards
  const summaryCards = [
    { label: 'Total Candidates', value: summaryMeta.total, bg: 'FFEEF2FF', fg: 'FF1E1B4B' },
    { label: 'Shortlisted', value: summaryMeta.shortlisted, bg: 'FFDCFCE7', fg: 'FF166534' },
    { label: 'Rejected', value: summaryMeta.rejected, bg: 'FFFEE2E2', fg: 'FF991B1B' },
    { label: 'Failed / Errors', value: summaryMeta.failed, bg: 'FFFEF3C7', fg: 'FF92400E' },
    { label: 'Pending / Processing', value: summaryMeta.pending, bg: 'FFE0E7FF', fg: 'FF3730A3' },
  ];
  summaryCards.forEach((card, idx) => {
    const colIdx = idx + 1;
    const lblCell = ws.getCell(3, colIdx);
    lblCell.value = card.label;
    lblCell.font = { name: 'Calibri', size: 9.5, bold: true, color: { argb: card.fg } };
    lblCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: card.bg } };
    lblCell.alignment = { vertical: 'middle', horizontal: 'center' };
    lblCell.border = EXCEL_BORDER_THIN;

    const valCell = ws.getCell(4, colIdx);
    valCell.value = card.value;
    valCell.font = { name: 'Calibri', size: 13, bold: true, color: { argb: card.fg } };
    valCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: card.bg } };
    valCell.alignment = { vertical: 'middle', horizontal: 'center' };
    valCell.border = EXCEL_BORDER_THIN;
  });
  ws.getRow(3).height = 19;
  ws.getRow(4).height = 24;
  ws.getRow(5).height = 10;

  const headerRowNum = 6;
  writeExcelHeaderRow(ws, headerRowNum, 'FF172554');

  let rowCursor = headerRowNum + 1;
  candidates.forEach((c, idx) => {
    writeExcelDataRow(ws, rowCursor, c, {
      altTintArgb: 'FFF8FAFC',
      useAltTint: idx % 2 === 1,
      baseUrl,
      sourceLabel,
      requirementSourceLabel,
    });
    rowCursor += 1;
  });

  ws.views = [{ state: 'frozen', ySplit: headerRowNum, showGridLines: false }];
  ws.autoFilter = {
    from: { row: headerRowNum, column: 1 },
    to: { row: Math.max(headerRowNum, rowCursor - 1), column: colCount },
  };
}

function writeGroupedStatusSheet(ws, candidates, { bannerTitle, theme, baseUrl = '', sourceLabel, requirementSourceLabel }) {
  const colCount = EXCEL_COLUMNS.length;
  EXCEL_COLUMNS.forEach((col, idx) => {
    ws.getColumn(idx + 1).width = col.width;
  });

  // Row 1: Merged status banner matching reference layout
  ws.mergeCells(1, 1, 1, colCount);
  const banner = ws.getCell(1, 1);
  banner.value = bannerTitle;
  banner.font = { name: 'Calibri', size: 14, bold: true, color: { argb: theme.bannerFg } };
  banner.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.bannerBg } };
  banner.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  ws.getRow(1).height = 34;

  // Row 2: Clean spacer
  ws.getRow(2).height = 12;

  ws.views = [{ state: 'frozen', ySplit: 1, showGridLines: false }];

  const roleGroups = groupCandidatesByRole(candidates);
  if (roleGroups.length === 0) {
    ws.mergeCells(3, 1, 3, colCount);
    const emptyCell = ws.getCell(3, 1);
    emptyCell.value = 'No candidates in this status category.';
    emptyCell.font = { name: 'Calibri', size: 10.5, italic: true, color: { argb: 'FF64748B' } };
    emptyCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    ws.getRow(3).height = 28;
    return;
  }

  let rowCursor = 3;
  roleGroups.forEach((group, groupIdx) => {
    const count = group.candidates.length;
    const noun = count === 1 ? 'CANDIDATE' : 'CANDIDATES';

    // Role section heading row (merged across table width, matching reference workbook)
    ws.mergeCells(rowCursor, 1, rowCursor, colCount);
    const heading = ws.getCell(rowCursor, 1);
    heading.value = `${group.label.toUpperCase()} — ${count} ${noun}`;
    heading.font = { name: 'Calibri', size: 11.5, bold: true, color: { argb: theme.headingFg } };
    heading.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.headingBg } };
    heading.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    heading.border = {
      top: { style: 'thin', color: { argb: theme.accentBorder } },
      bottom: { style: 'medium', color: { argb: theme.accentBorder } },
      left: { style: 'thick', color: { argb: theme.accentBorder } },
      right: { style: 'thin', color: { argb: theme.accentBorder } },
    };
    ws.getRow(rowCursor).height = 26;
    rowCursor += 1;

    // Repeated column headers directly below each role section heading
    writeExcelHeaderRow(ws, rowCursor, 'FF334155');
    rowCursor += 1;

    // Only this role's candidates (sorted newest-first as supplied)
    group.candidates.forEach((c, idx) => {
      writeExcelDataRow(ws, rowCursor, c, {
        altTintArgb: theme.rowTintBg,
        useAltTint: idx % 2 === 0,
        baseUrl,
        sourceLabel,
        requirementSourceLabel,
      });
      rowCursor += 1;
    });

    // Visual spacing between role sections
    if (groupIdx < roleGroups.length - 1) {
      ws.getRow(rowCursor).height = 16;
      rowCursor += 1;
    }
  });
}

export async function exportCandidatesExcelBuffer(
  userId,
  {
    jobId,
    search,
    minScore,
    status,
    scope = 'all',
    source = 'all',
    baseUrl = '',
    includeGoogleForm = true,
    includeAllUsers = false,
  } = {},
  dbClient = db
) {
  const allowedSources = new Set([
    'google_sheets',
    'form_submissions',
    'public_form',
    'manual_pdf',
    'all',
  ]);
  const resolvedSource = allowedSources.has(String(source || ''))
    ? String(source)
    : includeGoogleForm
      ? 'all'
      : 'manual_pdf';

  const queryOpts =
    scope === 'all'
      ? { source: resolvedSource, includeGoogleForm, includeAllUsers, ...(jobId ? { jobId } : {}) }
      : { source: resolvedSource, includeGoogleForm, includeAllUsers, jobId, search, minScore, status };

  const { candidates: rawCandidates } = await listShortlistCandidates(userId, queryOpts, dbClient);

  // Guarantee zero duplicate candidates within any sheet (preserve newest-first order)
  const seenIds = new Set();
  const candidates = [];
  for (const c of rawCandidates) {
    if (!c?.id || seenIds.has(c.id)) continue;
    seenIds.add(c.id);
    candidates.push(c);
  }

  const shortlisted = [];
  const rejected = [];
  const failed = [];
  const pending = [];
  for (const c of candidates) {
    const bucket = classifyExcelStatusBucket(c.status);
    if (bucket === 'shortlisted') shortlisted.push(c);
    else if (bucket === 'rejected') rejected.push(c);
    else if (bucket === 'failed') failed.push(c);
    else pending.push(c);
  }

  const sourceLabel = (val) => {
    const s = String(val || 'manual_pdf');
    if (s.startsWith('google_sheets')) return 'Google Form';
    if (s === 'public_form') return 'Legacy Form';
    return 'Manual Upload';
  };

  const requirementSourceLabel = (val) => {
    if (val === 'system_baseline') return 'System Baseline';
    if (val === 'company_jd') return 'Company JD';
    if (val === 'placeholder_jd') return 'Brief Job Stub';
    return 'Not Configured';
  };

  const safeBaseUrl = sanitizeExportBaseUrl(baseUrl);
  const scopeLabel =
    resolvedSource === 'all'
      ? scope === 'all'
        ? 'All Authorized Candidates'
        : 'All Sources (Filtered)'
      : resolvedSource === 'manual_pdf'
        ? 'Manual Uploads'
        : resolvedSource === 'public_form'
          ? 'Legacy Form Submissions'
          : 'Google Form Submissions';

  const summaryMeta = {
    generatedLabel: new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC',
    scopeLabel,
    total: candidates.length,
    shortlisted: shortlisted.length,
    rejected: rejected.length,
    failed: failed.length,
    pending: pending.length,
  };

  const wb = new ExcelJS.Workbook();
  wb.creator = 'Gnanesh AI Resume Shortlister';
  wb.created = new Date();
  wb.modified = new Date();

  const opts = { baseUrl: safeBaseUrl, sourceLabel, requirementSourceLabel };

  // Sheet 1: Complete ungrouped list with summary KPIs at top
  writeAllResumesSheet(wb.addWorksheet('All Resumes'), candidates, {
    ...opts,
    summaryMeta,
  });

  // Sheets 2–5: Role-wise grouped sections matching the reference workbook layout
  writeGroupedStatusSheet(wb.addWorksheet('Shortlisted'), shortlisted, {
    ...opts,
    bannerTitle: 'SHORTLISTED CANDIDATES',
    theme: {
      bannerBg: 'FFD1FAE5',
      bannerFg: 'FF065F46',
      headingBg: 'FFECFDF5',
      headingFg: 'FF065F46',
      accentBorder: 'FF10B981',
      rowTintBg: 'FFF0FDF4',
    },
  });
  writeGroupedStatusSheet(wb.addWorksheet('Rejected'), rejected, {
    ...opts,
    bannerTitle: 'REJECTED CANDIDATES',
    theme: {
      bannerBg: 'FFFEE2E2',
      bannerFg: 'FF991B1B',
      headingBg: 'FFFEF2F2',
      headingFg: 'FF991B1B',
      accentBorder: 'FFEF4444',
      rowTintBg: 'FFFFF7F7',
    },
  });
  writeGroupedStatusSheet(wb.addWorksheet('Failed - Errors'), failed, {
    ...opts,
    bannerTitle: 'FAILED / ERROR CANDIDATES',
    theme: {
      bannerBg: 'FFFEF3C7',
      bannerFg: 'FF92400E',
      headingBg: 'FFFFFBEB',
      headingFg: 'FF92400E',
      accentBorder: 'FFF59E0B',
      rowTintBg: 'FFFFFBEB',
    },
  });
  writeGroupedStatusSheet(wb.addWorksheet('Pending - Processing'), pending, {
    ...opts,
    bannerTitle: 'PENDING / PROCESSING CANDIDATES',
    theme: {
      bannerBg: 'FFE0E7FF',
      bannerFg: 'FF3730A3',
      headingBg: 'FFEEF2FF',
      headingFg: 'FF3730A3',
      accentBorder: 'FF6366F1',
      rowTintBg: 'FFF5F3FF',
    },
  });

  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

export async function exportCandidatesCsv(
  userId,
  { jobId, tab = 'all', source, includeGoogleForm = true, includeAllUsers = false } = {},
  dbClient = db
) {
  const { candidates } = await listShortlistCandidates(
    userId,
    { jobId, source, includeGoogleForm, includeAllUsers },
    dbClient
  );
  const filtered = candidates.filter((c) => {
    if (tab === 'shortlisted') return c.status === 'shortlisted';
    if (tab === 'rejected') return c.status === 'rejected';
    return true;
  });

  const headers = [
    'Timestamp',
    'Full Name',
    'Email',
    'Job Position',
    'Experience',
    'Skills',
    'Resume Upload',
    'AI Match Score',
    'AI Summary',
    'Shortlist Status',
  ];
  const lines = [headers.map(csvCell).join(',')];
  for (const c of filtered) {
    lines.push(
      [
        c.createdAt,
        c.fullName,
        c.email || '',
        c.jobTitle,
        c.experienceLabel,
        c.matchedSkills.join('; '),
        c.resumeFilename,
        c.matchScore ?? '',
        c.aiSummary,
        c.status,
      ]
        .map(csvCell)
        .join(',')
    );
  }
  return lines.join('\n');
}
