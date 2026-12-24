import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { runMigration005ResumeShortlister } from '../database/db.js';
import {
  analyzeResumeAgainstJob,
  normalizeRubricAnalysis,
  parseAnalysisJson,
} from './resumeAnalysisService.js';
import {
  SCANNED_PDF_ERROR_MESSAGE,
  computeCandidateStats,
  createShortlistJob,
  exportCandidatesCsv,
  getAuthorizedCandidatePdf,
  getShortlistCandidateDetail,
  listShortlistCandidates,
  processBulkResumeUploads,
  processSingleResumeUpload,
  retryCandidateAnalysis,
  updateCandidateDecision,
  validatePdfUpload,
} from './resumeShortlisterService.js';

function createTestShortlisterDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-shortlist-'));
  const sqlite = new Database(path.join(tmpDir, 'test.db'));
  sqlite.exec(`
    CREATE TABLE schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const client = {
    isPostgres: false,
    async query(sql, params = []) {
      return sqlite.prepare(sql).all(...params);
    },
    async queryOne(sql, params = []) {
      return sqlite.prepare(sql).get(...params) || null;
    },
    async execute(sql, params = []) {
      const info = sqlite.prepare(sql).run(...params);
      return { changes: info.changes };
    },
  };

  return {
    client,
    storageRoot: path.join(tmpDir, 'resumes'),
    cleanup() {
      sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function makeFakePdfBuffer(label = 'Candidate Resume') {
  return Buffer.from(`%PDF-1.4\n% ${label}\n1 0 obj\n<<>>\nendobj\n%%EOF`, 'utf8');
}

test('Migration 005 creates shortlist tables cleanly and is idempotent', async () => {
  const { client, cleanup } = createTestShortlisterDb();
  try {
    const first = await runMigration005ResumeShortlister(client);
    assert.equal(first.applied, true);
    assert.equal(first.alreadyApplied, false);

    const second = await runMigration005ResumeShortlister(client);
    assert.equal(second.applied, false);
    assert.equal(second.alreadyApplied, true);
  } finally {
    cleanup();
  }
});

test('validatePdfUpload rejects non-PDFs, invalid magic bytes, and oversized files', () => {
  assert.throws(
    () =>
      validatePdfUpload({
        originalname: 'resume.docx',
        size: 100,
        buffer: makeFakePdfBuffer(),
      }),
    /Only PDF resume files/i
  );

  assert.throws(
    () =>
      validatePdfUpload({
        originalname: 'fake.pdf',
        size: 100,
        buffer: Buffer.from('not-a-pdf-header'),
      }),
    /Invalid PDF file signature/i
  );

  assert.throws(
    () =>
      validatePdfUpload({
        originalname: 'huge.pdf',
        size: 6 * 1024 * 1024,
        buffer: makeFakePdfBuffer(),
      }),
    /5 MB/i
  );

  const safeName = validatePdfUpload({
    originalname: '../../my resume.pdf',
    size: 64,
    buffer: makeFakePdfBuffer(),
  });
  assert.equal(safeName.endsWith('.pdf'), true);
  assert.equal(safeName.includes('..'), false);
});

test('parseAnalysisJson and normalizeRubricAnalysis enforce 100-point rubric and clamping', async () => {
  const parsed = parseAnalysisJson(
    '```json\n{"fullName":"A. Mehta","scoreBreakdown":{"skillsScore":99,"experienceScore":20,"depthScore":15,"transferableScore":8,"educationScore":4}}\n```'
  );
  const norm = normalizeRubricAnalysis(parsed, 75);
  assert.equal(norm.scoreBreakdown.skillsScore, 40); // clamped to max 40
  assert.equal(norm.matchScore, 40 + 20 + 15 + 8 + 4);
  assert.equal(norm.recommendedStatus, 'shortlisted');

  const analyzed = await analyzeResumeAgainstJob({
    resumeText: 'A. Mehta\nSenior Backend Engineer with 6 years in Python, FastAPI, PostgreSQL, AWS.',
    job: {
      title: 'Senior Backend Engineer',
      description: 'Build distributed APIs in Python and PostgreSQL.',
      requiredSkills: ['Python', 'FastAPI', 'PostgreSQL'],
      shortlistThreshold: 75,
    },
    completeChatImpl: async () =>
      JSON.stringify({
        fullName: 'A. Mehta',
        email: 'a@example.com',
        experienceLabel: '6 years',
        educationSummary: 'B.Tech CS',
        aiSummary: 'Strong match on Python, FastAPI, PostgreSQL.',
        scoreBreakdown: {
          skillsScore: 36,
          experienceScore: 22,
          depthScore: 17,
          transferableScore: 8,
          educationScore: 4,
        },
        matchedSkills: ['Python', 'FastAPI', 'PostgreSQL'],
        partialSkills: ['AWS'],
        missingSkills: ['Kubernetes'],
        keyStrengths: ['6 years Python/FastAPI backend experience'],
        missingEvidence: ['No Kubernetes evidence'],
      }),
  });
  assert.equal(analyzed.matchScore, 87);
  assert.equal(analyzed.recommendedStatus, 'shortlisted');
});

test('single upload, duplicate detection, bulk concurrency, retry, decision persistence, PDF auth, and accuracy stats', async () => {
  const { client, storageRoot, cleanup } = createTestShortlisterDb();
  try {
    await runMigration005ResumeShortlister(client);

    const job = await createShortlistJob(
      'user-a',
      {
        title: 'Senior React Engineer',
        description: 'Build React and TypeScript web apps.',
        requiredSkills: ['React', 'TypeScript'],
        experienceRequirement: '4+ years',
      },
      client
    );

    const mockParse = async ({ originalname }) => ({
      extractedText: `Resume text for ${originalname}. Built React and TypeScript applications for 5 years.`,
    });

    let failSecondOnce = true;
    const mockAnalyze = async ({ resumeText }) => {
      if (failSecondOnce && resumeText.includes('cand2.pdf')) {
        failSecondOnce = false;
        throw new Error('Temporary AI 503 error');
      }
      return {
        fullName: resumeText.includes('cand2.pdf') ? 'Priya Sharma' : 'Arjun Mehta',
        email: 'cand@example.com',
        phone: null,
        experienceLabel: '5 years',
        educationSummary: 'B.E.',
        aiSummary: 'Matched React and TypeScript.',
        matchScore: 88,
        recommendedStatus: 'shortlisted',
        scoreBreakdown: {
          skillsScore: 36,
          experienceScore: 22,
          depthScore: 17,
          transferableScore: 8,
          educationScore: 5,
        },
        matchedSkills: ['React', 'TypeScript'],
        partialSkills: [],
        missingSkills: [],
        keyStrengths: ['5 years React experience'],
        missingEvidence: [],
        analysisModel: 'gemini-test',
      };
    };

    // Single upload + duplicate detection
    const buf1 = makeFakePdfBuffer('cand1');
    const firstUpload = await processSingleResumeUpload({
      userId: 'user-a',
      job,
      file: { originalname: 'cand1.pdf', size: buf1.length, buffer: buf1 },
      dbClient: client,
      storageRoot,
      parseDocImpl: mockParse,
      analyzeImpl: mockAnalyze,
    });
    assert.equal(firstUpload.duplicate, false);
    assert.equal(firstUpload.matchScore, 88);

    const dupUpload = await processSingleResumeUpload({
      userId: 'user-a',
      job,
      file: { originalname: 'cand1-copy.pdf', size: buf1.length, buffer: buf1 },
      dbClient: client,
      storageRoot,
      parseDocImpl: mockParse,
      analyzeImpl: mockAnalyze,
    });
    assert.equal(dupUpload.duplicate, true);
    assert.equal(dupUpload.candidateId, firstUpload.candidateId);

    // Bulk upload with one failed file + retry
    const buf2 = makeFakePdfBuffer('cand2');
    const buf3 = makeFakePdfBuffer('cand3');
    const bulkResults = await processBulkResumeUploads({
      userId: 'user-a',
      job,
      concurrency: 2,
      files: [
        { originalname: 'cand2.pdf', size: buf2.length, buffer: buf2 },
        { originalname: 'cand3.pdf', size: buf3.length, buffer: buf3 },
      ],
      dbClient: client,
      storageRoot,
      parseDocImpl: mockParse,
      analyzeImpl: mockAnalyze,
    });
    assert.equal(bulkResults[0].status, 'failed');
    assert.equal(bulkResults[1].status, 'shortlisted');

    const retried = await retryCandidateAnalysis('user-a', bulkResults[0].candidateId, {
      dbClient: client,
      parseDocImpl: mockParse,
      analyzeImpl: mockAnalyze,
    });
    assert.equal(retried.candidate.fullName, 'Priya Sharma');
    assert.equal(retried.candidate.matchScore, 88);

    // Decision persistence & Match Accuracy vs Average Match Score
    const updated = await updateCandidateDecision(
      'user-a',
      firstUpload.candidateId,
      { status: 'shortlisted', notes: 'Strong portfolio' },
      client
    );
    assert.equal(updated.candidate.recruiterNotes, 'Strong portfolio');

    const listWithoutOutcomes = await listShortlistCandidates('user-a', {}, client);
    assert.equal(listWithoutOutcomes.stats.averageMatchScore, 88);
    assert.equal(listWithoutOutcomes.stats.matchAccuracy, null);

    // Recording verifiedOutcome unlocks true matchAccuracy
    await updateCandidateDecision(
      'user-a',
      firstUpload.candidateId,
      { verifiedOutcome: 'hired' },
      client
    );
    const listWithOutcome = await listShortlistCandidates('user-a', {}, client);
    assert.equal(listWithOutcome.stats.matchAccuracy, 100);

    // Ownership isolation: User B cannot view User A's candidate, update decision, or download PDF
    const otherDetail = await getShortlistCandidateDetail('user-b', firstUpload.candidateId, client);
    assert.equal(otherDetail, null);
    await assert.rejects(
      () => getAuthorizedCandidatePdf('user-b', firstUpload.candidateId, client, storageRoot),
      /not found/i
    );
    const ownerPdf = await getAuthorizedCandidatePdf(
      'user-a',
      firstUpload.candidateId,
      client,
      storageRoot
    );
    assert.equal(fs.existsSync(ownerPdf.filePath), true);

    // CSV Export
    const csv = await exportCandidatesCsv('user-a', { tab: 'shortlisted' }, client);
    assert.match(csv, /"Timestamp","Full Name","Email"/);
    assert.match(csv, /Arjun Mehta/);
  } finally {
    cleanup();
  }
});

test('computeCandidateStats separates averageMatchScore from matchAccuracy', () => {
  const stats = computeCandidateStats([
    { status: 'shortlisted', matchScore: 90, verifiedOutcome: null },
    { status: 'in_review', matchScore: 70, verifiedOutcome: null },
  ]);
  assert.equal(stats.averageMatchScore, 80);
  assert.equal(stats.matchAccuracy, null);
});

test('malformed Gemini JSON marks candidate failed cleanly and PDF path traversal is blocked', async () => {
  const { client, storageRoot, cleanup } = createTestShortlisterDb();
  try {
    await runMigration005ResumeShortlister(client);
    const job = await createShortlistJob(
      'user-sec',
      { title: 'Security Test Role', description: 'Verify error & path handling' },
      client
    );
    const buf = makeFakePdfBuffer('malformed-ai');
    const res = await processSingleResumeUpload({
      userId: 'user-sec',
      job,
      file: { originalname: 'cand.pdf', size: buf.length, buffer: buf },
      dbClient: client,
      storageRoot,
      parseDocImpl: async () => ({ extractedText: 'Valid extracted resume text with enough length for testing.' }),
      analyzeImpl: async () => {
        parseAnalysisJson('not-valid-json-at-all');
      },
    });
    assert.equal(res.status, 'failed');
    assert.match(res.error, /did not contain valid JSON/i);

    // Simulate tampered resume_storage_path attempting path traversal outside storageRoot
    await client.execute(
      'UPDATE shortlist_candidates SET resume_storage_path = ? WHERE id = ?',
      [path.resolve(storageRoot, '../../etc/passwd'), res.candidateId]
    );
    await assert.rejects(
      () => getAuthorizedCandidatePdf('user-sec', res.candidateId, client, storageRoot),
      /unavailable/i
    );
  } finally {
    cleanup();
  }
});

test('analyzeResumeAgainstJob defaults to gemini-3-flash-preview and maps TimeoutError to AI analysis timed out', async () => {
  let capturedModel = null;
  const ok = await analyzeResumeAgainstJob({
    resumeText: 'A. Mehta — 5 years building Python, FastAPI, PostgreSQL backend services.',
    job: { title: 'Backend Engineer', description: 'Python and PostgreSQL APIs.' },
    completeChatImpl: async ({ model }) => {
      capturedModel = model;
      return JSON.stringify({
        fullName: 'A. Mehta',
        scoreBreakdown: { skillsScore: 30, experienceScore: 20, depthScore: 15, transferableScore: 8, educationScore: 4 },
        matchedSkills: ['Python', 'PostgreSQL'],
      });
    },
  });
  assert.equal(capturedModel, 'gemini-3-flash-preview');
  assert.equal(ok.analysisModel, 'gemini-3-flash-preview');
  assert.equal(ok.matchScore, 77);

  await assert.rejects(
    () =>
      analyzeResumeAgainstJob({
        resumeText: 'A. Mehta — 5 years building Python, FastAPI, PostgreSQL backend services.',
        job: { title: 'Backend Engineer', description: 'Python and PostgreSQL APIs.' },
        completeChatImpl: async () => {
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          throw err;
        },
      }),
    (err) => err.message === 'AI analysis timed out' && err.status === 504
  );
});

test('processSingleResumeUpload and retryCandidateAnalysis handle scanned PDFs clearly without calling Gemini', async () => {
  const { client, storageRoot, cleanup } = createTestShortlisterDb();
  try {
    await runMigration005ResumeShortlister(client);
    const job = await createShortlistJob(
      'user-scan',
      { title: 'QA Role', description: 'Testing role' },
      client
    );
    const pdfBuf = Buffer.from('%PDF-1.7\n% scan image only\n%%EOF\n', 'utf8');
    let aiCalls = 0;

    const uploadRes = await processSingleResumeUpload({
      userId: 'user-scan',
      job,
      file: { originalname: 'scanned_cv.pdf', size: pdfBuf.length, buffer: pdfBuf },
      dbClient: client,
      storageRoot,
      parseDocImpl: async () => ({
        extractedText: '',
        metadata: { isScannedPdf: true, pageCount: 1, charCount: 0 },
      }),
      analyzeImpl: async () => {
        aiCalls += 1;
        throw new Error('Should not be called');
      },
    });
    assert.equal(uploadRes.status, 'failed');
    assert.equal(uploadRes.error, SCANNED_PDF_ERROR_MESSAGE);
    assert.equal(aiCalls, 0);

    await assert.rejects(
      () =>
        retryCandidateAnalysis('user-scan', uploadRes.candidateId, {
          dbClient: client,
          parseDocImpl: async () => ({
            extractedText: '',
            metadata: { isScannedPdf: true, pageCount: 1, charCount: 0 },
          }),
          analyzeImpl: async () => {
            aiCalls += 1;
            throw new Error('Should not be called');
          },
        }),
      (err) => err.status === 400 && err.message === SCANNED_PDF_ERROR_MESSAGE
    );
    assert.equal(aiCalls, 0);

    const detail = await getShortlistCandidateDetail('user-scan', uploadRes.candidateId, client);
    assert.equal(detail.candidate.status, 'failed');
    assert.equal(detail.candidate.analysisError, SCANNED_PDF_ERROR_MESSAGE);
  } finally {
    cleanup();
  }
});
