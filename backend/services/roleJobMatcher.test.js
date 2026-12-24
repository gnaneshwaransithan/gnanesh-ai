import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import ExcelJS from 'exceljs';
import {
  analyzeResumeAgainstJob,
  normalizeSubmittedPortfolioUrl,
} from './resumeAnalysisService.js';
import {
  UNCONFIGURED_JOB_ID,
  areRolesRelated,
  formatJobNotConfiguredMessage,
  isJobNotConfiguredError,
  matchJobForAppliedRole,
} from './roleJobMatcher.js';
import {
  ROLE_PROFILE_ID_PREFIX,
  SYSTEM_ROLE_PROFILES,
  getRoleRequirementById,
  matchSystemRoleProfile,
  resolveRoleRequirements,
} from './roleRequirementLibrary.js';
import {
  SCANNED_PDF_ERROR_MESSAGE,
  createShortlistJob,
  exportCandidatesExcelBuffer,
  getShortlistCandidateDetail,
  listShortlistCandidates,
  retryCandidateAnalysis,
} from './resumeShortlisterService.js';
import {
  clearServiceAccountTokenCache,
  syncConnectionRows,
  verifyAndConnectSheet,
} from './googleSheetSyncService.js';

const { privateKey: TEST_PRIVATE_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const TEST_ENV = {
  GOOGLE_SERVICE_ACCOUNT_EMAIL: 'shortlister-bot@example.iam.gserviceaccount.com',
  GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: TEST_PRIVATE_KEY.replace(/\n/g, '\\n'),
};

function createTestDb() {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE shortlist_jobs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      required_skills_json TEXT DEFAULT '[]',
      experience_requirement TEXT DEFAULT '',
      shortlist_threshold INTEGER NOT NULL DEFAULT 75,
      sheet_webhook_url TEXT DEFAULT '',
      public_apply_slug TEXT,
      public_apply_enabled INTEGER NOT NULL DEFAULT 0,
      public_apply_updated_at TEXT,
      public_position_options_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE shortlist_candidates (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      full_name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      experience_label TEXT,
      applied_position TEXT,
      submitted_skills_json TEXT,
      portfolio_url TEXT,
      resume_filename TEXT,
      resume_storage_path TEXT,
      resume_sha256 TEXT,
      resume_size_bytes INTEGER DEFAULT 0,
      extracted_text TEXT,
      match_score REAL,
      score_breakdown_json TEXT,
      matched_skills_json TEXT,
      partial_skills_json TEXT,
      missing_skills_json TEXT,
      key_strengths_json TEXT,
      missing_evidence_json TEXT,
      education_summary TEXT,
      ai_summary TEXT,
      analysis_model TEXT,
      status TEXT NOT NULL DEFAULT 'in_review',
      analysis_error TEXT,
      recruiter_notes TEXT DEFAULT '',
      verified_outcome TEXT,
      sheet_sync_status TEXT DEFAULT 'local',
      source TEXT DEFAULT 'manual_pdf',
      source_connection_id TEXT,
      source_row_key TEXT,
      applied_at TEXT,
      drive_file_id TEXT,
      analyzed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE shortlist_google_connections (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      job_id TEXT,
      auth_mode TEXT NOT NULL DEFAULT 'oauth',
      google_email TEXT DEFAULT '',
      encrypted_refresh_token TEXT,
      spreadsheet_id TEXT,
      spreadsheet_name TEXT DEFAULT '',
      worksheet_name TEXT DEFAULT '',
      column_mapping_json TEXT DEFAULT '{}',
      webhook_secret_enc TEXT,
      webhook_secret_hash TEXT,
      auto_sync_enabled INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      last_synced_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX uq_shortlist_gconn_spreadsheet
      ON shortlist_google_connections(spreadsheet_id)
      WHERE spreadsheet_id IS NOT NULL AND spreadsheet_id != '';
    CREATE TABLE shortlist_sync_runs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      trigger_type TEXT NOT NULL,
      status TEXT NOT NULL,
      total_rows INTEGER NOT NULL DEFAULT 0,
      imported_count INTEGER NOT NULL DEFAULT 0,
      skipped_duplicate_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
  `);
  return {
    isPostgres: false,
    async query(sql, params = []) {
      return sqlite.prepare(sql).all(...params);
    },
    async queryOne(sql, params = []) {
      return sqlite.prepare(sql).get(...params) || null;
    },
    async execute(sql, params = []) {
      const info = sqlite.prepare(sql).run(...params);
      return { changes: info.changes ?? 0 };
    },
  };
}

function makePdfBuf(label) {
  return Buffer.from(`%PDF-1.7\n% ${label}\n%%EOF\n`, 'utf8');
}

function jsonResp(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
    async arrayBuffer() {
      return new ArrayBuffer(0);
    },
  };
}

test('matchJobForAppliedRole handles typos accurately and NEVER falls back to WordPress', () => {
  const jobs = [
    { id: 'j_wp', title: 'wordpress' },
    { id: 'j_ts', title: 'technical support' },
    { id: 'j_ui', title: 'UI/UX Designer' },
  ];

  assert.equal(matchJobForAppliedRole('Wordpress developer', jobs)?.id, 'j_wp');
  assert.equal(matchJobForAppliedRole('Technical Support', jobs)?.id, 'j_ts');
  assert.equal(matchJobForAppliedRole('UI/UX Desiner', jobs)?.id, 'j_ui');

  // Unrelated role must return null (no WordPress fallback!)
  assert.equal(matchJobForAppliedRole('Data Scientist', jobs), null);
  assert.equal(matchJobForAppliedRole('UI/UX Desiner', [{ id: 'j_wp', title: 'wordpress' }]), null);

  assert.equal(areRolesRelated('UI/UX Desiner', 'UI/UX Designer'), true);
  assert.equal(areRolesRelated('UI/UX Designer', 'wordpress'), false);
  assert.equal(areRolesRelated('Technical Support', 'wordpress'), false);
});

test('listShortlistCandidates sorts strictly newest-first (created_at DESC, id DESC) and computes filtered KPI stats', async () => {
  const db = createTestDb();
  const job = await createShortlistJob('u1', { title: 'UI/UX Designer', description: 'Figma' }, db);
  await db.execute(
    `INSERT INTO shortlist_candidates (id, user_id, job_id, full_name, status, source, match_score, applied_position, created_at, updated_at)
     VALUES
       ('c1', 'u1', ?, 'Old High Score', 'shortlisted', 'manual_pdf', 95, 'UI/UX Designer', '2026-12-19T01:00:00.000Z', '2026-12-19T01:00:00.000Z'),
       ('c2', 'u1', ?, 'Middle Legacy', 'rejected', 'public_form', 40, 'Cloud Role', '2026-12-20T01:00:00.000Z', '2026-12-20T01:00:00.000Z'),
       ('c3', 'u1', ?, 'Newest Low Score', 'in_review', 'google_sheets_sync', 30, 'UI/UX Designer', '2026-12-21T01:00:00.000Z', '2026-12-21T01:00:00.000Z')`,
    [job.id, job.id, job.id]
  );

  const all = await listShortlistCandidates('u1', { includeGoogleForm: true }, db);
  assert.deepEqual(
    all.candidates.map((c) => c.id),
    ['c3', 'c2', 'c1']
  );
  assert.equal(all.stats.totalApplicants, 3);

  const gfOnly = await listShortlistCandidates('u1', { source: 'google_sheets', includeGoogleForm: true }, db);
  assert.deepEqual(
    gfOnly.candidates.map((c) => c.id),
    ['c3']
  );
  assert.equal(gfOnly.stats.totalApplicants, 1);

  const filteredByStatus = await listShortlistCandidates('u1', { status: 'shortlisted', includeGoogleForm: true }, db);
  assert.equal(filteredByStatus.stats.totalApplicants, 1);
  assert.equal(filteredByStatus.stats.shortlisted, 1);
});

test('resolveRoleRequirements resolves baseline profiles, prioritizes substantive company JDs, and rejects unsupported roles', () => {
  assert.ok(SYSTEM_ROLE_PROFILES.length >= 10);
  const placeholderJobs = [
    { id: 'j_wp_stub', title: 'wordpress', description: 'matching role domains', requiredSkills: [] },
    { id: 'j_ts_stub', title: 'technical support', description: 'matching domains', requiredSkills: [] },
  ];

  // Auto-resolve System Baseline when no substantive company JD exists
  const uiRes = resolveRoleRequirements('UI/UX Desiner', placeholderJobs);
  assert.equal(uiRes?.id, 'role_profile:ui_ux_designer');
  assert.equal(uiRes?.title, 'UI/UX Designer');
  assert.equal(uiRes?.isSystemBaseline, true);
  assert.equal(uiRes?.requirementSource, 'system_baseline');

  const wpRes = resolveRoleRequirements('Wordpress developer', placeholderJobs);
  assert.equal(wpRes?.id, 'role_profile:wordpress_developer');
  assert.equal(wpRes?.isSystemBaseline, true);

  const tsRes = resolveRoleRequirements('Technical Support', placeholderJobs);
  assert.equal(tsRes?.id, 'role_profile:technical_support');
  assert.equal(tsRes?.isSystemBaseline, true);

  // Substantive company JD wins over System Baseline
  const substantiveJobs = [
    {
      id: 'j_ui_real',
      title: 'UI/UX Designer',
      description: 'Lead end-to-end design systems, interactive prototypes, and user testing across web/mobile.',
      requiredSkills: ['Figma', 'Design Systems'],
    },
  ];
  const companyRes = resolveRoleRequirements('UI/UX Desiner', substantiveJobs);
  assert.equal(companyRes?.id, 'j_ui_real');
  assert.equal(companyRes?.isSystemBaseline, false);
  assert.equal(companyRes?.requirementSource, 'company_jd');

  // Truly unsupported role returns null (NO WordPress fallback!)
  assert.equal(resolveRoleRequirements('Quantum Physicist', placeholderJobs), null);
  assert.equal(matchSystemRoleProfile('Quantum Physicist'), null);

  // Virtual ID lookup works and non-virtual IDs return null
  assert.equal(getRoleRequirementById('role_profile:ui_ux_designer')?.title, 'UI/UX Designer');
  assert.equal(getRoleRequirementById('job_real_123'), null);
  assert.equal(isJobNotConfiguredError('Role Requirements Not Configured for "X".'), true);
  assert.equal(isJobNotConfiguredError('Job Description Not Configured for "X".'), true);
  assert.equal(isJobNotConfiguredError('Some other error'), false);
});

test('syncConnectionRows auto-evaluates baseline roles, marks unsupported roles clearly, exposes System Baseline metadata, and exports xlsx', async () => {
  clearServiceAccountTokenCache();
  const db = createTestDb();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-rolematch-test-'));
  try {
    const wpJob = await createShortlistJob(
      'admin1',
      { title: 'wordpress', description: 'matching role domains' },
      db
    );
    const sheetUrl = 'https://docs.google.com/spreadsheets/d/1RoleMatchSheet1234567890abcdef/edit';

    const mockFetch = async (url) => {
      if (url.includes('oauth2.googleapis.com/token')) {
        return jsonResp({ access_token: 'mock-role-token', expires_in: 3600 });
      }
      if (url.includes('sheets.googleapis.com/v4/spreadsheets/') && url.includes('fields=')) {
        return jsonResp({
          properties: { title: 'Role Match Test Sheet' },
          sheets: [{ properties: { title: 'Form responses 1', sheetId: 0 } }],
        });
      }
      if (url.includes('/values/')) {
        return jsonResp({
          values: [
            ['Timestamp', 'Full Name', 'Email Address', 'Which department are you applying for?', 'Upload your Resume'],
            ['2026-12-21T05:00:00Z', 'UI Applicant', 'ui@example.com', 'UI/UX Desiner', 'https://drive.google.com/open?id=1UiPdfFileId12345'],
            ['2026-12-21T05:10:00Z', 'WP Applicant', 'wp@example.com', 'Wordpress developer', 'https://drive.google.com/open?id=1WpPdfFileId12345'],
            ['2026-12-21T05:20:00Z', 'Quantum Applicant', 'q@example.com', 'Quantum Physicist', 'https://drive.google.com/open?id=1QpPdfFileId12345'],
          ],
        });
      }
      if (
        url.includes('1UiPdfFileId12345?fields=') ||
        url.includes('1WpPdfFileId12345?fields=') ||
        url.includes('1QpPdfFileId12345?fields=')
      ) {
        return jsonResp({ name: 'resume.pdf', mimeType: 'application/pdf', size: '256' });
      }
      if (url.includes('?alt=media')) {
        const label = url.includes('Ui')
          ? 'UI/UX Figma'
          : url.includes('Qp')
            ? 'Quantum Physics'
            : 'WordPress PHP';
        const buf = makePdfBuf(label);
        return {
          ok: true,
          status: 200,
          async arrayBuffer() {
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
          },
        };
      }
      return jsonResp({ error: { message: 'Unexpected' } }, 404);
    };

    const conn = await verifyAndConnectSheet(
      'admin1',
      { jobId: wpJob.id, spreadsheetUrl: sheetUrl },
      { dbClient: db, env: TEST_ENV, fetchImpl: mockFetch }
    );

    const analyzedCalls = [];
    const mockParse = async () => ({ extractedText: 'Figma wireframing prototyping WordPress PHP' });
    const mockAnalyze = async ({ job }) => {
      analyzedCalls.push({ id: job.id, title: job.title, isSystemBaseline: Boolean(job.isSystemBaseline) });
      const breakdown = { skillsScore: 34, experienceScore: 20, depthScore: 16, transferableScore: 8, educationScore: 4 };
      return {
        fullName: 'Mock',
        email: null,
        phone: null,
        experienceLabel: '3 years',
        matchScore: 82,
        scoreBreakdown: breakdown,
        matchedSkills: job.title === 'UI/UX Designer' ? ['Figma'] : ['WordPress'],
        partialSkills: [],
        missingSkills: [],
        keyStrengths: ['Relevant experience'],
        missingEvidence: [],
        educationSummary: 'B.Des',
        aiSummary: `Evaluated for ${job.title}`,
        analysisModel: 'gemini-3-flash-preview',
        recommendedStatus: 'shortlisted',
      };
    };

    // Initial sync:
    // - UI/UX Desiner auto-matches role_profile:ui_ux_designer (NO manual job!)
    // - Wordpress developer auto-matches role_profile:wordpress_developer (stub DB job skipped!)
    // - Quantum Physicist has no baseline or DB job -> Role Requirements Not Configured
    const syncRes = await syncConnectionRows('admin1', conn.connection.id, {
      triggerType: 'manual',
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
      parseDocImpl: mockParse,
      analyzeImpl: mockAnalyze,
    });
    assert.equal(syncRes.importedCount, 2);
    assert.equal(syncRes.failedCount, 1);
    assert.deepEqual(analyzedCalls, [
      { id: `${ROLE_PROFILE_ID_PREFIX}ui_ux_designer`, title: 'UI/UX Designer', isSystemBaseline: true },
      { id: `${ROLE_PROFILE_ID_PREFIX}wordpress_developer`, title: 'WordPress Developer', isSystemBaseline: true },
    ]);

    const afterFirst = await listShortlistCandidates('admin1', { includeGoogleForm: true }, db);
    const uiCand = afterFirst.candidates.find((c) => c.fullName === 'UI Applicant');
    const wpCand = afterFirst.candidates.find((c) => c.fullName === 'WP Applicant');
    const qpCand = afterFirst.candidates.find((c) => c.fullName === 'Quantum Applicant');

    assert.equal(uiCand.jobId, 'role_profile:ui_ux_designer');
    assert.equal(uiCand.jobTitle, 'UI/UX Designer');
    assert.equal(uiCand.isSystemBaseline, true);
    assert.equal(uiCand.requirementSource, 'system_baseline');
    assert.equal(uiCand.matchScore, 82);

    assert.equal(wpCand.jobId, 'role_profile:wordpress_developer');
    assert.equal(wpCand.jobTitle, 'WordPress Developer');
    assert.equal(wpCand.isSystemBaseline, true);
    assert.equal(wpCand.matchScore, 82);

    assert.equal(qpCand.jobId, UNCONFIGURED_JOB_ID);
    assert.equal(qpCand.jobNotConfigured, true);
    assert.equal(qpCand.matchScore, null);
    assert.equal(qpCand.analysisError, formatJobNotConfiguredMessage('Quantum Physicist'));

    // Detail resolves virtual role_profile:* and excludes unrelated roles from Similar Candidates
    const uiDetail = await getShortlistCandidateDetail('admin1', uiCand.id, db);
    assert.equal(uiDetail.candidate.job?.id, 'role_profile:ui_ux_designer');
    assert.equal(uiDetail.candidate.job?.isSystemBaseline, true);
    assert.equal(uiDetail.similarCandidates.length, 0);

  // Multi-sheet Excel export preserves clean role titles, Portfolio / LinkedIn URL, and status sheets (no Requirement Source column)
    const xlsxBuf = await exportCandidatesExcelBuffer(
      'admin1',
      { source: 'google_sheets', scope: 'all', includeGoogleForm: true },
      db
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf);
    assert.deepEqual(
      wb.worksheets.map((w) => w.name),
      ['All Resumes', 'Shortlisted', 'Rejected', 'Failed - Errors', 'Pending - Processing']
    );
    const ws = wb.getWorksheet('All Resumes');
    const headers = [];
    ws.getRow(6).eachCell((cell) => headers.push(cell.value));
    assert.equal(headers.includes('Requirement Source'), false);
    assert.equal(ws.getRow(6).getCell(11).value, 'Portfolio / LinkedIn URL');
    const rows = [];
    ws.eachRow((row, rowNumber) => {
      if (rowNumber <= 6) return;
      rows.push({
        name: row.getCell(1).value,
        role: row.getCell(4).value,
      });
    });
    const uiRow = rows.find((r) => r.name === 'UI Applicant');
    assert.equal(uiRow.role, 'UI/UX Desiner');
    const qpRow = rows.find((r) => r.name === 'Quantum Applicant');
    assert.equal(qpRow.role, 'Quantum Physicist');

    // Add substantive company job for Quantum Physicist and retry -> Gemini receives company JD!
    const qpJob = await createShortlistJob(
      'admin1',
      {
        title: 'Quantum Physicist',
        description: 'Conduct quantum circuit design, error mitigation, and simulation research.',
        requiredSkills: ['Qiskit', 'Quantum Computing'],
      },
      db
    );
    const retried = await retryCandidateAnalysis('admin1', qpCand.id, {
      dbClient: db,
      storageRoot: tmpDir,
      parseDocImpl: mockParse,
      analyzeImpl: mockAnalyze,
    });
    assert.equal(retried.candidate.jobId, qpJob.id);
    assert.equal(retried.candidate.jobTitle, 'Quantum Physicist');
    assert.equal(retried.candidate.isSystemBaseline, false);
    assert.equal(retried.candidate.requirementSource, 'company_jd');
    assert.equal(retried.candidate.matchScore, 82);
    const sb = retried.candidate.scoreBreakdown;
    assert.equal(
      sb.skillsScore + sb.experienceScore + sb.depthScore + sb.transferableScore + sb.educationScore,
      retried.candidate.matchScore
    );
    assert.equal(analyzedCalls[2].id, qpJob.id);
    assert.equal(analyzedCalls[2].isSystemBaseline, false);

    // Scanned PDF retry guard runs before calling Gemini or overwriting job_id
    await db.execute(
      `INSERT INTO shortlist_candidates (id, user_id, job_id, full_name, status, source, applied_position, extracted_text, analysis_error, created_at, updated_at)
       VALUES ('c_scan', 'admin1', ?, 'Scan Candidate', 'failed', 'google_sheets_sync', 'Wordpress developer', '', ?, '2026-12-21T06:00:00.000Z', '2026-12-21T06:00:00.000Z')`,
      [wpJob.id, SCANNED_PDF_ERROR_MESSAGE]
    );
    await assert.rejects(
      () =>
        retryCandidateAnalysis('admin1', 'c_scan', {
          dbClient: db,
          parseDocImpl: mockParse,
          analyzeImpl: mockAnalyze,
        }),
      /Scanned or image-only PDF/i
    );
    assert.equal(analyzedCalls.length, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    clearServiceAccountTokenCache();
  }
});

test('normalizeSubmittedPortfolioUrl validates links and distinguishes LinkedIn from portfolio URLs', () => {
  assert.deepEqual(normalizeSubmittedPortfolioUrl('https://www.linkedin.com/in/example'), {
    url: 'https://www.linkedin.com/in/example',
    kind: 'linkedin',
  });
  assert.deepEqual(normalizeSubmittedPortfolioUrl('https://behance.net/designer-portfolio'), {
    url: 'https://behance.net/designer-portfolio',
    kind: 'external_link',
  });
  assert.deepEqual(normalizeSubmittedPortfolioUrl('dribbble.com/alice'), {
    url: 'https://dribbble.com/alice',
    kind: 'external_link',
  });
  assert.equal(normalizeSubmittedPortfolioUrl('javascript:alert(1)'), null);
  assert.equal(normalizeSubmittedPortfolioUrl('data:text/html,hi'), null);
  assert.equal(normalizeSubmittedPortfolioUrl('not a url'), null);
  assert.equal(normalizeSubmittedPortfolioUrl(''), null);
  assert.equal(normalizeSubmittedPortfolioUrl(null), null);
});

test('analyzeResumeAgainstJob includes current YYYY-MM-DD date, date rules, and non-fabricated portfolio context', async () => {
  const captured = [];
  const mockChat = async (payload) => {
    captured.push(payload);
    return JSON.stringify({
      fullName: 'Test Designer',
      email: null,
      phone: null,
      experienceLabel: '2025-2026',
      educationSummary: 'B.Des',
      aiSummary: 'Evaluated relative to provided date.',
      scoreBreakdown: {
        skillsScore: 20,
        experienceScore: 10,
        depthScore: 8,
        transferableScore: 6,
        educationScore: 4,
      },
      matchedSkills: ['Figma'],
      partialSkills: [],
      missingSkills: [],
      keyStrengths: ['Figma project'],
      missingEvidence: ['LinkedIn URL provided; content not viewable.'],
    });
  };

  await analyzeResumeAgainstJob({
    resumeText: 'Experienced UI designer working with Figma and responsive layouts from 2025 to 2026.',
    job: {
      title: 'UI/UX Designer',
      description: 'Design web and mobile interfaces.',
      requiredSkills: ['Figma', 'Wireframing'],
      experienceRequirement: '1+ years or strong portfolio',
      shortlistThreshold: 75,
    },
    portfolioUrl: 'https://www.linkedin.com/in/test-designer',
    currentDate: '2026-12-21',
    completeChatImpl: mockChat,
  });

  assert.equal(captured.length, 1);
  const sys = captured[0].messages[0].content;
  const usr = captured[0].messages[1].content;
  assert.match(usr, /Evaluation Date \(YYYY-MM-DD\): 2026-12-21/);
  assert.match(usr, /LinkedIn profile URL \(NOT a portfolio by itself\)/);
  assert.match(usr, /https:\/\/www\.linkedin\.com\/in\/test-designer/);
  assert.match(sys, /Do NOT describe dates in or before the Evaluation Date as future-dated/);
  assert.match(sys, /Distinguish completed roles/);
  assert.match(sys, /External URLs cannot be fetched by you/);
  assert.match(sys, /NEVER assume a LinkedIn URL is a portfolio/);
});

test('Google Form vs Legacy Form exports stay strictly separated and placeholder JDs are labeled Brief Job Stub', async () => {
  const db = createTestDb();
  const stubJob = await createShortlistJob(
    'admin1',
    { title: 'wordpress', description: 'matching role domains', requiredSkills: [] },
    db
  );
  const realJob = await createShortlistJob(
    'admin1',
    {
      title: 'Senior Fullstack Engineer',
      description: 'Build reliable web applications with React, Node.js, and PostgreSQL across production services.',
      requiredSkills: ['React', 'Node.js', 'PostgreSQL'],
    },
    db
  );
  await db.execute(
    `INSERT INTO shortlist_candidates (id, user_id, job_id, full_name, status, source, match_score, applied_position, portfolio_url, created_at, updated_at)
     VALUES
       ('gf1', 'admin1', 'role_profile:ui_ux_designer', 'GF Baseline', 'rejected', 'google_sheets_sync', 38, 'UI/UX Desiner', 'https://www.linkedin.com/in/gf1', '2026-12-21T05:00:00Z', '2026-12-21T05:00:00Z'),
       ('gf2', 'admin1', ?, 'GF Stub', 'shortlisted', 'google_sheets_sync', 90, 'wordpress', NULL, '2026-12-20T05:00:00Z', '2026-12-20T05:00:00Z'),
       ('leg1', 'admin1', ?, 'Legacy Applicant', 'rejected', 'public_form', 40, 'Cloud Role', NULL, '2026-12-19T05:00:00Z', '2026-12-19T05:00:00Z'),
       ('man1', 'admin1', ?, 'Manual Applicant', 'shortlisted', 'manual_pdf', 88, NULL, NULL, '2026-12-18T05:00:00Z', '2026-12-18T05:00:00Z')`,
    [stubJob.id, realJob.id, realJob.id]
  );

  const gf = await listShortlistCandidates('admin1', { source: 'google_sheets', includeGoogleForm: true }, db);
  assert.equal(gf.candidates.length, 2);
  assert.equal(gf.candidates[0].requirementSource, 'system_baseline');
  assert.equal(gf.candidates[0].portfolioUrl, 'https://www.linkedin.com/in/gf1');
  assert.equal(gf.candidates[0].portfolioUrlKind, 'linkedin');
  assert.equal(gf.candidates[1].requirementSource, 'placeholder_jd');

  const leg = await listShortlistCandidates('admin1', { source: 'public_form', includeGoogleForm: true }, db);
  assert.equal(leg.candidates.length, 1);
  assert.equal(leg.candidates[0].fullName, 'Legacy Applicant');
  assert.equal(leg.candidates[0].requirementSource, 'company_jd');

  const gfXlsx = await exportCandidatesExcelBuffer('admin1', { source: 'google_sheets', scope: 'all', includeGoogleForm: true }, db);
  const gfWb = new ExcelJS.Workbook();
  await gfWb.xlsx.load(gfXlsx);
  assert.equal(gfWb.getWorksheet('All Resumes').getCell(4, 1).value, 2); // 2 google_sheets rows (NO legacy!)
  assert.equal(gfWb.getWorksheet('All Resumes').rowCount, 8);

  const legXlsx = await exportCandidatesExcelBuffer('admin1', { source: 'public_form', scope: 'all', includeGoogleForm: true }, db);
  const legWb = new ExcelJS.Workbook();
  await legWb.xlsx.load(legXlsx);
  assert.equal(legWb.getWorksheet('All Resumes').getCell(2, 4).value, 'Scope: Legacy Form Submissions');
  assert.equal(legWb.getWorksheet('All Resumes').getCell(4, 1).value, 1); // 1 legacy row
  assert.equal(legWb.getWorksheet('Rejected').getCell(1, 1).value, 'REJECTED CANDIDATES');
  assert.equal(legWb.getWorksheet('Rejected').getCell(3, 1).value, 'CLOUD ROLE — 1 CANDIDATE');
  assert.equal(legWb.getWorksheet('Rejected').getCell(5, 1).value, 'Legacy Applicant');

  const allXlsx = await exportCandidatesExcelBuffer('admin1', { source: 'all', scope: 'all', includeGoogleForm: true }, db);
  const allWb = new ExcelJS.Workbook();
  await allWb.xlsx.load(allXlsx);
  assert.equal(allWb.getWorksheet('All Resumes').getCell(4, 1).value, 4); // all 4 rows
  assert.equal(allWb.getWorksheet('Shortlisted').getCell(3, 1).value, 'SENIOR FULLSTACK ENGINEER — 1 CANDIDATE');
  assert.equal(allWb.getWorksheet('Shortlisted').getCell(7, 1).value, 'WORDPRESS — 1 CANDIDATE');
  assert.equal(allWb.getWorksheet('Rejected').getCell(3, 1).value, 'CLOUD ROLE — 1 CANDIDATE');
  assert.equal(allWb.getWorksheet('Rejected').getCell(7, 1).value, 'UI/UX DESINER — 1 CANDIDATE');
  assert.equal(allWb.getWorksheet('Failed - Errors').getCell(3, 1).value, 'No candidates in this status category.');
  assert.equal(allWb.getWorksheet('Pending - Processing').getCell(3, 1).value, 'No candidates in this status category.');
});

test('multi-sheet Excel export partitions all statuses cleanly, uses N/A for missing fields, handles scanned PDFs, and builds safe links', async () => {
  const db = createTestDb();
  const realJob = await createShortlistJob(
    'admin1',
    {
      title: 'Senior React Developer',
      description: 'Build reliable, accessible React interfaces with TypeScript and automated tests across production apps.',
      requiredSkills: ['React', 'TypeScript'],
    },
    db
  );
  await db.execute(
    `INSERT INTO shortlist_candidates
      (id, user_id, job_id, full_name, email, phone, experience_label, education_summary, resume_filename, resume_storage_path,
       status, source, match_score, applied_position, portfolio_url, analysis_error, created_at, updated_at)
     VALUES
       ('ms1', 'admin1', ?, 'Short Alice', 'alice@example.com', '+91 90000 00001', '4 yrs', 'B.Tech CS', 'alice.pdf', '/tmp/a.pdf',
        'shortlisted', 'manual_pdf', 88, 'Senior React Developer', NULL, NULL, '2026-12-21T05:00:00Z', '2026-12-21T05:00:00Z'),
       ('ms2', 'admin1', 'role_profile:ui_ux_designer', 'Rej Bob', NULL, NULL, 'Not specified', 'Not specified in resume', 'bob.pdf', '/tmp/b.pdf',
        'rejected', 'google_sheets_sync', 38, 'UI/UX Desiner', 'https://www.linkedin.com/in/bob', NULL, '2026-12-20T05:00:00Z', '2026-12-20T05:00:00Z'),
       ('ms3', 'admin1', ?, 'Scan Carol', 'carol@example.com', NULL, NULL, NULL, 'carol.pdf', '/tmp/c.pdf',
        'failed', 'google_sheets_sync', NULL, 'Wordpress developer', NULL, ?, '2026-12-19T05:00:00Z', '2026-12-19T05:00:00Z'),
       ('ms4', 'admin1', ?, 'Pend Dave', 'dave@example.com', NULL, NULL, NULL, NULL, NULL,
        'processing', 'google_sheets_sync', NULL, 'Frontend Developer', NULL, NULL, '2026-12-18T05:00:00Z', '2026-12-18T05:00:00Z')`,
    [realJob.id, realJob.id, SCANNED_PDF_ERROR_MESSAGE, realJob.id]
  );

  const buf = await exportCandidatesExcelBuffer(
    'admin1',
    { source: 'all', scope: 'all', baseUrl: 'http://localhost:3001', includeGoogleForm: true },
    db
  );
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);

  const allSheet = wb.getWorksheet('All Resumes');
  assert.equal(allSheet.getCell(4, 1).value, 4); // Total
  assert.equal(allSheet.getCell(4, 2).value, 1); // Shortlisted
  assert.equal(allSheet.getCell(4, 3).value, 1); // Rejected
  assert.equal(allSheet.getCell(4, 4).value, 1); // Failed
  assert.equal(allSheet.getCell(4, 5).value, 1); // Pending
  assert.equal(allSheet.views[0].state, 'frozen');
  assert.equal(allSheet.views[0].ySplit, 6);
  assert.ok(allSheet.autoFilter);

  const failedSheet = wb.getWorksheet('Failed - Errors');
  // Banner (1), spacer (2), role heading (3), repeated header (4), data row (5)
  assert.equal(failedSheet.getCell(1, 1).value, 'FAILED / ERROR CANDIDATES');
  assert.equal(failedSheet.getCell(3, 1).value, 'WORDPRESS DEVELOPER — 1 CANDIDATE');
  assert.equal(failedSheet.getCell(4, 1).value, 'Candidate Name');
  assert.equal(failedSheet.getRow(5).getCell(1).value, 'Scan Carol');
  assert.equal(failedSheet.getRow(5).getCell(5).value, 'N/A'); // NEVER 0%
  assert.equal(failedSheet.getRow(5).getCell(6).value, 'Scanned PDF');
  assert.equal(failedSheet.getRow(5).getCell(14).value, SCANNED_PDF_ERROR_MESSAGE);

  const rejSheet = wb.getWorksheet('Rejected');
  assert.equal(rejSheet.getCell(1, 1).value, 'REJECTED CANDIDATES');
  assert.equal(rejSheet.getCell(3, 1).value, 'UI/UX DESINER — 1 CANDIDATE');
  assert.equal(rejSheet.getRow(5).getCell(2).value, 'N/A'); // missing email -> N/A
  assert.equal(rejSheet.getRow(5).getCell(9).value, 'N/A'); // 'Not specified' -> N/A
  assert.equal(rejSheet.getRow(5).getCell(10).value, 'N/A'); // 'Not specified in resume' -> N/A
  assert.equal(rejSheet.getRow(5).getCell(11).value.hyperlink, 'https://www.linkedin.com/in/bob');
  assert.equal(rejSheet.getRow(5).getCell(13).value.hyperlink, 'http://localhost:3001/api/shortlister/candidates/ms2/pdf');

  const pendSheet = wb.getWorksheet('Pending - Processing');
  assert.equal(pendSheet.getCell(1, 1).value, 'PENDING / PROCESSING CANDIDATES');
  assert.equal(pendSheet.getCell(3, 1).value, 'FRONTEND DEVELOPER — 1 CANDIDATE');
  assert.equal(pendSheet.getRow(5).getCell(1).value, 'Pend Dave');
  assert.equal(pendSheet.getRow(5).getCell(6).value, 'Processing');
  assert.equal(pendSheet.getRow(5).getCell(13).value, 'N/A'); // no PDF -> N/A
});
