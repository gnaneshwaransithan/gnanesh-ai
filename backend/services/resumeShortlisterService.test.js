import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { runMigration005ResumeShortlister } from '../database/db.js';
import {
  AI_ERROR_CODES,
  RESUME_ANALYSIS_RESPONSE_SCHEMA,
  analyzeResumeAgainstJob,
  normalizeRubricAnalysis,
  parseAnalysisJson,
  validateAnalysisPayload,
} from './resumeAnalysisService.js';
import { completeGeminiChat } from './geminiService.js';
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
import { resolveCandidatePdfResult } from '../controllers/resumeShortlisterController.js';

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

test('ST-02: getAuthorizedCandidatePdf supports structured Drive recovery while preserving strict auth and 404 guards', async () => {
  const { client, storageRoot, cleanup } = createTestShortlisterDb();
  try {
    await runMigration005ResumeShortlister(client);
    await client.execute('ALTER TABLE shortlist_candidates ADD COLUMN drive_file_id TEXT');

    const job = await createShortlistJob(
      'owner-1',
      { title: 'Support Role', description: 'Verify missing-PDF Drive recovery.' },
      client
    );
    const pdfBuf = makeFakePdfBuffer('st02-existing');
    const uploaded = await processSingleResumeUpload({
      userId: 'owner-1',
      job,
      file: { originalname: 'alice.pdf', size: pdfBuf.length, buffer: pdfBuf },
      dbClient: client,
      storageRoot,
      parseDocImpl: async () => ({ extractedText: 'Valid extracted resume text with enough length.' }),
      analyzeImpl: async () => ({
        fullName: 'Alice Test',
        email: 'alice@example.invalid',
        phone: null,
        experienceLabel: '3 years',
        educationSummary: 'B.E.',
        aiSummary: 'Solid match',
        matchScore: 80,
        recommendedStatus: 'shortlisted',
        scoreBreakdown: {
          skillsScore: 30,
          experienceScore: 20,
          depthScore: 15,
          transferableScore: 10,
          educationScore: 5,
        },
        matchedSkills: [],
        partialSkills: [],
        missingSkills: [],
        keyStrengths: [],
        missingEvidence: [],
        analysisModel: 'gemini-test',
      }),
    });

    // 1. Existing local PDF still works identically (missing: false)
    const existingInfo = await getAuthorizedCandidatePdf(
      'owner-1',
      uploaded.candidateId,
      client,
      storageRoot,
      { allowDriveRecovery: true }
    );
    assert.equal(existingInfo.missing, false);
    assert.equal(existingInfo.isRemote, false);
    assert.equal(fs.existsSync(existingInfo.filePath), true);

    // Delete local file to simulate ephemeral disk loss
    fs.unlinkSync(existingInfo.filePath);

    // 2. Missing local PDF with NO drive_file_id still throws 404
    await assert.rejects(
      () =>
        getAuthorizedCandidatePdf('owner-1', uploaded.candidateId, client, storageRoot, {
          allowDriveRecovery: true,
        }),
      (err) => err.status === 404
    );

    // 3. Invalid drive_file_id does not trigger recovery
    await client.execute('UPDATE shortlist_candidates SET drive_file_id = ? WHERE id = ?', [
      '../bad',
      uploaded.candidateId,
    ]);
    await assert.rejects(
      () =>
        getAuthorizedCandidatePdf('owner-1', uploaded.candidateId, client, storageRoot, {
          allowDriveRecovery: true,
        }),
      (err) => err.status === 404
    );

    // 4. Valid drive_file_id + allowDriveRecovery:false (legacy default) still throws 404
    const validDriveId = '1AbCdEfGhIjKlMnOpQrStUvWx';
    await client.execute('UPDATE shortlist_candidates SET drive_file_id = ? WHERE id = ?', [
      validDriveId,
      uploaded.candidateId,
    ]);
    await assert.rejects(
      () => getAuthorizedCandidatePdf('owner-1', uploaded.candidateId, client, storageRoot),
      (err) => err.status === 404
    );

    // 5. Unauthorized user NEVER gets recoverable result
    await assert.rejects(
      () =>
        getAuthorizedCandidatePdf('intruder-2', uploaded.candidateId, client, storageRoot, {
          allowDriveRecovery: true,
        }),
      (err) => err.status === 404
    );

    // 6. Missing local PDF + valid drive_file_id + authorized owner returns structured missing result
    const missingRes = await getAuthorizedCandidatePdf(
      'owner-1',
      uploaded.candidateId,
      client,
      storageRoot,
      { allowDriveRecovery: true }
    );
    assert.deepEqual(missingRes, {
      storageRef: null,
      filePath: null,
      ownerUserId: 'owner-1',
      isRemote: false,
      missing: true,
      driveFileId: validDriveId,
      filename: 'alice.pdf',
    });

    // 7. Out-of-root local path + valid drive_file_id returns missing:true with null filePath/storageRef
    await client.execute('UPDATE shortlist_candidates SET resume_storage_path = ? WHERE id = ?', [
      '/Users/dev/old-path/alice.pdf',
      uploaded.candidateId,
    ]);
    const migratedPathRes = await getAuthorizedCandidatePdf(
      'owner-1',
      uploaded.candidateId,
      client,
      storageRoot,
      { allowDriveRecovery: true }
    );
    assert.equal(migratedPathRes.missing, true);
    assert.equal(migratedPathRes.filePath, null);
    assert.equal(migratedPathRes.storageRef, null);
    assert.equal(migratedPathRes.driveFileId, validDriveId);

    // 8. NULL resume_storage_path + valid drive_file_id returns missing:true
    await client.execute('UPDATE shortlist_candidates SET resume_storage_path = NULL WHERE id = ?', [
      uploaded.candidateId,
    ]);
    const nullPathRes = await getAuthorizedCandidatePdf(
      'owner-1',
      uploaded.candidateId,
      client,
      storageRoot,
      { allowDriveRecovery: true }
    );
    assert.equal(nullPathRes.missing, true);
    assert.equal(nullPathRes.driveFileId, validDriveId);

    // 9. Remote pg:// ownership mismatch still throws 403 even with allowDriveRecovery:true
    await client.execute('UPDATE shortlist_candidates SET resume_storage_path = ? WHERE id = ?', [
      'pg://resumes/other-user/cand.pdf',
      uploaded.candidateId,
    ]);
    await assert.rejects(
      () =>
        getAuthorizedCandidatePdf('owner-1', uploaded.candidateId, client, storageRoot, {
          allowDriveRecovery: true,
        }),
      (err) => err.status === 403
    );
  } finally {
    cleanup();
  }
});

test('ST-02: resolveCandidatePdfResult handles Drive recovery success, failure, invalid bytes, missing Drive ID, and existing files', async () => {
  const validPdf = makeFakePdfBuffer('st02-recovered');
  const existing = { candidate: { id: 'cand-1', driveFileId: '1AbCdEfGhIjKlMnOpQrStUvWx' } };

  // 1. Missing local PDF + recovery succeeds with valid PDF
  let recoverCalls = 0;
  const okLocal = await resolveCandidatePdfResult({
    userId: 'owner-1',
    candidateId: 'cand-1',
    existing,
    canReadAll: true,
    getAuthorizedPdfFn: async () => ({
      storageRef: null,
      filePath: null,
      ownerUserId: 'owner-1',
      isRemote: false,
      missing: true,
      driveFileId: existing.candidate.driveFileId,
      filename: 'alice.pdf',
    }),
    recoverDrivePdfFn: async ({ candidateRow }) => {
      recoverCalls += 1;
      assert.equal(candidateRow.user_id, 'owner-1');
      assert.equal(candidateRow.drive_file_id, existing.candidate.driveFileId);
      return { buffer: validPdf };
    },
  });
  assert.equal(recoverCalls, 1);
  assert.equal(okLocal.status, 'buffer');
  assert.deepEqual(okLocal.buffer, validPdf);

  // 2. Drive recovery throws -> safe missing status (no unhandled exception)
  const thrown = await resolveCandidatePdfResult({
    userId: 'owner-1',
    candidateId: 'cand-1',
    existing,
    canReadAll: true,
    getAuthorizedPdfFn: async () => ({
      storageRef: null,
      filePath: null,
      ownerUserId: 'owner-1',
      isRemote: false,
      missing: true,
      driveFileId: existing.candidate.driveFileId,
      filename: 'alice.pdf',
    }),
    recoverDrivePdfFn: async () => {
      throw new Error('Drive API 403 simulated');
    },
  });
  assert.deepEqual(thrown, { status: 'missing', error: 'Resume PDF file is unavailable.' });

  // 3. Drive recovery returns invalid non-PDF bytes -> rejected
  const invalidBytes = await resolveCandidatePdfResult({
    userId: 'owner-1',
    candidateId: 'cand-1',
    existing,
    canReadAll: true,
    getAuthorizedPdfFn: async () => ({
      storageRef: null,
      filePath: null,
      ownerUserId: 'owner-1',
      isRemote: false,
      missing: true,
      driveFileId: existing.candidate.driveFileId,
      filename: 'alice.pdf',
    }),
    recoverDrivePdfFn: async () => ({ buffer: Buffer.from('<html>not a pdf</html>') }),
  });
  assert.deepEqual(invalidBytes, { status: 'missing', error: 'Resume PDF file is unavailable.' });

  // 4. Remote pg:// missing + valid Drive ID -> recovers from Drive
  const okRemote = await resolveCandidatePdfResult({
    userId: 'owner-1',
    candidateId: 'cand-1',
    existing,
    canReadAll: true,
    getAuthorizedPdfFn: async () => ({
      storageRef: 'pg://resumes/owner-1/cand-1.pdf',
      filePath: null,
      ownerUserId: 'owner-1',
      isRemote: true,
      missing: false,
      driveFileId: existing.candidate.driveFileId,
      filename: 'alice.pdf',
    }),
    readResumePdfFn: async () => null,
    recoverDrivePdfFn: async () => ({ buffer: validPdf }),
  });
  assert.equal(okRemote.status, 'buffer');
  assert.deepEqual(okRemote.buffer, validPdf);

  // 5. Remote missing + NO Drive ID -> returns missing without calling recover
  let neverCalled = false;
  const noDrive = await resolveCandidatePdfResult({
    userId: 'owner-1',
    candidateId: 'cand-1',
    existing: { candidate: { id: 'cand-1', driveFileId: null } },
    canReadAll: true,
    getAuthorizedPdfFn: async () => ({
      storageRef: 'pg://resumes/owner-1/cand-1.pdf',
      filePath: null,
      ownerUserId: 'owner-1',
      isRemote: true,
      missing: false,
      driveFileId: null,
      filename: 'alice.pdf',
    }),
    readResumePdfFn: async () => null,
    recoverDrivePdfFn: async () => {
      neverCalled = true;
      return { buffer: validPdf };
    },
  });
  assert.equal(neverCalled, false);
  assert.equal(noDrive.status, 'missing');

  // 5b. Remote missing + malformed existing Drive ID (rejected by getAuthorizedCandidatePdf) -> never calls recover
  let malformedCalled = false;
  const malformedRemote = await resolveCandidatePdfResult({
    userId: 'owner-1',
    candidateId: 'cand-1',
    existing: { candidate: { id: 'cand-1', driveFileId: '../bad' } },
    canReadAll: true,
    getAuthorizedPdfFn: async () => ({
      storageRef: 'pg://resumes/owner-1/cand-1.pdf',
      filePath: null,
      ownerUserId: 'owner-1',
      isRemote: true,
      missing: false,
      driveFileId: null,
      filename: 'alice.pdf',
    }),
    readResumePdfFn: async () => null,
    recoverDrivePdfFn: async () => {
      malformedCalled = true;
      return { buffer: validPdf };
    },
  });
  assert.equal(malformedCalled, false);
  assert.deepEqual(malformedRemote, { status: 'missing', error: 'Resume PDF file is unavailable.' });

  // 6. Existing local file -> returns file path without calling recover
  const existingLocal = await resolveCandidatePdfResult({
    userId: 'owner-1',
    candidateId: 'cand-1',
    existing,
    canReadAll: true,
    getAuthorizedPdfFn: async () => ({
      storageRef: '/safe/root/owner-1/cand-1.pdf',
      filePath: '/safe/root/owner-1/cand-1.pdf',
      ownerUserId: 'owner-1',
      isRemote: false,
      missing: false,
      driveFileId: existing.candidate.driveFileId,
      filename: 'alice.pdf',
    }),
    existsSyncFn: () => true,
    recoverDrivePdfFn: async () => {
      neverCalled = true;
      return { buffer: validPdf };
    },
  });
  assert.equal(neverCalled, false);
  assert.deepEqual(existingLocal, {
    status: 'file',
    filePath: '/safe/root/owner-1/cand-1.pdf',
    filename: 'alice.pdf',
  });
});

test('retryCandidateAnalysis recovers missing Drive PDF, validates signature & size, and never sends empty text to Gemini', async () => {
  const { client, storageRoot, cleanup } = createTestShortlisterDb();
  try {
    await runMigration005ResumeShortlister(client);
    await client.execute('ALTER TABLE shortlist_candidates ADD COLUMN source TEXT');
    await client.execute('ALTER TABLE shortlist_candidates ADD COLUMN drive_file_id TEXT');
    await client.execute('ALTER TABLE shortlist_candidates ADD COLUMN applied_position TEXT');
    await client.execute('ALTER TABLE shortlist_candidates ADD COLUMN portfolio_url TEXT');
    const job = await createShortlistJob(
      'owner-1',
      {
        title: 'Technical Support',
        description: 'Support customers via cPanel and DNS troubleshooting',
        requiredSkills: ['cPanel', 'DNS'],
      },
      client
    );

    const insertCandidate = async (id, driveFileId) => {
      const now = new Date().toISOString();
      await client.execute(
        `INSERT INTO shortlist_candidates
          (id, user_id, job_id, full_name, email, status, source, drive_file_id, resume_filename, analysis_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'failed', 'google_sheets_sync', ?, 'resume.pdf', 'Drive PDF not accessible (404)', ?, ?)`,
        [id, 'owner-1', job.id, `Cand ${id}`, `${id}@example.com`, driveFileId, now, now]
      );
    };

    const validPdf = makeFakePdfBuffer('Recovered Resume');

    // 1. Valid Drive recovery -> extracts text and scores candidate
    await insertCandidate('cand-recover-ok', '1ValidDriveFileId_abc');
    let seenResumeText = '';
    const okResult = await retryCandidateAnalysis('owner-1', 'cand-recover-ok', {
      dbClient: client,
      storageRoot,
      includeAllUsers: true,
      recoverDrivePdfImpl: async ({ candidateRow }) => {
        assert.equal(candidateRow.drive_file_id, '1ValidDriveFileId_abc');
        return { buffer: validPdf };
      },
      parseDocImpl: async () => ({
        extractedText: 'Technical support engineer skilled in cPanel and DNS troubleshooting.',
        metadata: { isScannedPdf: false, pageCount: 1, charCount: 69 },
      }),
      analyzeImpl: async ({ resumeText }) => {
        seenResumeText = resumeText;
        return {
          fullName: 'Cand cand-recover-ok',
          email: 'cand-recover-ok@example.com',
          phone: null,
          experienceLabel: '2 years',
          matchScore: 91,
          scoreBreakdown: { skillMatch: 38, experience: 20, projects: 18, education: 15 },
          matchedSkills: ['cPanel', 'DNS'],
          partialSkills: [],
          missingSkills: [],
          keyStrengths: ['Strong hosting support background'],
          missingEvidence: [],
          educationSummary: 'B.Sc.',
          aiSummary: 'Excellent fit',
          analysisModel: 'gemini-2.5-flash',
          recommendedStatus: 'shortlisted',
        };
      },
    });
    assert.ok(seenResumeText.includes('cPanel'));
    assert.equal(okResult.candidate.status, 'shortlisted');
    assert.equal(okResult.candidate.matchScore, 91);

    // 2. Invalid non-PDF bytes rejected (400), Gemini never called
    await insertCandidate('cand-invalid-pdf', '1InvalidPdfDriveId_123');
    let geminiCalled = false;
    await assert.rejects(
      () =>
        retryCandidateAnalysis('owner-1', 'cand-invalid-pdf', {
          dbClient: client,
          storageRoot,
          includeAllUsers: true,
          recoverDrivePdfImpl: async () => ({ buffer: Buffer.from('<html>not a pdf</html>') }),
          parseDocImpl: async () => {
            geminiCalled = true;
            return { extractedText: 'should not run', metadata: { isScannedPdf: false } };
          },
          analyzeImpl: async () => {
            geminiCalled = true;
            throw new Error('Gemini must not be called for invalid PDF');
          },
        }),
      (err) => err?.status === 400 && /not a valid pdf/i.test(err.message)
    );
    assert.equal(geminiCalled, false);

    // 3. Oversized (> 5 MB) PDF rejected (400), Gemini never called
    await insertCandidate('cand-oversized-pdf', '1OversizedDriveId_123');
    const oversized = Buffer.concat([
      Buffer.from('%PDF-1.4\n'),
      Buffer.alloc(5 * 1024 * 1024 + 16, 0x41),
    ]);
    await assert.rejects(
      () =>
        retryCandidateAnalysis('owner-1', 'cand-oversized-pdf', {
          dbClient: client,
          storageRoot,
          includeAllUsers: true,
          recoverDrivePdfImpl: async () => ({ buffer: oversized }),
          analyzeImpl: async () => {
            geminiCalled = true;
            throw new Error('Gemini must not be called for oversized PDF');
          },
        }),
      (err) => err?.status === 400 && /5 mb/i.test(err.message)
    );
    assert.equal(geminiCalled, false);

    // 4. Drive recovery failure / unavailable -> 400 and Gemini NEVER receives empty text
    await insertCandidate('cand-recovery-fail', '1MissingDriveId_12345');
    await assert.rejects(
      () =>
        retryCandidateAnalysis('owner-1', 'cand-recovery-fail', {
          dbClient: client,
          storageRoot,
          includeAllUsers: true,
          recoverDrivePdfImpl: async () => {
            throw new Error('Drive PDF not accessible (HTTP 404). Share the Google Form upload folder.');
          },
          analyzeImpl: async () => {
            geminiCalled = true;
            throw new Error('Gemini must never receive empty resumeText');
          },
        }),
      (err) => err?.status === 400 && /404/i.test(err.message)
    );
    assert.equal(geminiCalled, false);
    const failedDetail = await getShortlistCandidateDetail('owner-1', 'cand-recovery-fail', client, {
      includeAllUsers: true,
    });
    assert.equal(failedDetail.candidate.status, 'failed');
    assert.match(failedDetail.candidate.analysisError, /404/i);
  } finally {
    cleanup();
  }
});

test('parseAnalysisJson and validateAnalysisPayload handle fences, surrounding text, truncation, safety blocks, empty output, and schema errors', () => {
  const validObj = {
    fullName: 'R. Kumar',
    email: 'r.kumar@example.com',
    phone: '9876543210',
    experienceLabel: '4 years',
    educationSummary: 'B.E. CS',
    aiSummary: 'Strong match with Node.js and PostgreSQL {production}.',
    scoreBreakdown: {
      skillsScore: 34,
      experienceScore: 20,
      depthScore: 16,
      transferableScore: 8,
      educationScore: 4,
    },
    matchedSkills: ['Node.js', 'PostgreSQL'],
    partialSkills: [],
    missingSkills: ['Kubernetes'],
    keyStrengths: ['APIs'],
    missingEvidence: ['No K8s'],
  };

  // 1. Valid raw JSON
  assert.deepEqual(parseAnalysisJson(JSON.stringify(validObj)), validObj);

  // 2. Markdown code fences
  assert.deepEqual(parseAnalysisJson(`\`\`\`json\n${JSON.stringify(validObj)}\n\`\`\``), validObj);

  // 3. Harmless surrounding text with extra braces outside and inside JSON strings
  assert.deepEqual(
    parseAnalysisJson(`Here is the analysis {summary follows}:\n${JSON.stringify(validObj)}\nHope this helps!`),
    validObj
  );

  // 4. Schema validation passes valid payload & rejects missing required fields / wrong types
  assert.equal(validateAnalysisPayload(validObj).fullName, 'R. Kumar');
  assert.throws(
    () => validateAnalysisPayload({ fullName: 'Only Name' }),
    (err) => err.code === AI_ERROR_CODES.SCHEMA_VALIDATION_FAILED && /scoreBreakdown/.test(err.message)
  );
  assert.throws(
    () =>
      validateAnalysisPayload({
        fullName: 'Bad Types',
        scoreBreakdown: {
          skillsScore: '30',
          experienceScore: 10,
          depthScore: 10,
          transferableScore: 5,
          educationScore: 2,
        },
        matchedSkills: [123],
      }),
    (err) =>
      err.code === AI_ERROR_CODES.SCHEMA_VALIDATION_FAILED &&
      /scoreBreakdown\.skillsScore/.test(err.message) &&
      /matchedSkills/.test(err.message)
  );

  // 5. Invalid JSON (non-object array & malformed syntax)
  assert.throws(
    () => parseAnalysisJson('[1, 2, 3]'),
    (err) => err.code === AI_ERROR_CODES.INVALID_JSON
  );
  assert.throws(
    () => parseAnalysisJson('{invalid: json}'),
    (err) => err.code === AI_ERROR_CODES.INVALID_JSON && /did not contain valid JSON/i.test(err.message)
  );

  // 6. Truncated JSON
  assert.throws(
    () => parseAnalysisJson('{"fullName":"Truncated","scoreBreakdown":{"skillsScore":30'),
    (err) => err.code === AI_ERROR_CODES.RESPONSE_TRUNCATED
  );

  // 7. Empty response vs MAX_TOKENS empty response
  assert.throws(
    () => parseAnalysisJson('   '),
    (err) => err.code === AI_ERROR_CODES.EMPTY_RESPONSE
  );
  assert.throws(
    () => parseAnalysisJson('', { finishReason: 'MAX_TOKENS' }),
    (err) => err.code === AI_ERROR_CODES.RESPONSE_TRUNCATED
  );

  // 8. Safety-blocked responses (blockReason & finishReason)
  assert.throws(
    () => parseAnalysisJson('', { blockReason: 'SAFETY' }),
    (err) => err.code === AI_ERROR_CODES.SAFETY_BLOCKED
  );
  assert.throws(
    () => parseAnalysisJson('partial', { finishReason: 'RECITATION' }),
    (err) => err.code === AI_ERROR_CODES.SAFETY_BLOCKED
  );
});

test('analyzeResumeAgainstJob uses jsonMode + responseSchema, retries once on truncation/invalid JSON, and does not retry safety blocks or timeouts', async () => {
  const validPayload = JSON.stringify({
    fullName: 'S. Iyer',
    scoreBreakdown: {
      skillsScore: 32,
      experienceScore: 20,
      depthScore: 15,
      transferableScore: 7,
      educationScore: 4,
    },
    matchedSkills: ['Python', 'SQL'],
  });

  // Recovers on attempt 2 after MAX_TOKENS truncation
  const calls = [];
  const recovered = await analyzeResumeAgainstJob({
    resumeText: 'S. Iyer — 4 years Python and SQL backend engineering.',
    job: { title: 'Backend Engineer', description: 'Python and SQL services.' },
    completeChatImpl: async (args) => {
      calls.push(args);
      if (calls.length === 1) {
        args.onMeta?.({ finishReason: 'MAX_TOKENS' });
        return '{"fullName":"S. Iyer","scoreBreakdown":{"skillsSc';
      }
      args.onMeta?.({ finishReason: 'STOP' });
      return validPayload;
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].jsonMode, true);
  assert.deepEqual(calls[0].responseSchema, RESUME_ANALYSIS_RESPONSE_SCHEMA);
  assert.ok(calls[0].maxTokens >= 4096);
  assert.ok(calls[1].maxTokens > calls[0].maxTokens);
  assert.equal(recovered.matchScore, 78);

  // Does NOT retry safety blocks
  let safetyCalls = 0;
  await assert.rejects(
    () =>
      analyzeResumeAgainstJob({
        resumeText: 'S. Iyer — 4 years Python and SQL backend engineering.',
        job: { title: 'Backend Engineer', description: 'Python and SQL services.' },
        completeChatImpl: async ({ onMeta }) => {
          safetyCalls += 1;
          onMeta?.({ finishReason: 'SAFETY' });
          return '';
        },
      }),
    (err) => err.code === AI_ERROR_CODES.SAFETY_BLOCKED
  );
  assert.equal(safetyCalls, 1);

  // Does NOT retry timeouts
  let timeoutCalls = 0;
  await assert.rejects(
    () =>
      analyzeResumeAgainstJob({
        resumeText: 'S. Iyer — 4 years Python and SQL backend engineering.',
        job: { title: 'Backend Engineer', description: 'Python and SQL services.' },
        completeChatImpl: async () => {
          timeoutCalls += 1;
          const tErr = new Error('timed out');
          tErr.name = 'TimeoutError';
          throw tErr;
        },
      }),
    (err) => err.code === AI_ERROR_CODES.TIMEOUT && err.status === 504
  );
  assert.equal(timeoutCalls, 1);

  // Manual upload stores coded error message when AI analysis fails
  const { client, storageRoot, cleanup } = createTestShortlisterDb();
  try {
    await runMigration005ResumeShortlister(client);
    const job = await createShortlistJob('u-code', { title: 'Role', description: 'Desc' }, client);
    const buf = makeFakePdfBuffer('coded-err');
    const uploadRes = await processSingleResumeUpload({
      userId: 'u-code',
      job,
      file: { originalname: 'cand.pdf', size: buf.length, buffer: buf },
      dbClient: client,
      storageRoot,
      parseDocImpl: async () => ({ extractedText: 'Enough valid extracted resume text for analysis.' }),
      analyzeImpl: async () => {
        const e = new Error('AI response was truncated before completing valid JSON.');
        e.code = AI_ERROR_CODES.RESPONSE_TRUNCATED;
        throw e;
      },
    });
    assert.equal(uploadRes.status, 'failed');
    assert.match(uploadRes.error, /^\[AI_RESPONSE_TRUNCATED\]/);
  } finally {
    cleanup();
  }
});

test('completeGeminiChat excludes thought parts and forwards promptFeedback.blockReason in onMeta', async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-dummy-key-not-real';
  let capturedBody = null;
  let capturedMeta = null;
  try {
    globalThis.fetch = async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            promptFeedback: { blockReason: null },
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [
                    { text: 'internal reasoning with {fake json}', thought: true },
                    { text: '{"ok":true}' },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 42, totalTokenCount: 57 },
          };
        },
      };
    };

    const text = await completeGeminiChat({
      model: 'gemini-3-flash-preview',
      messages: [{ role: 'user', content: 'Return json' }],
      jsonMode: true,
      responseSchema: { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } } },
      onMeta: (m) => {
        capturedMeta = m;
      },
    });

    assert.equal(text, '{"ok":true}');
    assert.equal(capturedBody.generationConfig.responseMimeType, 'application/json');
    assert.deepEqual(capturedBody.generationConfig.responseSchema, {
      type: 'OBJECT',
      properties: { ok: { type: 'BOOLEAN' } },
    });
    assert.equal(capturedMeta.finishReason, 'STOP');
    assert.equal(capturedMeta.blockReason, null);
    assert.equal(capturedMeta.usageMetadata.thoughtsTokenCount, 42);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
  }
});
