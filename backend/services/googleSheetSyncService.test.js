import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  DEFAULT_CENTRALIZED_GOOGLE_FORM,
  MAX_SYNC_PDF_BYTES,
  clearServiceAccountTokenCache,
  connectGoogleForm,
  disconnectGoogleSheetConnection,
  ensureCentralizedGoogleFormConnection,
  extractDriveFileId,
  extractSpreadsheetId,
  getCentralizedGoogleFormConfig,
  getServiceAccountAccessToken,
  getServiceAccountConfig,
  listGoogleSheetConnections,
  parseGoogleFormUrl,
  syncConnectionRows,
  verifyAndConnectSheet,
} from './googleSheetSyncService.js';
import { createShortlistJob, listShortlistCandidates } from './resumeShortlisterService.js';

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
    CREATE UNIQUE INDEX uq_shortlist_cand_source_row
      ON shortlist_candidates(user_id, source_connection_id, source_row_key)
      WHERE source_connection_id IS NOT NULL AND source_row_key IS NOT NULL;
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

function makePdfBuffer(text = 'Resume') {
  return Buffer.from(`%PDF-1.4\n% ${text}\n%%EOF\n`, 'utf8');
}

function makeJsonResponse(body, status = 200) {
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

test('getServiceAccountConfig handles missing credentials gracefully and normalizes escaped newlines', async () => {
  const empty = getServiceAccountConfig({});
  assert.equal(empty.configured, false);
  assert.equal(empty.email, null);

  clearServiceAccountTokenCache();
  await assert.rejects(
    () => getServiceAccountAccessToken({ env: {} }),
    (err) => err.status === 503 && /not configured/i.test(err.message)
  );

  const ok = getServiceAccountConfig(TEST_ENV);
  assert.equal(ok.configured, true);
  assert.equal(ok.email, TEST_ENV.GOOGLE_SERVICE_ACCOUNT_EMAIL);
  assert.ok(ok.privateKey.includes('\n'));
  assert.equal(ok.diagnostic.reason, null);
  assert.deepEqual(ok.diagnostic.missingVars, []);

  // Handles wrapping quotes and CRLF / escaped newlines from hosting dashboards (e.g. Render)
  const quoted = getServiceAccountConfig({
    GOOGLE_SERVICE_ACCOUNT_EMAIL: `"${TEST_ENV.GOOGLE_SERVICE_ACCOUNT_EMAIL}"`,
    GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: `"${TEST_ENV.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY.replace(/\n/g, '\\r\\n')}"`,
  });
  assert.equal(quoted.configured, true);
  assert.equal(quoted.email, TEST_ENV.GOOGLE_SERVICE_ACCOUNT_EMAIL);
  assert.ok(quoted.privateKey.includes('-----BEGIN PRIVATE KEY-----'));
  assert.ok(!quoted.privateKey.includes('\r'));

  // Reports exact missing env var name without exposing values
  const missingKey = getServiceAccountConfig({
    GOOGLE_SERVICE_ACCOUNT_EMAIL: TEST_ENV.GOOGLE_SERVICE_ACCOUNT_EMAIL,
  });
  assert.equal(missingKey.configured, false);
  assert.equal(missingKey.diagnostic.reason, 'missing_private_key');
  assert.deepEqual(missingKey.diagnostic.missingVars, ['GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY']);
  await assert.rejects(
    () => getServiceAccountAccessToken({ env: { GOOGLE_SERVICE_ACCOUNT_EMAIL: TEST_ENV.GOOGLE_SERVICE_ACCOUNT_EMAIL } }),
    (err) => err.status === 503 && /GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY/.test(err.message)
  );

  // Rejects non-PEM private key format without exposing secret content
  const badPem = getServiceAccountConfig({
    GOOGLE_SERVICE_ACCOUNT_EMAIL: TEST_ENV.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: 'super-secret-not-a-pem-value',
  });
  assert.equal(badPem.configured, false);
  assert.equal(badPem.privateKey, null);
  assert.equal(badPem.diagnostic.reason, 'invalid_private_key_format');
  assert.ok(!JSON.stringify(badPem.diagnostic).includes('super-secret'));
});

test('extractSpreadsheetId and extractDriveFileId parse valid URLs and reject invalid inputs', () => {
  const sheetId = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
  assert.equal(
    extractSpreadsheetId(`https://docs.google.com/spreadsheets/d/${sheetId}/edit#gid=0`),
    sheetId
  );
  assert.equal(extractSpreadsheetId('https://evil.example.com/sheet'), null);

  assert.equal(
    extractDriveFileId('https://drive.google.com/open?id=1DriveFileIdExample12345'),
    '1DriveFileIdExample12345'
  );
  assert.equal(
    extractDriveFileId('https://drive.google.com/file/d/1DriveFileIdExample67890/view'),
    '1DriveFileIdExample67890'
  );
  assert.equal(extractDriveFileId('not-a-drive-url'), null);
});

test('Service Account sync imports candidates, fails closed on Drive errors, deduplicates, isolates users/jobs, and preserves records on disconnect', async () => {
  clearServiceAccountTokenCache();
  const db = createTestDb();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-gsheet-test-'));

  try {
    const jobA = await createShortlistJob(
      'user_a',
      { title: 'Backend Engineer', description: 'Node.js APIs', requiredSkills: ['Node.js'] },
      db
    );
    const jobB = await createShortlistJob(
      'user_a',
      { title: 'Frontend Engineer', description: 'React UI', requiredSkills: ['React'] },
      db
    );

    const sheetId1 = '1SheetOneExampleId1234567890abcdef';
    const sheetUrl1 = `https://docs.google.com/spreadsheets/d/${sheetId1}/edit`;
    const sheetId2 = '1SheetTwoExampleId1234567890abcdef';
    const sheetUrl2 = `https://docs.google.com/spreadsheets/d/${sheetId2}/edit`;

    let tokenFetches = 0;
    let shouldDenySheet = false;

    const mockFetch = async (url) => {
      if (url.includes('oauth2.googleapis.com/token')) {
        tokenFetches += 1;
        return makeJsonResponse({ access_token: 'mock-access-token', expires_in: 3600 });
      }
      if (url.includes('sheets.googleapis.com/v4/spreadsheets/') && url.includes('fields=')) {
        if (shouldDenySheet) {
          return makeJsonResponse({ error: { message: 'Forbidden' } }, 403);
        }
        return makeJsonResponse({
          properties: { title: 'Backend Applicants Sheet' },
          sheets: [{ properties: { title: 'Form Responses 1', sheetId: 0 } }],
        });
      }
      if (url.includes('/values/')) {
        return makeJsonResponse({
          values: [
            ['Timestamp', 'Full Name', 'Email', 'Phone', 'Position', 'Experience', 'Skills', 'Resume Upload'],
            [
              '2026-12-19T06:00:00Z',
              'Karthik S',
              'karthik@example.com',
              '9876543210',
              'Backend Engineer',
              '3 years',
              'Node.js, SQL',
              'https://drive.google.com/open?id=1GoodPdfFileId12345',
            ],
            [
              '2026-12-19T06:05:00Z',
              'Meera K',
              'meera@example.com',
              '9876543211',
              'Backend Engineer',
              '2 years',
              'Node.js',
              'https://drive.google.com/open?id=1BlockedPdfFile12345',
            ],
            [
              '2026-12-19T06:10:00Z',
              'Oversized User',
              'big@example.com',
              '9876543212',
              'Backend Engineer',
              '5 years',
              'Node.js',
              'https://drive.google.com/open?id=1OversizedFile12345',
            ],
          ],
        });
      }
      if (url.includes('drive/v3/files/1GoodPdfFileId12345?fields=')) {
        return makeJsonResponse({ name: 'karthik_cv.pdf', mimeType: 'application/pdf', size: '512' });
      }
      if (url.includes('drive/v3/files/1GoodPdfFileId12345?alt=media')) {
        const buf = makePdfBuffer('Karthik S Resume');
        return {
          ok: true,
          status: 200,
          async arrayBuffer() {
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
          },
        };
      }
      if (url.includes('drive/v3/files/1BlockedPdfFile12345')) {
        return makeJsonResponse({ error: { message: 'Forbidden' } }, 403);
      }
      if (url.includes('drive/v3/files/1OversizedFile12345?fields=')) {
        return makeJsonResponse({
          name: 'huge.pdf',
          mimeType: 'application/pdf',
          size: String(MAX_SYNC_PDF_BYTES + 1024),
        });
      }
      return makeJsonResponse({ error: { message: `Unexpected URL: ${url}` } }, 404);
    };

    // 403 permission error returns clear sharing guidance
    shouldDenySheet = true;
    await assert.rejects(
      () =>
        verifyAndConnectSheet(
          'user_a',
          { jobId: jobA.id, spreadsheetUrl: sheetUrl1 },
          { dbClient: db, env: TEST_ENV, fetchImpl: mockFetch }
        ),
      (err) => err.status === 403 && err.message.includes(TEST_ENV.GOOGLE_SERVICE_ACCOUNT_EMAIL)
    );
    shouldDenySheet = false;

    // Connect Sheet 1 to Job A
    const connA = await verifyAndConnectSheet(
      'user_a',
      { jobId: jobA.id, spreadsheetUrl: sheetUrl1 },
      { dbClient: db, env: TEST_ENV, fetchImpl: mockFetch }
    );
    assert.equal(connA.connection.spreadsheetId, sheetId1);
    assert.equal(connA.connection.worksheetName, 'Form Responses 1');

    // Another user cannot claim the same spreadsheet
    const jobOther = await createShortlistJob(
      'user_b',
      { title: 'Other Role', description: 'Other desc' },
      db
    );
    await assert.rejects(
      () =>
        verifyAndConnectSheet(
          'user_b',
          { jobId: jobOther.id, spreadsheetUrl: sheetUrl1 },
          { dbClient: db, env: TEST_ENV, fetchImpl: mockFetch }
        ),
      (err) => err.status === 403 && /another account/i.test(err.message)
    );

    // Connect Sheet 2 to Job B (multi-job support for same user)
    await verifyAndConnectSheet(
      'user_a',
      { jobId: jobB.id, spreadsheetUrl: sheetUrl2 },
      { dbClient: db, env: TEST_ENV, fetchImpl: mockFetch }
    );
    assert.equal((await listGoogleSheetConnections('user_a', {}, db)).length, 2);
    // Access token was cached and fetched only once
    assert.equal(tokenFetches, 1);

    let aiCalls = 0;
    const mockParse = async () => ({ extractedText: 'Node.js SQL backend engineer' });
    const mockAnalyze = async () => {
      aiCalls += 1;
      return {
        fullName: 'Karthik S',
        email: 'karthik@example.com',
        phone: '9876543210',
        experienceLabel: '3 years',
        matchScore: 88,
        scoreBreakdown: { skills: 36, experience: 22, projects: 17, education: 9, formatting: 4 },
        matchedSkills: ['Node.js'],
        partialSkills: [],
        missingSkills: [],
        keyStrengths: ['Strong Node.js'],
        missingEvidence: [],
        educationSummary: 'B.Tech',
        aiSummary: 'Great backend candidate.',
        analysisModel: 'gemini-3-flash-preview',
        recommendedStatus: 'shortlisted',
      };
    };

    const sync1 = await syncConnectionRows('user_a', connA.connection.id, {
      triggerType: 'manual',
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
      parseDocImpl: mockParse,
      analyzeImpl: mockAnalyze,
    });
    assert.equal(sync1.totalRows, 3);
    assert.equal(sync1.importedCount, 1);
    assert.equal(sync1.failedCount, 2);
    assert.equal(aiCalls, 1);

    // Verify failed PDF downloads are marked 'failed' with clear error (never silently succeeded)
    const jobACands = await listShortlistCandidates('user_a', { jobId: jobA.id }, db);
    assert.equal(jobACands.candidates.length, 3);
    const karthik = jobACands.candidates.find((c) => c.fullName === 'Karthik S');
    const meera = jobACands.candidates.find((c) => c.fullName === 'Meera K');
    const big = jobACands.candidates.find((c) => c.fullName === 'Oversized User');
    assert.equal(karthik.status, 'shortlisted');
    assert.equal(karthik.matchScore, 88);
    assert.equal(meera.status, 'failed');
    assert.match(meera.analysisError, /share/i);
    assert.equal(big.status, 'failed');
    assert.match(big.analysisError, /5 MB/i);

    // Job B stays completely isolated (0 candidates)
    const jobBCands = await listShortlistCandidates('user_a', { jobId: jobB.id }, db);
    assert.equal(jobBCands.candidates.length, 0);

    // Second sync skips all 3 existing rows without re-calling AI
    const sync2 = await syncConnectionRows('user_a', connA.connection.id, {
      triggerType: 'auto',
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
      parseDocImpl: mockParse,
      analyzeImpl: mockAnalyze,
    });
    assert.equal(sync2.importedCount, 0);
    assert.equal(sync2.skippedDuplicateCount, 3);
    assert.equal(aiCalls, 1);

    // Disconnect preserves candidates AND ownership lock
    await disconnectGoogleSheetConnection('user_a', connA.connection.id, db);
    const afterDisconnect = await listShortlistCandidates('user_a', { jobId: jobA.id }, db);
    assert.equal(afterDisconnect.candidates.length, 3);

    await assert.rejects(
      () =>
        verifyAndConnectSheet(
          'user_b',
          { jobId: jobOther.id, spreadsheetUrl: sheetUrl1 },
          { dbClient: db, env: TEST_ENV, fetchImpl: mockFetch }
        ),
      (err) => err.status === 403
    );

    // Sync runs recorded cleanly
    const runs = await db.query('SELECT * FROM shortlist_sync_runs WHERE connection_id = ?', [
      connA.connection.id,
    ]);
    assert.equal(runs.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    clearServiceAccountTokenCache();
  }
});

test('parseGoogleFormUrl and connectGoogleForm handle public viewform URLs and non-admin filtering', async () => {
  const pubUrl =
    'https://docs.google.com/forms/d/e/1FAIpQLSfMjpjKCmv51fo6JlOAICW_9PKv5jyLb-_m7_3VEYn_XQMEhQ/viewform?usp=dialog';
  const pubParsed = parseGoogleFormUrl(pubUrl);
  assert.equal(pubParsed.valid, true);
  assert.equal(pubParsed.isPublicViewUrl, true);
  assert.equal(pubParsed.formId, null);

  const editParsed = parseGoogleFormUrl(
    'https://docs.google.com/forms/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456/edit'
  );
  assert.equal(editParsed.valid, true);
  assert.equal(editParsed.isPublicViewUrl, false);
  assert.equal(editParsed.formId, '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456');

  assert.equal(parseGoogleFormUrl('https://example.com/form').valid, false);

  const db = createTestDb();
  const job = await createShortlistJob(
    'admin_1',
    { title: 'QA Engineer', description: 'Automation testing' },
    db
  );

  // Public viewform URL without sheet URL prompts cleanly for one-time Response Sheet URL
  const promptRes = await connectGoogleForm(
    'admin_1',
    { jobId: job.id, formUrl: pubUrl },
    { dbClient: db, env: TEST_ENV }
  );
  assert.equal(promptRes.connected, false);
  assert.equal(promptRes.needsResponseSheetUrl, true);
  assert.equal(promptRes.serviceAccountEmail, TEST_ENV.GOOGLE_SERVICE_ACCOUNT_EMAIL);

  // Verify includeGoogleForm=false hides Google Form candidates from non-admins
  const now = new Date().toISOString();
  await db.execute(
    `INSERT INTO shortlist_candidates (id, user_id, job_id, full_name, status, source, created_at, updated_at)
     VALUES ('c_gf', 'admin_1', ?, 'Google Form Cand', 'in_review', 'google_sheets_sync', ?, ?)`,
    [job.id, now, now]
  );
  await db.execute(
    `INSERT INTO shortlist_candidates (id, user_id, job_id, full_name, status, source, created_at, updated_at)
     VALUES ('c_man', 'admin_1', ?, 'Manual Cand', 'in_review', 'manual_pdf', ?, ?)`,
    [job.id, now, now]
  );

  const adminView = await listShortlistCandidates('admin_1', { includeGoogleForm: true }, db);
  assert.equal(adminView.candidates.length, 2);

  const userView = await listShortlistCandidates('admin_1', { includeGoogleForm: false }, db);
  assert.equal(userView.candidates.length, 1);
  assert.equal(userView.candidates[0].source, 'manual_pdf');
});

test('manual sync safely retries failed Drive row without duplicating and maps department', async () => {
  clearServiceAccountTokenCache();
  const db = createTestDb();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-retry-test-'));
  try {
    const job = await createShortlistJob(
      'admin_1',
      { title: 'Engineering Role', description: 'Node.js APIs' },
      db
    );
    const sheetUrl = 'https://docs.google.com/spreadsheets/d/1RetrySheetExample1234567890abcdef/edit';
    let allowDrive = false;

    const mockFetch = async (url) => {
      if (url.includes('oauth2.googleapis.com/token')) {
        return makeJsonResponse({ access_token: 'mock-retry-token', expires_in: 3600 });
      }
      if (url.includes('sheets.googleapis.com/v4/spreadsheets/') && url.includes('fields=')) {
        return makeJsonResponse({
          properties: { title: 'Retry Test Sheet' },
          sheets: [{ properties: { title: 'Form responses 1', sheetId: 0 } }],
        });
      }
      if (url.includes('/values/')) {
        return makeJsonResponse({
          values: [
            ['Timestamp', 'Full Name', 'Email Address', 'Which department are you applying for?', 'Upload your Resume'],
            ['2026-12-21T05:00:00Z', 'Retry Candidate', 'retry@example.com', 'Frontend Engineering', 'https://drive.google.com/open?id=1RetryDrivePdf12345'],
          ],
        });
      }
      if (url.includes('drive/v3/files/1RetryDrivePdf12345?fields=')) {
        return allowDrive
          ? makeJsonResponse({ name: 'retry_cv.pdf', mimeType: 'application/pdf', size: '256' })
          : makeJsonResponse({ error: { message: 'File not found' } }, 404);
      }
      if (url.includes('drive/v3/files/1RetryDrivePdf12345?alt=media')) {
        const buf = makePdfBuffer('Retry Resume');
        return {
          ok: true,
          status: 200,
          async arrayBuffer() {
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
          },
        };
      }
      return makeJsonResponse({ error: { message: 'Unexpected' } }, 404);
    };

    const conn = await verifyAndConnectSheet(
      'admin_1',
      { jobId: job.id, spreadsheetUrl: sheetUrl },
      { dbClient: db, env: TEST_ENV, fetchImpl: mockFetch }
    );

    const mockParse = async () => ({ extractedText: 'Experienced frontend engineer React TypeScript' });
    const mockAnalyze = async () => ({
      fullName: 'Retry Candidate',
      email: 'retry@example.com',
      phone: null,
      experienceLabel: '4 years',
      matchScore: 82,
      scoreBreakdown: { skillsScore: 34, experienceScore: 21, depthScore: 15, transferableScore: 8, educationScore: 4 },
      matchedSkills: ['React'],
      partialSkills: [],
      missingSkills: [],
      keyStrengths: ['Solid UI'],
      missingEvidence: [],
      educationSummary: 'B.Tech',
      aiSummary: 'Strong match.',
      analysisModel: 'gemini-3-flash-preview',
      recommendedStatus: 'shortlisted',
    });

    // 1st attempt fails on Drive 404
    const s1 = await syncConnectionRows('admin_1', conn.connection.id, {
      triggerType: 'manual',
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
      parseDocImpl: mockParse,
      analyzeImpl: mockAnalyze,
    });
    assert.equal(s1.failedCount, 1);
    assert.equal(s1.importedCount, 0);

    // 2nd manual attempt succeeds after Drive access is granted — UPDATES same row, no duplicate
    allowDrive = true;
    const s2 = await syncConnectionRows('admin_1', conn.connection.id, {
      triggerType: 'manual',
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
      parseDocImpl: mockParse,
      analyzeImpl: mockAnalyze,
    });
    assert.equal(s2.importedCount, 1);
    assert.equal(s2.failedCount, 0);

    const rows = await listShortlistCandidates('admin_1', { includeGoogleForm: true }, db);
    assert.equal(rows.candidates.length, 1);
    assert.equal(rows.candidates[0].status, 'shortlisted');
    assert.equal(rows.candidates[0].matchScore, 82);
    assert.equal(rows.candidates[0].appliedPosition, 'Frontend Engineering');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    clearServiceAccountTokenCache();
  }
});

test('syncConnectionRows records exact scanned-PDF error without calling Gemini or duplicating', async () => {
  clearServiceAccountTokenCache();
  const db = createTestDb();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-scanned-test-'));
  try {
    const job = await createShortlistJob(
      'admin_1',
      { title: 'Support Engineer', description: 'Customer troubleshooting' },
      db
    );
    const sheetUrl = 'https://docs.google.com/spreadsheets/d/1ScannedSheetExample1234567890abcd/edit';
    const mockFetch = async (url) => {
      if (url.includes('oauth2.googleapis.com/token')) {
        return makeJsonResponse({ access_token: 'mock-scan-token', expires_in: 3600 });
      }
      if (url.includes('sheets.googleapis.com/v4/spreadsheets/') && url.includes('fields=')) {
        return makeJsonResponse({
          properties: { title: 'Scanned Test Sheet' },
          sheets: [{ properties: { title: 'Form responses 1', sheetId: 0 } }],
        });
      }
      if (url.includes('/values/')) {
        return makeJsonResponse({
          values: [
            ['Timestamp', 'Full Name', 'Email Address', 'Upload your Resume'],
            ['2026-12-21T05:00:00Z', 'Scanned Candidate', 'scan@example.com', 'https://drive.google.com/open?id=1ScannedPdfFile12345'],
          ],
        });
      }
      if (url.includes('drive/v3/files/1ScannedPdfFile12345?fields=')) {
        return makeJsonResponse({ name: 'scan.pdf', mimeType: 'application/pdf', size: '1024' });
      }
      if (url.includes('drive/v3/files/1ScannedPdfFile12345?alt=media')) {
        const buf = makePdfBuffer('Image Only Scan');
        return {
          ok: true,
          status: 200,
          async arrayBuffer() {
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
          },
        };
      }
      return makeJsonResponse({ error: { message: 'Unexpected' } }, 404);
    };

    const conn = await verifyAndConnectSheet(
      'admin_1',
      { jobId: job.id, spreadsheetUrl: sheetUrl },
      { dbClient: db, env: TEST_ENV, fetchImpl: mockFetch }
    );

    let aiCalls = 0;
    const mockParseScanned = async () => ({
      extractedText: '',
      metadata: { isScannedPdf: true, pageCount: 1, charCount: 0 },
    });
    const mockAnalyze = async () => {
      aiCalls += 1;
      throw new Error('Should not be called for scanned PDF');
    };

    const res = await syncConnectionRows('admin_1', conn.connection.id, {
      triggerType: 'manual',
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
      parseDocImpl: mockParseScanned,
      analyzeImpl: mockAnalyze,
    });
    assert.equal(res.failedCount, 1);
    assert.equal(res.importedCount, 0);
    assert.equal(aiCalls, 0);

    const rows = await listShortlistCandidates('admin_1', { includeGoogleForm: true }, db);
    assert.equal(rows.candidates.length, 1);
    assert.equal(rows.candidates[0].status, 'failed');
    assert.equal(
      rows.candidates[0].analysisError,
      'Scanned or image-only PDF detected (0 selectable text). Ask the candidate to upload a text-based PDF.'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    clearServiceAccountTokenCache();
  }
});

test('syncConnectionRows retries Drive 404 on manual sync only and reuses candidate ID without duplicates', async () => {
  clearServiceAccountTokenCache();
  const db = createTestDb();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-drive404-retry-'));
  try {
    const job = await createShortlistJob(
      'admin_1',
      { title: 'Frontend Developer', description: 'React and TypeScript' },
      db
    );
    const sheetUrl = 'https://docs.google.com/spreadsheets/d/1Drive404RetrySheet1234567890abcd/edit';
    let driveAccessible = false;

    const mockFetch = async (url) => {
      if (url.includes('oauth2.googleapis.com/token')) {
        return makeJsonResponse({ access_token: 'mock-retry-token', expires_in: 3600 });
      }
      if (url.includes('sheets.googleapis.com/v4/spreadsheets/') && url.includes('fields=')) {
        return makeJsonResponse({
          properties: { title: 'Drive 404 Retry Sheet' },
          sheets: [{ properties: { title: 'Form responses 1', sheetId: 0 } }],
        });
      }
      if (url.includes('/values/')) {
        return makeJsonResponse({
          values: [
            ['Timestamp', 'Full Name', 'Email Address', 'Position Applied', 'Upload your Resume'],
            ['2026-12-21T06:00:00Z', 'Retry Candidate', 'retry@example.com', 'Frontend Developer', 'https://drive.google.com/open?id=1RetryDriveFile12345'],
          ],
        });
      }
      if (url.includes('drive/v3/files/1RetryDriveFile12345')) {
        if (!driveAccessible) {
          return makeJsonResponse({ error: { message: 'File not found' } }, 404);
        }
        if (url.includes('fields=')) {
          return makeJsonResponse({ name: 'retry.pdf', mimeType: 'application/pdf', size: '1024' });
        }
        if (url.includes('alt=media')) {
          const buf = makePdfBuffer('React TypeScript Resume');
          return {
            ok: true,
            status: 200,
            async arrayBuffer() {
              return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
            },
          };
        }
      }
      return makeJsonResponse({ error: { message: 'Unexpected' } }, 404);
    };

    const conn = await verifyAndConnectSheet(
      'admin_1',
      { jobId: job.id, spreadsheetUrl: sheetUrl },
      { dbClient: db, env: TEST_ENV, fetchImpl: mockFetch }
    );

    const mockParse = async () => ({
      extractedText: 'Experienced React and TypeScript engineer with 3 years experience.',
      metadata: { isScannedPdf: false, pageCount: 1, charCount: 64 },
    });
    const mockAnalyze = async ({ resumeText }) => {
      assert.ok(resumeText.length > 0, 'Gemini must never receive empty resumeText');
      return {
        fullName: 'Retry Candidate',
        email: 'retry@example.com',
        phone: null,
        experienceLabel: '3 years',
        matchScore: 86,
        scoreBreakdown: { skillMatch: 35, experience: 20, projects: 16, education: 15 },
        matchedSkills: ['React', 'TypeScript'],
        partialSkills: [],
        missingSkills: [],
        keyStrengths: ['Strong frontend background'],
        missingEvidence: [],
        educationSummary: 'B.Tech CS',
        aiSummary: 'Great fit',
        analysisModel: 'gemini-2.5-flash',
        recommendedStatus: 'shortlisted',
      };
    };

    // 1. Initial sync fails with Drive 404
    const s1 = await syncConnectionRows('admin_1', conn.connection.id, {
      triggerType: 'initial',
      centralized: true,
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
      parseDocImpl: mockParse,
      analyzeImpl: mockAnalyze,
    });
    assert.equal(s1.failedCount, 1);
    assert.equal(s1.importedCount, 0);

    const afterFail = await listShortlistCandidates('admin_1', { includeGoogleForm: true }, db);
    assert.equal(afterFail.candidates.length, 1);
    const originalId = afterFail.candidates[0].id;
    assert.equal(afterFail.candidates[0].status, 'failed');

    // 2. Auto sync skips the failed Drive 404 row
    driveAccessible = true;
    const sAuto = await syncConnectionRows('admin_1', conn.connection.id, {
      triggerType: 'auto',
      centralized: true,
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
      parseDocImpl: mockParse,
      analyzeImpl: mockAnalyze,
    });
    assert.equal(sAuto.skippedDuplicateCount, 1);
    assert.equal(sAuto.importedCount, 0);

    // 3. Manual sync retries the failed Drive 404 row and reuses the EXACT same candidate ID
    const sManual = await syncConnectionRows('admin_1', conn.connection.id, {
      triggerType: 'manual',
      centralized: true,
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
      parseDocImpl: mockParse,
      analyzeImpl: mockAnalyze,
    });
    assert.equal(sManual.importedCount, 1);
    assert.equal(sManual.failedCount, 0);

    const afterRetry = await listShortlistCandidates('admin_1', { includeGoogleForm: true }, db);
    assert.equal(afterRetry.candidates.length, 1);
    assert.equal(afterRetry.candidates[0].id, originalId);
    assert.equal(afterRetry.candidates[0].status, 'shortlisted');
    assert.equal(afterRetry.candidates[0].matchScore, 86);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    clearServiceAccountTokenCache();
  }
});

test('syncConnectionRows retries transient AI failures on manual sync reusing same ID, skips scanned PDFs', async () => {
  clearServiceAccountTokenCache();
  const db = createTestDb();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-ai-retry-'));
  try {
    const job = await createShortlistJob(
      'admin_1',
      { title: 'Backend Developer', description: 'Node.js and PostgreSQL' },
      db
    );
    const sheetUrl = 'https://docs.google.com/spreadsheets/d/1TransientAiRetrySheet1234567890/edit';
    const mockFetch = async (url) => {
      if (url.includes('oauth2.googleapis.com/token')) {
        return makeJsonResponse({ access_token: 'mock-ai-retry-token', expires_in: 3600 });
      }
      if (url.includes('sheets.googleapis.com/v4/spreadsheets/') && url.includes('fields=')) {
        return makeJsonResponse({
          properties: { title: 'AI Retry Sheet' },
          sheets: [{ properties: { title: 'Form responses 1', sheetId: 0 } }],
        });
      }
      if (url.includes('/values/')) {
        return makeJsonResponse({
          values: [
            ['Timestamp', 'Full Name', 'Email Address', 'Position Applied', 'Upload your Resume'],
            ['2026-12-21T07:00:00Z', 'AI Retry Candidate', 'airetry@example.com', 'Backend Developer', 'https://drive.google.com/open?id=1AiRetryDriveFile1234'],
            ['2026-12-21T07:05:00Z', 'Scanned Candidate', 'scan2@example.com', 'Backend Developer', 'https://drive.google.com/open?id=1ScannedKeepFail12345'],
          ],
        });
      }
      if (url.includes('fields=')) {
        return makeJsonResponse({ name: 'resume.pdf', mimeType: 'application/pdf', size: '1024' });
      }
      if (url.includes('alt=media')) {
        const label = url.includes('1ScannedKeepFail12345') ? 'SCANNED' : 'NODEJS_RESUME';
        const buf = makePdfBuffer(label);
        return {
          ok: true,
          status: 200,
          async arrayBuffer() {
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
          },
        };
      }
      return makeJsonResponse({ error: { message: 'Unexpected' } }, 404);
    };

    const conn = await verifyAndConnectSheet(
      'admin_1',
      { jobId: job.id, spreadsheetUrl: sheetUrl },
      { dbClient: db, env: TEST_ENV, fetchImpl: mockFetch }
    );

    let parseCallsForScanned = 0;
    const mockParse = async (file) => {
      if (file.buffer.toString('utf8').includes('SCANNED')) {
        parseCallsForScanned += 1;
        return { extractedText: '', metadata: { isScannedPdf: true, pageCount: 1, charCount: 0 } };
      }
      return {
        extractedText: 'Backend engineer with Node.js and PostgreSQL experience.',
        metadata: { isScannedPdf: false, pageCount: 1, charCount: 56 },
      };
    };

    let shouldFailAi = true;
    const mockAnalyze = async ({ resumeText }) => {
      assert.ok(resumeText.length > 0);
      if (shouldFailAi) {
        const err = new Error('Gemini 503 temporary overload');
        err.status = 503;
        throw err;
      }
      return {
        fullName: 'AI Retry Candidate',
        email: 'airetry@example.com',
        phone: null,
        experienceLabel: '2 years',
        matchScore: 81,
        scoreBreakdown: { skillMatch: 33, experience: 18, projects: 15, education: 15 },
        matchedSkills: ['Node.js', 'PostgreSQL'],
        partialSkills: [],
        missingSkills: [],
        keyStrengths: ['Solid API skills'],
        missingEvidence: [],
        educationSummary: 'B.E.',
        aiSummary: 'Good backend fit',
        analysisModel: 'gemini-2.5-flash',
        recommendedStatus: 'shortlisted',
      };
    };

    const s1 = await syncConnectionRows('admin_1', conn.connection.id, {
      triggerType: 'manual',
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
      parseDocImpl: mockParse,
      analyzeImpl: mockAnalyze,
    });
    assert.equal(s1.failedCount, 2);
    assert.equal(parseCallsForScanned, 1);

    const beforeRetry = await listShortlistCandidates('admin_1', { includeGoogleForm: true }, db);
    assert.equal(beforeRetry.candidates.length, 2);
    const aiCand = beforeRetry.candidates.find((c) => c.email === 'airetry@example.com');
    const scanCand = beforeRetry.candidates.find((c) => c.email === 'scan2@example.com');
    assert.ok(aiCand && scanCand);

    // Retry with AI recovered: AI candidate updates in-place; scanned PDF stays skipped!
    shouldFailAi = false;
    const s2 = await syncConnectionRows('admin_1', conn.connection.id, {
      triggerType: 'manual',
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
      parseDocImpl: mockParse,
      analyzeImpl: mockAnalyze,
    });
    assert.equal(s2.importedCount, 1);
    assert.equal(s2.skippedDuplicateCount, 1);
    assert.equal(s2.failedCount, 0);
    assert.equal(parseCallsForScanned, 1, 'Scanned PDF must not be retried by manual sync');

    const afterRetry = await listShortlistCandidates('admin_1', { includeGoogleForm: true }, db);
    assert.equal(afterRetry.candidates.length, 2);
    const updatedAi = afterRetry.candidates.find((c) => c.id === aiCand.id);
    const untouchedScan = afterRetry.candidates.find((c) => c.id === scanCand.id);
    assert.equal(updatedAi.status, 'shortlisted');
    assert.equal(updatedAi.matchScore, 81);
    assert.equal(untouchedScan.status, 'failed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    clearServiceAccountTokenCache();
  }
});

test('syncConnectionRows re-stores Drive PDF when existing storage path is stale/missing on manual retry', async () => {
  clearServiceAccountTokenCache();
  const db = createTestDb();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-stale-path-retry-'));
  try {
    const job = await createShortlistJob(
      'admin_1',
      { title: 'Frontend Developer', description: 'React and CSS' },
      db
    );
    const sheetUrl = 'https://docs.google.com/spreadsheets/d/1StalePathRetrySheet1234567890abcd/edit';
    let driveDownloadCalls = 0;
    const redownloadedPdf = makePdfBuffer('Fresh Drive PDF After Stale Path');

    const mockFetch = async (url) => {
      if (url.includes('oauth2.googleapis.com/token')) {
        return makeJsonResponse({ access_token: 'mock-stale-token', expires_in: 3600 });
      }
      if (url.includes('sheets.googleapis.com/v4/spreadsheets/') && url.includes('fields=')) {
        return makeJsonResponse({
          properties: { title: 'Stale Path Sheet' },
          sheets: [{ properties: { title: 'Form responses 1', sheetId: 0 } }],
        });
      }
      if (url.includes('/values/')) {
        return makeJsonResponse({
          values: [
            ['Timestamp', 'Full Name', 'Email Address', 'Position Applied', 'Upload your Resume'],
            ['2026-12-21T08:00:00Z', 'Stale Path Cand', 'stale@example.com', 'Frontend Developer', 'https://drive.google.com/open?id=1StalePathDriveFile123'],
          ],
        });
      }
      if (url.includes('drive/v3/files/1StalePathDriveFile123')) {
        if (url.includes('fields=')) {
          return makeJsonResponse({ name: 'fresh_resume.pdf', mimeType: 'application/pdf', size: String(redownloadedPdf.length) });
        }
        if (url.includes('alt=media')) {
          driveDownloadCalls += 1;
          return {
            ok: true,
            status: 200,
            async arrayBuffer() {
              return redownloadedPdf.buffer.slice(redownloadedPdf.byteOffset, redownloadedPdf.byteOffset + redownloadedPdf.byteLength);
            },
          };
        }
      }
      return makeJsonResponse({ error: { message: 'Unexpected' } }, 404);
    };

    const conn = await verifyAndConnectSheet(
      'admin_1',
      { jobId: job.id, spreadsheetUrl: sheetUrl },
      { dbClient: db, env: TEST_ENV, fetchImpl: mockFetch }
    );

    const stalePath = path.join(tmpDir, 'admin_1', 'missing_old_file.pdf');
    const sourceRowKey = `${conn.connection.spreadsheetId}:${conn.connection.worksheetName}:row:2`;
    const nowIso = '2026-12-21T08:00:00.000Z';
    await db.execute(
      `INSERT INTO shortlist_candidates
        (id, user_id, job_id, full_name, email, applied_position, resume_filename, resume_storage_path,
         status, analysis_error, source, source_connection_id, source_row_key, applied_at, drive_file_id,
         sheet_sync_status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'failed', ?, 'google_sheets_sync', ?, ?, ?, ?, 'synced', ?, ?)`,
      [
        'cand_stale_1',
        'admin_1',
        job.id,
        'Stale Path Cand',
        'stale@example.com',
        'Frontend Developer',
        'original_stale.pdf',
        stalePath,
        'Temporary Gemini timeout',
        conn.connection.id,
        sourceRowKey,
        nowIso,
        '1StalePathDriveFile123',
        nowIso,
        nowIso,
      ]
    );

    const res = await syncConnectionRows('admin_1', conn.connection.id, {
      triggerType: 'manual',
      centralized: true,
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
      parseDocImpl: async () => ({
        extractedText: 'Frontend engineer with React and CSS experience.',
        metadata: { isScannedPdf: false, pageCount: 1, charCount: 48 },
      }),
      analyzeImpl: async () => ({
        fullName: 'Stale Path Cand',
        email: 'stale@example.com',
        phone: null,
        experienceLabel: '2 years',
        matchScore: 84,
        scoreBreakdown: { skillMatch: 34, experience: 20, projects: 15, education: 15 },
        matchedSkills: ['React', 'CSS'],
        partialSkills: [],
        missingSkills: [],
        keyStrengths: ['Strong UI skills'],
        missingEvidence: [],
        educationSummary: 'B.Tech',
        aiSummary: 'Solid fit',
        analysisModel: 'gemini-2.5-flash',
        recommendedStatus: 'shortlisted',
      }),
    });

    assert.equal(res.importedCount, 1);
    assert.equal(res.failedCount, 0);
    assert.equal(driveDownloadCalls, 1);

    const savedRow = await db.queryOne(
      'SELECT id, user_id, status, match_score, resume_storage_path, resume_filename FROM shortlist_candidates WHERE id = ?',
      ['cand_stale_1']
    );
    assert.equal(savedRow.status, 'shortlisted');
    assert.equal(savedRow.match_score, 84);
    assert.notEqual(savedRow.resume_storage_path, stalePath);
    assert.equal(fs.existsSync(savedRow.resume_storage_path), true);
    assert.deepEqual(fs.readFileSync(savedRow.resume_storage_path), redownloadedPdf);
    assert.equal(savedRow.resume_filename, 'fresh_resume.pdf');

    const total = await db.queryOne('SELECT COUNT(*) AS cnt FROM shortlist_candidates');
    assert.equal(total.cnt, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    clearServiceAccountTokenCache();
  }
});

test('syncConnectionRows reuses readable stored PDF without re-downloading or overwriting filename', async () => {
  clearServiceAccountTokenCache();
  const db = createTestDb();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-reuse-existing-'));
  try {
    const job = await createShortlistJob(
      'admin_1',
      { title: 'Backend Developer', description: 'Node.js APIs' },
      db
    );
    const sheetUrl = 'https://docs.google.com/spreadsheets/d/1ReusePdfSheet1234567890abcdefg/edit';
    let driveDownloadCalls = 0;

    const mockFetch = async (url) => {
      if (url.includes('oauth2.googleapis.com/token')) {
        return makeJsonResponse({ access_token: 'mock-reuse-token', expires_in: 3600 });
      }
      if (url.includes('sheets.googleapis.com/v4/spreadsheets/') && url.includes('fields=')) {
        return makeJsonResponse({
          properties: { title: 'Reuse PDF Sheet' },
          sheets: [{ properties: { title: 'Form responses 1', sheetId: 0 } }],
        });
      }
      if (url.includes('/values/')) {
        return makeJsonResponse({
          values: [
            ['Timestamp', 'Full Name', 'Email Address', 'Position Applied', 'Upload your Resume'],
            ['2026-12-21T09:00:00Z', 'Reuse Cand', 'reuse@example.com', 'Backend Developer', 'https://drive.google.com/open?id=1ReuseDriveFile123456'],
          ],
        });
      }
      if (url.includes('drive/v3/files/')) {
        driveDownloadCalls += 1;
        return makeJsonResponse({ error: { message: 'Should not hit Drive when stored PDF is valid' } }, 500);
      }
      return makeJsonResponse({ error: { message: 'Unexpected' } }, 404);
    };

    const conn = await verifyAndConnectSheet(
      'admin_1',
      { jobId: job.id, spreadsheetUrl: sheetUrl },
      { dbClient: db, env: TEST_ENV, fetchImpl: mockFetch }
    );

    const existingDir = path.join(tmpDir, 'admin_1');
    fs.mkdirSync(existingDir, { recursive: true });
    const existingPath = path.join(existingDir, 'cand_reuse_1.pdf');
    const existingBuf = makePdfBuffer('Pre-existing Valid PDF');
    fs.writeFileSync(existingPath, existingBuf);
    const fixedTime = new Date('2026-12-20T00:00:00.000Z');
    fs.utimesSync(existingPath, fixedTime, fixedTime);

    const sourceRowKey = `${conn.connection.spreadsheetId}:${conn.connection.worksheetName}:row:2`;
    const nowIso = '2026-12-21T09:00:00.000Z';
    await db.execute(
      `INSERT INTO shortlist_candidates
        (id, user_id, job_id, full_name, email, applied_position, resume_filename, resume_storage_path,
         status, analysis_error, source, source_connection_id, source_row_key, applied_at, drive_file_id,
         sheet_sync_status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'failed', ?, 'google_sheets_sync', ?, ?, ?, ?, 'synced', ?, ?)`,
      [
        'cand_reuse_1',
        'admin_1',
        job.id,
        'Reuse Cand',
        'reuse@example.com',
        'Backend Developer',
        'Alice_Original_CV.pdf',
        existingPath,
        'Gemini 503 temporary error',
        conn.connection.id,
        sourceRowKey,
        nowIso,
        '1ReuseDriveFile123456',
        nowIso,
        nowIso,
      ]
    );

    const res = await syncConnectionRows('admin_1', conn.connection.id, {
      triggerType: 'manual',
      centralized: true,
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
      parseDocImpl: async () => ({
        extractedText: 'Backend developer with Node.js API experience.',
        metadata: { isScannedPdf: false, pageCount: 1, charCount: 46 },
      }),
      analyzeImpl: async () => ({
        fullName: 'Reuse Cand',
        email: 'reuse@example.com',
        phone: null,
        experienceLabel: '3 years',
        matchScore: 88,
        scoreBreakdown: { skillMatch: 36, experience: 20, projects: 17, education: 15 },
        matchedSkills: ['Node.js'],
        partialSkills: [],
        missingSkills: [],
        keyStrengths: ['Strong backend experience'],
        missingEvidence: [],
        educationSummary: 'B.E.',
        aiSummary: 'Strong fit',
        analysisModel: 'gemini-2.5-flash',
        recommendedStatus: 'shortlisted',
      }),
    });

    assert.equal(res.importedCount, 1);
    assert.equal(driveDownloadCalls, 0);
    assert.equal(fs.statSync(existingPath).mtimeMs, fixedTime.getTime());

    const savedRow = await db.queryOne(
      'SELECT status, resume_storage_path, resume_filename FROM shortlist_candidates WHERE id = ?',
      ['cand_reuse_1']
    );
    assert.equal(savedRow.status, 'shortlisted');
    assert.equal(savedRow.resume_storage_path, existingPath);
    assert.equal(savedRow.resume_filename, 'Alice_Original_CV.pdf');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    clearServiceAccountTokenCache();
  }
});

test('syncConnectionRows does not mark candidate analyzed if re-storing downloaded PDF fails', async () => {
  clearServiceAccountTokenCache();
  const db = createTestDb();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-store-fail-'));
  try {
    const job = await createShortlistJob(
      'admin_1',
      { title: 'Frontend Developer', description: 'React' },
      db
    );
    const sheetUrl = 'https://docs.google.com/spreadsheets/d/1StoreFailSheet1234567890abcdef/edit';
    const redownloadedPdf = makePdfBuffer('PDF Whose Write Will Fail');

    const mockFetch = async (url) => {
      if (url.includes('oauth2.googleapis.com/token')) {
        return makeJsonResponse({ access_token: 'mock-fail-token', expires_in: 3600 });
      }
      if (url.includes('sheets.googleapis.com/v4/spreadsheets/') && url.includes('fields=')) {
        return makeJsonResponse({
          properties: { title: 'Store Fail Sheet' },
          sheets: [{ properties: { title: 'Form responses 1', sheetId: 0 } }],
        });
      }
      if (url.includes('/values/')) {
        return makeJsonResponse({
          values: [
            ['Timestamp', 'Full Name', 'Email Address', 'Position Applied', 'Upload your Resume'],
            ['2026-12-21T10:00:00Z', 'Store Fail Cand', 'storefail@example.com', 'Frontend Developer', 'https://drive.google.com/open?id=1StoreFailDriveFile123'],
          ],
        });
      }
      if (url.includes('drive/v3/files/1StoreFailDriveFile123')) {
        if (url.includes('fields=')) {
          return makeJsonResponse({ name: 'fail_write.pdf', mimeType: 'application/pdf', size: String(redownloadedPdf.length) });
        }
        if (url.includes('alt=media')) {
          return {
            ok: true,
            status: 200,
            async arrayBuffer() {
              return redownloadedPdf.buffer.slice(redownloadedPdf.byteOffset, redownloadedPdf.byteOffset + redownloadedPdf.byteLength);
            },
          };
        }
      }
      return makeJsonResponse({ error: { message: 'Unexpected' } }, 404);
    };

    const conn = await verifyAndConnectSheet(
      'admin_1',
      { jobId: job.id, spreadsheetUrl: sheetUrl },
      { dbClient: db, env: TEST_ENV, fetchImpl: mockFetch }
    );

    const stalePath = path.join(tmpDir, 'nonexistent_old.pdf');
    const sourceRowKey = `${conn.connection.spreadsheetId}:${conn.connection.worksheetName}:row:2`;
    const nowIso = '2026-12-21T10:00:00.000Z';
    await db.execute(
      `INSERT INTO shortlist_candidates
        (id, user_id, job_id, full_name, email, applied_position, resume_filename, resume_storage_path,
         status, analysis_error, source, source_connection_id, source_row_key, applied_at, drive_file_id,
         sheet_sync_status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'failed', ?, 'google_sheets_sync', ?, ?, ?, ?, 'synced', ?, ?)`,
      [
        'cand_store_fail',
        'admin_1',
        job.id,
        'Store Fail Cand',
        'storefail@example.com',
        'Frontend Developer',
        'old.pdf',
        stalePath,
        'Temporary error',
        conn.connection.id,
        sourceRowKey,
        nowIso,
        '1StoreFailDriveFile123',
        nowIso,
        nowIso,
      ]
    );

    // Block storeResumePdf by making storageRoot a regular file (mkdir fails).
    const blockingRootFile = path.join(tmpDir, 'not-a-directory');
    fs.writeFileSync(blockingRootFile, 'blocker');

    let analyzeCalled = false;
    await assert.rejects(() =>
      syncConnectionRows('admin_1', conn.connection.id, {
        triggerType: 'manual',
        centralized: true,
        dbClient: db,
        env: TEST_ENV,
        fetchImpl: mockFetch,
        storageRoot: blockingRootFile,
        parseDocImpl: async () => {
          analyzeCalled = true;
          return { extractedText: 'should not parse', metadata: { isScannedPdf: false } };
        },
        analyzeImpl: async () => {
          analyzeCalled = true;
          throw new Error('Must not analyze when PDF storage write fails');
        },
      })
    );

    assert.equal(analyzeCalled, false);
    const savedRow = await db.queryOne(
      'SELECT status, match_score, resume_storage_path, analyzed_at FROM shortlist_candidates WHERE id = ?',
      ['cand_store_fail']
    );
    assert.equal(savedRow.status, 'failed');
    assert.equal(savedRow.match_score, null);
    assert.equal(savedRow.analyzed_at, null);
    assert.equal(savedRow.resume_storage_path, stalePath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    clearServiceAccountTokenCache();
  }
});

test('ensureCentralizedGoogleFormConnection auto-connects idempotently, respects disconnect, and reconnects cleanly', async () => {
  const db = createTestDb();
  clearServiceAccountTokenCache();
  const central = getCentralizedGoogleFormConfig();
  assert.equal(central.valid, true);
  assert.equal(central.spreadsheetId, DEFAULT_CENTRALIZED_GOOGLE_FORM.spreadsheetId);

  // Add users table for owner resolution inside isolated test DB
  await db.execute(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT,
      role TEXT,
      created_at TEXT
    )
  `);
  await db.execute(
    `INSERT INTO users (id, email, role, created_at) VALUES (?, ?, ?, ?)`,
    ['owner_1', 'thalagnanesh101@gmail.com', 'main_admin', new Date().toISOString()]
  );

  // Returns no_job_opening gracefully when no job exists yet (never creates fake jobs)
  const noJob = await ensureCentralizedGoogleFormConnection({
    dbClient: db,
    env: TEST_ENV,
    fetchHeaders: false,
  });
  assert.equal(noJob.ensured, false);
  assert.equal(noJob.reason, 'no_job_opening');

  // Create target job matching "technical support"
  const job = await createShortlistJob(
    'owner_1',
    { title: 'technical support', description: 'Customer support engineer role' },
    db
  );

  const mockFetch = async (url) => {
    const s = String(url);
    if (s.includes('oauth2.googleapis.com/token')) {
      return makeJsonResponse({ access_token: 'tok-central', expires_in: 3600 });
    }
    if (s.includes('/values/')) {
      return makeJsonResponse({
        values: [['Timestamp', 'Full Name', 'Email Address', 'Phone Number', 'Which department are you applying for?', 'Upload your Resume']],
      });
    }
    if (s.includes('/spreadsheets/')) {
      return makeJsonResponse({
        properties: { title: 'Gnanesh AI Job Application Form (Responses)' },
        sheets: [{ properties: { title: 'Form responses 1', sheetId: 0 } }],
      });
    }
    return makeJsonResponse({}, 404);
  };

  // First call auto-creates centralized active service_account connection
  const created = await ensureCentralizedGoogleFormConnection({
    dbClient: db,
    env: TEST_ENV,
    fetchImpl: mockFetch,
  });
  assert.equal(created.ensured, true);
  assert.equal(created.created, true);
  assert.equal(created.connection.spreadsheetId, central.spreadsheetId);
  assert.equal(created.connection.worksheetName, 'Form responses 1');
  assert.equal(created.connection.jobId, job.id);
  assert.equal(created.connection.formUrl, central.formUrl);
  assert.equal(created.connection.autoSyncEnabled, true);
  assert.equal(created.connection.status, 'active');

  // Second call is strictly idempotent (zero duplicate rows)
  const second = await ensureCentralizedGoogleFormConnection({
    dbClient: db,
    env: TEST_ENV,
    fetchImpl: mockFetch,
  });
  assert.equal(second.ensured, true);
  assert.equal(second.created, false);
  assert.equal(second.connection.id, created.connection.id);
  const allConns = await listGoogleSheetConnections('owner_1', { centralized: true }, db);
  assert.equal(allConns.length, 1);

  // Explicit Disconnect is respected on subsequent automatic calls
  await disconnectGoogleSheetConnection('owner_1', created.connection.id, db, { centralized: true });
  const afterDisconnect = await ensureCentralizedGoogleFormConnection({
    dbClient: db,
    env: TEST_ENV,
    fetchImpl: mockFetch,
  });
  assert.equal(afterDisconnect.ensured, false);
  assert.equal(afterDisconnect.reason, 'disconnected');

  // Explicit forceReconnect restores the exact same connection row
  const reconnected = await ensureCentralizedGoogleFormConnection({
    dbClient: db,
    env: TEST_ENV,
    fetchImpl: mockFetch,
    forceReconnect: true,
  });
  assert.equal(reconnected.ensured, true);
  assert.equal(reconnected.reconnected, true);
  assert.equal(reconnected.connection.id, created.connection.id);
  assert.equal(reconnected.connection.status, 'active');
  clearServiceAccountTokenCache();
});

test('syncConnectionRows updates edited responses in place without duplicates and preserves last_synced_at on failure', async () => {
  const db = createTestDb();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-edited-sync-'));
  clearServiceAccountTokenCache();
  try {
    const job = await createShortlistJob(
      'admin_1',
      {
        title: 'Technical Support',
        description: 'Support role',
        requiredSkills: ['Troubleshooting', 'SQL'],
      },
      db
    );
    const sheetId = '1EditedSyncSheetId0123456789ABCDEFGH';
    const driveId1 = '1OrigResumeFileId0123456789';
    const driveId2 = '1UpdatedResumeFileId9876543';
    const validPdf = Buffer.from('%PDF-1.4\nEdited resume test payload\n%%EOF');

    let sheetRows = [
      ['Timestamp', 'Full Name', 'Email Address', 'Phone Number', 'Which department are you applying for?', 'Years of Professional Experience', 'Upload your Resume'],
      ['2026-12-20 10:00:00', 'Asha Rao', 'asha@example.com', '9990001111', 'Technical Support', '2 years', `https://drive.google.com/open?id=${driveId1}`],
    ];
    let failDriveDownload = false;

    const mockFetch = async (url) => {
      const s = String(url);
      if (s.includes('oauth2.googleapis.com/token')) {
        return makeJsonResponse({ access_token: 'tok-edited', expires_in: 3600 });
      }
      if (s.includes('/values/')) return makeJsonResponse({ values: sheetRows });
      if (s.includes('/spreadsheets/')) {
        return makeJsonResponse({
          properties: { title: 'Edited Responses Sheet' },
          sheets: [{ properties: { title: 'Form responses 1', sheetId: 0 } }],
        });
      }
      if (s.includes('drive/v3/files/')) {
        if (failDriveDownload) return makeJsonResponse({ error: { message: 'File not found' } }, 404);
        if (s.includes('alt=media')) {
          return {
            ok: true,
            status: 200,
            async arrayBuffer() {
              return validPdf.buffer.slice(validPdf.byteOffset, validPdf.byteOffset + validPdf.byteLength);
            },
          };
        }
        return makeJsonResponse({ name: 'asha-resume.pdf', mimeType: 'application/pdf', size: validPdf.length });
      }
      return makeJsonResponse({}, 404);
    };

    const conn = await verifyAndConnectSheet(
      'admin_1',
      {
        jobId: job.id,
        spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${sheetId}/edit`,
        worksheetName: 'Form responses 1',
      },
      { dbClient: db, env: TEST_ENV, fetchImpl: mockFetch }
    );

    let analyzeCalls = 0;
    const parseDocImpl = async () => ({
      extractedText: 'Asha Rao Technical Support Troubleshooting SQL 2 years',
      metadata: { isScannedPdf: false },
    });
    const analyzeImpl = async () => {
      analyzeCalls += 1;
      return {
        fullName: 'Asha Rao',
        email: 'asha@example.com',
        phone: '9990001111',
        experienceLabel: '2 years',
        matchScore: 84,
        scoreBreakdown: { skillsMatch: 84 },
        matchedSkills: ['Troubleshooting', 'SQL'],
        partialSkills: [],
        missingSkills: [],
        keyStrengths: ['Strong support skills'],
        missingEvidence: [],
        educationSummary: 'B.Sc',
        aiSummary: 'Good fit',
        analysisModel: 'mock-model',
        recommendedStatus: 'shortlisted',
      };
    };

    // 1. Initial sync imports 1 candidate and sets last_synced_at
    const run1 = await syncConnectionRows('admin_1', conn.connection.id, {
      triggerType: 'auto',
      centralized: true,
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
      parseDocImpl,
      analyzeImpl,
    });
    assert.equal(run1.importedCount, 1);
    assert.equal(run1.status, 'completed');
    assert.equal(analyzeCalls, 1);
    const connAfterRun1 = await db.queryOne(
      'SELECT last_synced_at FROM shortlist_google_connections WHERE id = ?',
      [conn.connection.id]
    );
    assert.ok(connAfterRun1.last_synced_at);

    // 2. Unchanged row skips duplicate with zero extra AI calls
    const run2 = await syncConnectionRows('admin_1', conn.connection.id, {
      triggerType: 'auto',
      centralized: true,
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
      parseDocImpl,
      analyzeImpl,
    });
    assert.equal(run2.skippedDuplicateCount, 1);
    assert.equal(run2.updatedCount, 0);
    assert.equal(analyzeCalls, 1);

    // 3. Edited metadata (phone changed) updates in place, preserves status/score, zero AI calls
    sheetRows = [
      sheetRows[0],
      ['2026-12-20 10:00:00', 'Asha Rao', 'asha@example.com', '8887776666', 'Technical Support', '3 years', `https://drive.google.com/open?id=${driveId1}`],
    ];
    const run3 = await syncConnectionRows('admin_1', conn.connection.id, {
      triggerType: 'auto',
      centralized: true,
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
      parseDocImpl,
      analyzeImpl,
    });
    assert.equal(run3.updatedCount, 1);
    assert.equal(run3.importedCount, 0);
    assert.equal(analyzeCalls, 1);
    const rowsAfterEdit = await listShortlistCandidates('admin_1', { source: 'google_sheets' }, db);
    assert.equal(rowsAfterEdit.candidates.length, 1);
    assert.equal(rowsAfterEdit.candidates[0].phone, '8887776666');
    assert.equal(rowsAfterEdit.candidates[0].experienceLabel, '3 years');
    assert.equal(rowsAfterEdit.candidates[0].status, 'shortlisted');
    assert.equal(rowsAfterEdit.candidates[0].matchScore, 84);
    const connAfterRun3 = await db.queryOne(
      'SELECT last_synced_at FROM shortlist_google_connections WHERE id = ?',
      [conn.connection.id]
    );
    assert.ok(connAfterRun3.last_synced_at);

    // 4. Replacing Drive PDF with a broken link fails safely WITHOUT overwriting valid data or advancing last_synced_at
    failDriveDownload = true;
    sheetRows = [
      sheetRows[0],
      ['2026-12-20 10:00:00', 'Asha Rao', 'asha@example.com', '8887776666', 'Technical Support', '3 years', `https://drive.google.com/open?id=${driveId2}`],
    ];
    const run4 = await syncConnectionRows('admin_1', conn.connection.id, {
      triggerType: 'auto',
      centralized: true,
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
      parseDocImpl,
      analyzeImpl,
    });
    assert.equal(run4.status, 'failed');
    assert.equal(run4.failedCount, 1);
    const connAfterFail = await db.queryOne(
      'SELECT last_synced_at, last_error FROM shortlist_google_connections WHERE id = ?',
      [conn.connection.id]
    );
    assert.equal(connAfterFail.last_synced_at, connAfterRun3.last_synced_at);
    assert.match(connAfterFail.last_error || '', /Drive PDF not accessible/i);
    const preserved = await listShortlistCandidates('admin_1', { source: 'google_sheets' }, db);
    assert.equal(preserved.candidates.length, 1);
    assert.equal(preserved.candidates[0].status, 'shortlisted');
    assert.equal(preserved.candidates[0].matchScore, 84);

    // 5. Replacing Drive PDF with different bytes where AI returns invalid JSON MUST preserve original PDF bytes & valid candidate!
    failDriveDownload = false;
    const origRowBeforeReplace = await db.queryOne(
      'SELECT id, resume_storage_path, resume_sha256 FROM shortlist_candidates WHERE id = ?',
      [preserved.candidates[0].id]
    );
    const origPdfBytesOnDisk = fs.readFileSync(origRowBeforeReplace.resume_storage_path);
    const replacementPdfBytes = Buffer.from('%PDF-1.4\nREPLACEMENT PDF THAT MUST NOT OVERWRITE ORIGINAL\n%%EOF');
    const mockFetchReplacement = async (url) => {
      const s = String(url);
      if (s.includes('oauth2.googleapis.com/token')) {
        return makeJsonResponse({ access_token: 'tok-edited', expires_in: 3600 });
      }
      if (s.includes('/values/')) return makeJsonResponse({ values: sheetRows });
      if (s.includes('/spreadsheets/')) {
        return makeJsonResponse({
          properties: { title: 'Edited Responses Sheet' },
          sheets: [{ properties: { title: 'Form responses 1', sheetId: 0 } }],
        });
      }
      if (s.includes('drive/v3/files/')) {
        if (s.includes('alt=media')) {
          return {
            ok: true,
            status: 200,
            async arrayBuffer() {
              return replacementPdfBytes.buffer.slice(
                replacementPdfBytes.byteOffset,
                replacementPdfBytes.byteOffset + replacementPdfBytes.byteLength
              );
            },
          };
        }
        return makeJsonResponse({
          name: 'asha-new-resume.pdf',
          mimeType: 'application/pdf',
          size: replacementPdfBytes.length,
        });
      }
      return makeJsonResponse({}, 404);
    };
    const origCandidateId = preserved.candidates[0].id;
    const run5 = await syncConnectionRows('admin_1', conn.connection.id, {
      triggerType: 'auto',
      centralized: true,
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetchReplacement,
      storageRoot: tmpDir,
      parseDocImpl,
      analyzeImpl: async () => {
        const parseErr = new Error('AI response did not contain valid JSON.');
        parseErr.code = 'AI_INVALID_JSON';
        throw parseErr;
      },
    });
    assert.equal(run5.status, 'failed');
    assert.equal(run5.failedCount, 1);
    assert.match(run5.lastError || '', /\[AI_INVALID_JSON\]/);
    const stillValid = await listShortlistCandidates('admin_1', { source: 'google_sheets' }, db);
    assert.equal(stillValid.candidates.length, 1);
    assert.equal(stillValid.candidates[0].id, origCandidateId);
    assert.equal(stillValid.candidates[0].status, 'shortlisted');
    assert.equal(stillValid.candidates[0].matchScore, 84);
    assert.equal(stillValid.candidates[0].driveFileId, driveId1);
    const afterRow = await db.queryOne(
      'SELECT resume_storage_path, resume_sha256 FROM shortlist_candidates WHERE id = ?',
      [origCandidateId]
    );
    assert.equal(afterRow.resume_storage_path, origRowBeforeReplace.resume_storage_path);
    assert.equal(afterRow.resume_sha256, origRowBeforeReplace.resume_sha256);
    assert.deepEqual(fs.readFileSync(afterRow.resume_storage_path), origPdfBytesOnDisk);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    clearServiceAccountTokenCache();
  }
});

test('Batch 5: legacy :row:<N> source_row_key migrates to fingerprint on confirmed match without duplicating reordered rows', async () => {
  const db = createTestDb();
  const suffix = crypto.randomUUID().slice(0, 8);
  const tmpDir = path.join(os.tmpdir(), `gnanesh-legacy-mig-${suffix}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  const adminId = `admin_leg_${suffix}`;
  const now = new Date().toISOString();
  const spreadsheetId = `sheet_leg_${suffix}`;
  const driveId = `drv_leg_${suffix}_aaaaaaaaaaaa`;
  const pdfBytes = Buffer.from('%PDF-1.4\nLegacy candidate PDF\n%%EOF');

  const connId = `gconn_leg_${suffix}`;
  await db.execute(
    `INSERT INTO shortlist_google_connections
       (id, user_id, spreadsheet_id, spreadsheet_name, worksheet_name, auth_mode, status, auto_sync_enabled, created_at, updated_at)
     VALUES (?, ?, ?, 'Legacy Sheet', 'Form responses 1', 'service_account', 'active', 0, ?, ?)`,
    [connId, adminId, spreadsheetId, now, now]
  );

  const legacyKey = `${spreadsheetId}:Form responses 1:row:2`;
  const candId = `cand_leg_${suffix}`;
  const pdfPath = path.join(tmpDir, `${candId}.pdf`);
  fs.writeFileSync(pdfPath, pdfBytes);
  await db.execute(
    `INSERT INTO shortlist_candidates
       (id, user_id, job_id, source, source_connection_id, source_row_key, drive_file_id,
        full_name, email, phone, experience_label, applied_position,
        resume_filename, resume_storage_path, resume_sha256, resume_size_bytes,
        match_score, status, created_at, updated_at)
     VALUES (?, ?, 'job_unconfigured', 'google_sheets_sync', ?, ?, ?, 'Priya Nair', 'priya@example.com',
             '9998887776', '2 years', 'Developer', 'priya.pdf', ?, 'sha', ?, 82, 'shortlisted', ?, ?)`,
    [candId, adminId, connId, legacyKey, driveId, pdfPath, pdfBytes.length, now, now]
  );

  const mockFetch = async (url) => {
    const s = String(url);
    if (s.includes('oauth2.googleapis.com/token')) {
      return makeJsonResponse({ access_token: 'tok-leg', expires_in: 3600 });
    }
    if (s.includes('/values/')) {
      return makeJsonResponse({
        values: [
          ['Timestamp', 'Full Name', 'Email', 'Phone', 'Role', 'Experience', 'Resume'],
          [now, 'Priya Nair', 'priya@example.com', '9998887776', 'Developer', '2 years', `https://drive.google.com/open?id=${driveId}`],
          [now, 'Priya Nair', 'priya@example.com', '9998887776', 'Developer', '2 years', `https://drive.google.com/open?id=${driveId}`],
        ],
      });
    }
    if (s.includes('/spreadsheets/')) {
      return makeJsonResponse({
        properties: { title: 'Legacy Sheet' },
        sheets: [{ properties: { title: 'Form responses 1', sheetId: 0 } }],
      });
    }
    return makeJsonResponse({}, 404);
  };

  try {
    const res = await syncConnectionRows(adminId, connId, {
      triggerType: 'manual',
      centralized: true,
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
    });
    assert.equal(res.skippedDuplicateCount, 2);
    const updatedRow = await db.queryOne('SELECT source_row_key FROM shortlist_candidates WHERE id = ?', [candId]);
    assert.match(updatedRow.source_row_key, /:fp:[0-9a-f]{24}$/);
    const countRow = await db.queryOne(
      'SELECT COUNT(*) AS cnt FROM shortlist_candidates WHERE source_connection_id = ?',
      [connId]
    );
    assert.equal(Number(countRow.cnt), 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    clearServiceAccountTokenCache();
  }
});

test('M2: same drive_file_id with conflicting email never overwrites legacy candidate, and unique race on key migration is skipped safely', async () => {
  const db = createTestDb();
  const suffix = crypto.randomUUID().slice(0, 8);
  const tmpDir = path.join(os.tmpdir(), `gnanesh-m2-${suffix}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  const adminId = `admin_m2_${suffix}`;
  const now = new Date().toISOString();
  const spreadsheetId = `sheet_m2_${suffix}`;
  const sharedDriveId = `drv_m2_${suffix}_bbbbbbbbbbbb`;
  const pdfBytes = Buffer.from('%PDF-1.4\nShared PDF content\n%%EOF');

  const connId = `gconn_m2_${suffix}`;
  await db.execute(
    `INSERT INTO shortlist_google_connections
       (id, user_id, spreadsheet_id, spreadsheet_name, worksheet_name, auth_mode, status, auto_sync_enabled, created_at, updated_at)
     VALUES (?, ?, ?, 'M2 Sheet', 'Form responses 1', 'service_account', 'active', 0, ?, ?)`,
    [connId, adminId, spreadsheetId, now, now]
  );

  const legacyKey = `${spreadsheetId}:Form responses 1:row:2`;
  const origCandId = `cand_m2_orig_${suffix}`;
  const pdfPath = path.join(tmpDir, `${origCandId}.pdf`);
  fs.writeFileSync(pdfPath, pdfBytes);
  await db.execute(
    `INSERT INTO shortlist_candidates
       (id, user_id, job_id, source, source_connection_id, source_row_key, drive_file_id,
        full_name, email, phone, experience_label, applied_position,
        resume_filename, resume_storage_path, resume_sha256, resume_size_bytes,
        match_score, status, created_at, updated_at)
     VALUES (?, ?, 'job_unconfigured', 'google_sheets_sync', ?, ?, ?, 'Original Person', 'original@example.com',
             '1111111111', '2 years', 'Developer', 'orig.pdf', ?, 'sha', ?, 90, 'shortlisted', ?, ?)`,
    [origCandId, adminId, connId, legacyKey, sharedDriveId, pdfPath, pdfBytes.length, now, now]
  );

  const mockFetch = async (url) => {
    const s = String(url);
    if (s.includes('oauth2.googleapis.com/token')) {
      return makeJsonResponse({ access_token: 'tok-m2', expires_in: 3600 });
    }
    if (s.includes('/values/')) {
      return makeJsonResponse({
        values: [
          ['Timestamp', 'Full Name', 'Email', 'Phone', 'Role', 'Experience', 'Resume'],
          [now, 'Different Person', 'different@example.com', '2222222222', 'Developer', '1 year', `https://drive.google.com/open?id=${sharedDriveId}`],
        ],
      });
    }
    if (s.includes('/spreadsheets/')) {
      return makeJsonResponse({
        properties: { title: 'M2 Sheet' },
        sheets: [{ properties: { title: 'Form responses 1', sheetId: 0 } }],
      });
    }
    if (s.includes('drive/v3/files/')) {
      if (s.includes('alt=media')) {
        return {
          ok: true,
          status: 200,
          async arrayBuffer() {
            return pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength);
          },
        };
      }
      return makeJsonResponse({ name: 'shared.pdf', mimeType: 'application/pdf', size: pdfBytes.length });
    }
    return makeJsonResponse({}, 404);
  };

  try {
    await syncConnectionRows(adminId, connId, {
      triggerType: 'manual',
      centralized: true,
      dbClient: db,
      env: TEST_ENV,
      fetchImpl: mockFetch,
      storageRoot: tmpDir,
      parseDocImpl: async () => ({ extractedText: 'Different Person Developer', metadata: { isScannedPdf: false } }),
      analyzeImpl: async () => ({
        fullName: 'Different Person',
        email: 'different@example.com',
        phone: '2222222222',
        experienceLabel: '1 year',
        matchScore: 55,
        scoreBreakdown: {},
        matchedSkills: [],
        partialSkills: [],
        missingSkills: [],
        keyStrengths: [],
        missingEvidence: [],
        educationSummary: '',
        aiSummary: '',
        analysisModel: 'test',
        recommendedStatus: 'rejected',
      }),
    });
    const orig = await db.queryOne('SELECT email, full_name, status, match_score FROM shortlist_candidates WHERE id = ?', [origCandId]);
    assert.equal(orig.email, 'original@example.com');
    assert.equal(orig.full_name, 'Original Person');
    assert.equal(orig.status, 'shortlisted');
    assert.equal(orig.match_score, 90);
    const totalRow = await db.queryOne('SELECT COUNT(*) AS cnt FROM shortlist_candidates WHERE source_connection_id = ?', [connId]);
    assert.equal(Number(totalRow.cnt), 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    clearServiceAccountTokenCache();
  }
});
