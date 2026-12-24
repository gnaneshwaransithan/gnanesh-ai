import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  MAX_SYNC_PDF_BYTES,
  clearServiceAccountTokenCache,
  connectGoogleForm,
  disconnectGoogleSheetConnection,
  extractDriveFileId,
  extractSpreadsheetId,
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
