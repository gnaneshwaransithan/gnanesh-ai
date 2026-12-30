import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import express from 'express';
import cookieParser from 'cookie-parser';
import { PDFDocument } from 'pdf-lib';
import apiRoutes from '../routes/api.js';
import db, { initDatabase } from '../database/db.js';
import { errorHandler } from '../middleware/errorHandler.js';
import { downloadCandidateReportPdfHandler } from '../controllers/resumeShortlisterController.js';
import {
  buildRubricRows,
  generateCandidateReportPdfBuffer,
  sanitizePdfText,
  sanitizeReportFilename,
} from './candidateReportPdfService.js';

const require = createRequire(import.meta.url);
const { PDFParse } = require('pdf-parse');

async function extractPdfTextAndCount(buffer) {
  const doc = await PDFDocument.load(buffer);
  const pageCount = doc.getPageCount();
  const parser = new PDFParse({ data: buffer });
  try {
    const parsed = await parser.getText();
    return { text: parsed.text || '', pageCount };
  } finally {
    await parser.destroy().catch(() => {});
  }
}

function makeCompleteCandidate() {
  return {
    id: 'cand_complete_001',
    userId: 'user_1',
    jobId: 'job_1',
    fullName: 'Ananya Sundaram',
    email: 'ananya.sundaram@example.com',
    phone: '+91 98765 43210',
    portfolioUrl: 'https://github.com/ananya-sundaram',
    portfolioUrlKind: 'portfolio',
    appliedPosition: 'Senior Full Stack Engineer',
    jobTitle: 'Senior Full Stack Engineer',
    experienceLabel: '6.5 years',
    educationSummary: 'B.E. Computer Science, Anna University',
    resumeFilename: 'ananya_sundaram_resume.pdf',
    resumeSizeBytes: 245760,
    source: 'google_sheets_sync',
    status: 'shortlisted',
    matchScore: 92,
    scoreBreakdown: {
      skillsScore: 38,
      experienceScore: 23,
      depthScore: 18,
      transferableScore: 9,
      educationScore: 4,
    },
    matchedSkills: ['React', 'Node.js', 'PostgreSQL', 'TypeScript', 'Docker'],
    partialSkills: ['Kubernetes', 'GraphQL'],
    missingSkills: ['Terraform'],
    keyStrengths: [
      'Led migration of monolithic ERP to Node.js and PostgreSQL microservices.',
      'Built responsive React dashboards used by 20,000+ monthly active users.',
    ],
    missingEvidence: ['No explicit Terraform infrastructure-as-code project mentioned.'],
    aiSummary:
      'Strong technical alignment across React, Node.js, PostgreSQL, and Docker with clear production leadership.',
    recruiterNotes: 'Recommended for technical panel round with Balaji sir.',
    analysisModel: 'gemini-3-flash-preview',
    appliedAt: '2026-12-28T09:15:00.000Z',
    analyzedAt: '2026-12-28T09:17:00.000Z',
    job: {
      title: 'Senior Full Stack Engineer',
      description: 'Architect and deliver scalable React, Node.js, and PostgreSQL web applications.',
      requiredSkills: ['React', 'Node.js', 'PostgreSQL', 'Docker', 'Terraform'],
      experienceRequirement: '5+ years building production full-stack applications',
    },
  };
}

test('Scenario 1: Complete evaluation candidate exports full PDF including Detailed Score Breakdown', async () => {
  const candidate = makeCompleteCandidate();
  const similar = [
    { id: 'cand_sim_1', fullName: 'Karthik Raj', roleLabel: 'Full Stack Engineer', matchScore: 84, status: 'in_review' },
  ];

  const buffer = await generateCandidateReportPdfBuffer(candidate, similar);
  assert.ok(Buffer.isBuffer(buffer));
  assert.equal(buffer.subarray(0, 5).toString('ascii'), '%PDF-');

  const { text, pageCount } = await extractPdfTextAndCount(buffer);
  assert.ok(pageCount >= 1);

  // Core sections & contact info
  assert.match(text, /Candidate Evaluation Report/i);
  assert.match(text, /Ananya Sundaram/);
  assert.match(text, /ananya\.sundaram@example\.com/);
  assert.match(text, /\+91 98765 43210/);
  assert.match(text, /Senior Full Stack Engineer/);
  assert.match(text, /92%/);
  assert.match(text, /EXCELLENT MATCH/);
  assert.match(text, /Google Form/);
  assert.match(text, /ananya_sundaram_resume\.pdf/);

  // Complete Detailed Score Breakdown & exact scores
  assert.match(text, /Detailed Score Breakdown/i);
  assert.match(text, /Role-Critical Skills/);
  assert.match(text, /38 \/ 40/);
  assert.match(text, /Hands-on Experience & Projects/);
  assert.match(text, /23 \/ 25/);
  assert.match(text, /Skills Depth & Evidence/);
  assert.match(text, /18 \/ 20/);
  assert.match(text, /Related Transferable Skills/);
  assert.match(text, /9 \/ 10/);
  assert.match(text, /Qualifications & Certifications/);
  assert.match(text, /4 \/ 5/);
  assert.match(text, /92 \/ 100/);

  // Strengths, weaknesses, skills, notes, similar candidates, footer
  assert.match(text, /Led migration of monolithic ERP/);
  assert.match(text, /No explicit Terraform/);
  assert.match(text, /React[\s,]+Node\.js[\s,]+PostgreSQL[\s,]+TypeScript[\s,]+Docker/);
  assert.match(text, /Recommended for technical panel round with Balaji sir/);
  assert.match(text, /Karthik Raj/);
  assert.match(text, new RegExp(`Page 1 of ${pageCount}`));
});

test('Scenario 2: Long Detailed Score Breakdown paginates cleanly with repeating headers and zero truncation', async () => {
  const candidate = makeCompleteCandidate();
  const longReq = 'Deep hands-on production ownership across distributed event-driven services, SQL query optimization, zero-downtime schema migrations, automated CI/CD verification pipelines, observability dashboards, incident response, and cross-functional mentoring. '.repeat(5);
  const longEvid = 'Resume explicitly details six consecutive enterprise rollouts covering Node.js APIs, PostgreSQL partitioning, Redis caching layers, containerized staging environments, and executive reporting modules delivered under tight SLA commitments. '.repeat(6);
  candidate.job.requiredSkills = Array.from({ length: 35 }, (_, i) => `CoreSkill_${i + 1}`);
  candidate.matchedSkills = Array.from({ length: 35 }, (_, i) => `CoreSkill_${i + 1}`);
  candidate.job.experienceRequirement = longReq;
  candidate.aiSummary = longEvid;
  candidate.scoreBreakdown = {
    skillsScore: 36,
    experienceScore: 22,
    depthScore: 17,
    transferableScore: 8,
    educationScore: 4,
    architectureReview: {
      label: 'System Architecture Review',
      score: 9,
      max: 10,
      requirement: longReq,
      explanation: `${longEvid} FINAL_ARCHITECTURE_MARKER`,
    },
  };

  const rows = buildRubricRows(candidate);
  assert.equal(rows.length, 6);

  const buffer = await generateCandidateReportPdfBuffer(candidate);
  const { text, pageCount } = await extractPdfTextAndCount(buffer);
  assert.ok(pageCount >= 2, `Expected multi-page PDF for long breakdown, got ${pageCount}`);
  assert.match(text, /FINAL_ARCHITECTURE_MARKER/);
  assert.match(text, /TOTAL EVALUATION SCORE/);
  assert.match(text, /CoreSkill_35/);
  // Repeating table header appears at least twice
  const headerMatches = text.match(/Resume Evidence \/ Explanation/gi) || [];
  assert.ok(headerMatches.length >= 2, `Expected repeating header >= 2 times, got ${headerMatches.length}`);
  assert.match(text, new RegExp(`Page ${pageCount} of ${pageCount}`));
});

test('Scenario 3: Missing optional fields render gracefully without undefined/null artifacts', async () => {
  const minimalCandidate = {
    id: 'cand_minimal_002',
    fullName: 'Minimal Applicant',
    status: 'failed',
    analysisError: 'Resume is a scanned or image-only PDF with no extractable text.',
    matchScore: null,
    scoreBreakdown: {},
    matchedSkills: [],
    partialSkills: [],
    missingSkills: [],
    keyStrengths: [],
    missingEvidence: [],
  };

  const buffer = await generateCandidateReportPdfBuffer(minimalCandidate, []);
  const { text, pageCount } = await extractPdfTextAndCount(buffer);
  assert.ok(pageCount >= 1);
  assert.match(text, /Minimal Applicant/);
  assert.match(text, /SCANNED PDF/);
  assert.match(text, /N\/A/);
  assert.match(text, /Not provided/);
  assert.match(text, /scanned or image-only PDF/i);
  assert.doesNotMatch(text, /\bundefined\b/i);
  assert.doesNotMatch(text, /\bnull\b/i);
});

test('Scenario 4: Multi-page evaluation with Unicode symbols/emojis sanitizes safely and keeps all sections', async () => {
  assert.equal(sanitizePdfText('Salary ₹12L — “Lead” → 🎉'), 'Salary INR 12L - "Lead" -> ');
  assert.equal(sanitizeReportFilename('Balaji / Sr. Dev!!'), 'balaji-sr-dev-evaluation-report.pdf');

  const candidate = makeCompleteCandidate();
  candidate.aiSummary = 'Candidate delivered ₹50L cost savings — “zero downtime” → great culture fit 🎉. '.repeat(28);
  candidate.keyStrengths = Array.from(
    { length: 22 },
    (_, i) => `Strength #${i + 1}: Delivered scalable feature module ${i + 1} with measurable business impact — 99.9% uptime.`
  );
  candidate.missingEvidence = Array.from(
    { length: 16 },
    (_, i) => `Gap #${i + 1}: Additional evidence requested for competency area ${i + 1} during technical interview.`
  );
  candidate.recruiterNotes = 'FINAL_MULTIPAGE_RECRUITER_NOTES_CHECK — Follow up after panel interview.';

  const buffer = await generateCandidateReportPdfBuffer(candidate, [
    { id: 'sim_end', fullName: 'FINAL_SIMILAR_CANDIDATE', roleLabel: 'Full Stack Lead', matchScore: 88, status: 'shortlisted' },
  ]);
  const { text, pageCount } = await extractPdfTextAndCount(buffer);
  assert.ok(pageCount >= 3, `Expected >= 3 pages, got ${pageCount}`);
  assert.match(text, /INR 50L/);
  assert.match(text, /Strength #22:/);
  assert.match(text, /Gap #16:/);
  assert.match(text, /FINAL_MULTIPAGE_RECRUITER_NOTES_CHECK/);
  assert.match(text, /FINAL_SIMILAR_CANDIDATE/);
  for (let p = 1; p <= pageCount; p += 1) {
    assert.match(text, new RegExp(`Page ${p} of ${pageCount}`));
  }
});

test('HTTP route /shortlister/candidates/:id/report.pdf enforces auth, RBAC, ownership, and safe headers', async () => {
  await initDatabase();
  const suffix = crypto.randomUUID().slice(0, 8);
  const ownerId = `pdf_owner_${suffix}`;
  const otherId = `pdf_other_${suffix}`;
  const adminId = `pdf_admin_${suffix}`;
  const manualCandId = `cand_manual_${suffix}`;
  const gformCandId = `cand_gform_${suffix}`;
  const now = new Date().toISOString();

  await db.execute(
    `INSERT INTO users (id, name, email, password_hash, role, created_at) VALUES (?, ?, ?, 'hash', 'user', ?)`,
    [ownerId, 'Owner User', `owner-${suffix}@example.com`, now]
  );
  await db.execute(
    `INSERT INTO users (id, name, email, password_hash, role, created_at) VALUES (?, ?, ?, 'hash', 'user', ?)`,
    [otherId, 'Other User', `other-${suffix}@example.com`, now]
  );
  await db.execute(
    `INSERT INTO users (id, name, email, password_hash, role, created_at) VALUES (?, ?, ?, 'hash', 'admin', ?)`,
    [adminId, 'Admin User', `admin-${suffix}@example.com`, now]
  );

  const breakdownJson = JSON.stringify({
    skillsScore: 35,
    experienceScore: 20,
    depthScore: 16,
    transferableScore: 8,
    educationScore: 4,
  });

  await db.execute(
    `INSERT INTO shortlist_candidates
      (id, user_id, job_id, full_name, email, phone, experience_label, resume_filename, resume_storage_path,
       match_score, score_breakdown_json, matched_skills_json, partial_skills_json, missing_skills_json,
       key_strengths_json, missing_evidence_json, education_summary, ai_summary, status, source, created_at, updated_at)
     VALUES (?, ?, 'unconfigured', 'Manual PDF Candidate', 'manual@example.com', '9876543210', '4 yrs', 'manual.pdf', NULL,
       83, ?, '["React","Node.js"]', '["SQL"]', '["AWS"]', '["Strong delivery"]', '["AWS gap"]', 'B.E. CSE',
       'Good fit overall.', 'shortlisted', 'manual_pdf', ?, ?)`,
    [manualCandId, ownerId, breakdownJson, now, now]
  );
  await db.execute(
    `INSERT INTO shortlist_candidates
      (id, user_id, job_id, full_name, email, source, status, match_score, score_breakdown_json, created_at, updated_at)
     VALUES (?, ?, 'unconfigured', 'GForm Restricted Candidate', 'gf@example.com', 'google_sheets_sync', 'in_review', 72, ?, ?, ?)`,
    [gformCandId, adminId, breakdownJson, now, now]
  );

  const prodApp = express();
  prodApp.use(cookieParser());
  prodApp.use('/api', apiRoutes);
  prodApp.use(errorHandler);

  const ctrlApp = express();
  ctrlApp.use((req, _res, next) => {
    const uid = req.headers['x-test-user'];
    const role = req.headers['x-test-role'] || 'user';
    if (uid) req.user = { id: uid, role };
    next();
  });
  ctrlApp.get('/api/shortlister/candidates/:id/report.pdf', downloadCandidateReportPdfHandler);
  ctrlApp.use(errorHandler);

  const prodServer = await new Promise((resolve) => {
    const s = prodApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const ctrlServer = await new Promise((resolve) => {
    const s = ctrlApp.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const prodBase = `http://127.0.0.1:${prodServer.address().port}/api`;
    const ctrlBase = `http://127.0.0.1:${ctrlServer.address().port}/api`;

    // 1. Unauthenticated -> 401
    const unauth = await fetch(`${prodBase}/shortlister/candidates/${manualCandId}/report.pdf`);
    assert.equal(unauth.status, 401);

    // 2. Wrong user -> 404
    const wrongUser = await fetch(`${ctrlBase}/shortlister/candidates/${manualCandId}/report.pdf`, {
      headers: { 'x-test-user': otherId, 'x-test-role': 'user' },
    });
    assert.equal(wrongUser.status, 404);

    // 3. Regular user cannot access Google Form candidate -> 404 (filtered by user_id) or 403
    const nonAdminGf = await fetch(`${ctrlBase}/shortlister/candidates/${gformCandId}/report.pdf`, {
      headers: { 'x-test-user': ownerId, 'x-test-role': 'user' },
    });
    assert.ok(nonAdminGf.status === 403 || nonAdminGf.status === 404);

    // 4. Owner downloads valid evaluation PDF with complete Detailed Score Breakdown
    const okRes = await fetch(`${ctrlBase}/shortlister/candidates/${manualCandId}/report.pdf`, {
      headers: { 'x-test-user': ownerId, 'x-test-role': 'user' },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('content-type'), 'application/pdf');
    assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(okRes.headers.get('cache-control'), 'private, no-store');
    assert.match(okRes.headers.get('content-disposition') || '', /attachment; filename="manual-pdf-candidate-evaluation-report\.pdf"/);

    const pdfBuf = Buffer.from(await okRes.arrayBuffer());
    assert.equal(pdfBuf.subarray(0, 5).toString('ascii'), '%PDF-');
    const { text } = await extractPdfTextAndCount(pdfBuf);
    assert.match(text, /Manual PDF Candidate/);
    assert.match(text, /Detailed Score Breakdown/i);
    assert.match(text, /35 \/ 40/);

    // 5. Admin downloads Google Form candidate PDF -> 200
    const adminRes = await fetch(`${ctrlBase}/shortlister/candidates/${gformCandId}/report.pdf`, {
      headers: { 'x-test-user': adminId, 'x-test-role': 'admin' },
    });
    assert.equal(adminRes.status, 200);
    const adminBuf = Buffer.from(await adminRes.arrayBuffer());
    assert.equal(adminBuf.subarray(0, 5).toString('ascii'), '%PDF-');
  } finally {
    prodServer.closeAllConnections?.();
    ctrlServer.closeAllConnections?.();
    prodServer.close();
    ctrlServer.close();
    await db.execute('DELETE FROM shortlist_candidates WHERE id IN (?, ?)', [manualCandId, gformCandId]);
    await db.execute('DELETE FROM users WHERE id IN (?, ?, ?)', [ownerId, otherId, adminId]);
  }
});
