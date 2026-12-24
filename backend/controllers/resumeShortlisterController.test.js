import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import cookieParser from 'cookie-parser';
import apiRoutes from '../routes/api.js';
import db, { initDatabase } from '../database/db.js';
await initDatabase();
import { errorHandler } from '../middleware/errorHandler.js';
import { requireCsrf } from '../middleware/csrf.js';
import { AUTH_COOKIE_NAME, CSRF_COOKIE_NAME } from '../config/constants.js';
import {
  createJobHandler,
  downloadCandidatePdfHandler,
  exportCandidatesExcelHandler,
  getCandidateHandler,
  listCandidatesHandler,
  listJobsHandler,
  updateDecisionHandler,
  uploadResumesHandler,
} from './resumeShortlisterController.js';

function makeCsrfHeaders(userId, csrfToken = 'csrf-test-token-123') {
  return {
    Cookie: `${AUTH_COOKIE_NAME}=dummy-jwt; ${CSRF_COOKIE_NAME}=${csrfToken}`,
    'X-CSRF-Token': csrfToken,
    'X-Test-User': userId,
    Origin: 'http://localhost:5173',
  };
}

async function startTestServers() {
  // 1. Full production middleware stack (to test real 401 & 403 CSRF gates)
  const prodApp = express();
  prodApp.use(cookieParser());
  prodApp.use(express.json());
  prodApp.use('/api', requireCsrf);
  prodApp.use('/api', apiRoutes);
  prodApp.use(errorHandler);

  // 2. Controller-level Express app with test auth header (isolated from PG DATABASE_URL)
  const ctrlApp = express();
  ctrlApp.use(cookieParser());
  ctrlApp.use(express.json());
  ctrlApp.use('/api', requireCsrf);
  ctrlApp.use('/api', (req, _res, next) => {
    const uid = req.headers['x-test-user'];
    if (uid) req.user = { id: String(uid), email: `${uid}@example.com`, role: 'user' };
    next();
  });
  ctrlApp.get('/api/shortlister/jobs', listJobsHandler);
  ctrlApp.post('/api/shortlister/jobs', createJobHandler);
  ctrlApp.get('/api/shortlister/candidates', listCandidatesHandler);
  ctrlApp.get('/api/shortlister/candidates/:id', getCandidateHandler);
  ctrlApp.post('/api/shortlister/upload', uploadResumesHandler);
  ctrlApp.patch('/api/shortlister/candidates/:id/decision', updateDecisionHandler);
  ctrlApp.get('/api/shortlister/candidates/:id/pdf', downloadCandidatePdfHandler);
  ctrlApp.get('/api/shortlister/export.xlsx', exportCandidatesExcelHandler);
  ctrlApp.use(errorHandler);

  const [prodSrv, ctrlSrv] = await Promise.all([
    new Promise((resolve) => {
      const s = prodApp.listen(0, '127.0.0.1', () => resolve(s));
    }),
    new Promise((resolve) => {
      const s = ctrlApp.listen(0, '127.0.0.1', () => resolve(s));
    }),
  ]);

  return {
    prodUrl: `http://127.0.0.1:${prodSrv.address().port}`,
    ctrlUrl: `http://127.0.0.1:${ctrlSrv.address().port}`,
    async close() {
      await Promise.all([
        new Promise((resolve) => prodSrv.close(resolve)),
        new Promise((resolve) => ctrlSrv.close(resolve)),
      ]);
    },
  };
}

test('Resume Shortlister HTTP API enforces auth, CSRF, validation, ownership, and error codes', async () => {
  const srv = await startTestServers();
  const createdJobIds = [];
  try {
    // 1. Unauthenticated requests must be rejected with 401 on real apiRoutes
    for (const ep of [
      '/api/shortlister/jobs',
      '/api/shortlister/candidates',
      '/api/shortlister/candidates/fake-id/pdf',
    ]) {
      const res = await fetch(`${srv.prodUrl}${ep}`);
      assert.equal(res.status, 401, `Expected 401 for unauthenticated ${ep}`);
    }

    // 2. CSRF protection blocks state-changing POST without matching X-CSRF-Token
    const userAHeaders = makeCsrfHeaders('qa-user-a');
    const noCsrfRes = await fetch(`${srv.prodUrl}/api/shortlister/jobs`, {
      method: 'POST',
      headers: {
        Cookie: userAHeaders.Cookie,
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'Test', description: 'Test desc' }),
    });
    assert.equal(noCsrfRes.status, 403);

    // 3. Invalid job payload returns 400
    const badJobRes = await fetch(`${srv.ctrlUrl}/api/shortlister/jobs`, {
      method: 'POST',
      headers: { ...userAHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '', description: '' }),
    });
    assert.equal(badJobRes.status, 400);

    // 4. Create job cleanly -> 201, and verify User B cannot see User A's job
    const createRes = await fetch(`${srv.ctrlUrl}/api/shortlister/jobs`, {
      method: 'POST',
      headers: { ...userAHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'QA Verification Role',
        description: 'Temporary isolated test role',
        requiredSkills: ['Node.js', 'SQL'],
      }),
    });
    assert.equal(createRes.status, 201);
    const createdBody = await createRes.json();
    const jobId = createdBody.job.id;
    createdJobIds.push(jobId);

    const userBHeaders = makeCsrfHeaders('qa-user-b');
    const listBRes = await fetch(`${srv.ctrlUrl}/api/shortlister/jobs`, {
      headers: userBHeaders,
    });
    assert.equal(listBRes.status, 200);
    const listB = await listBRes.json();
    assert.equal(listB.jobs.some((j) => j.id === jobId), false);

    // 5. Missing / nonexistent candidate & PDF returns 404
    const missingCand = await fetch(`${srv.ctrlUrl}/api/shortlister/candidates/nonexistent-id-999`, {
      headers: userAHeaders,
    });
    assert.equal(missingCand.status, 404);

    const missingPdf = await fetch(`${srv.ctrlUrl}/api/shortlister/candidates/nonexistent-id-999/pdf`, {
      headers: userAHeaders,
    });
    assert.equal(missingPdf.status, 404);

    // 6. Invalid decision or nonexistent candidate returns 404
    const badDecision = await fetch(
      `${srv.ctrlUrl}/api/shortlister/candidates/nonexistent-id-999/decision`,
      {
        method: 'PATCH',
        headers: { ...userAHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'invalid_status' }),
      }
    );
    assert.equal(badDecision.status, 404);

    // 7. Upload without jobId returns 400
    const noJobUpload = await fetch(`${srv.ctrlUrl}/api/shortlister/upload`, {
      method: 'POST',
      headers: { ...userAHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(noJobUpload.status, 400);

    // 8. Excel Export returns valid XLSX spreadsheet & removed Public Form/CSV routes return 404
    const xlsxRes = await fetch(`${srv.ctrlUrl}/api/shortlister/export.xlsx?source=manual_pdf&scope=all`, {
      headers: userAHeaders,
    });
    assert.equal(xlsxRes.status, 200);
    assert.match(
      xlsxRes.headers.get('content-type') || '',
      /application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet/
    );
    const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
    assert.ok(xlsxBuf.length > 0 && xlsxBuf[0] === 0x50 && xlsxBuf[1] === 0x4b);

    // Uppercase/padded restricted source must still be normalized and blocked with 403 for regular users
    const upperRestrictedRes = await fetch(
      `${srv.ctrlUrl}/api/shortlister/export.xlsx?source=%20GOOGLE_SHEETS%20&scope=all`,
      { headers: userAHeaders }
    );
    assert.equal(upperRestrictedRes.status, 403);

    assert.equal((await fetch(`${srv.prodUrl}/api/public/apply/test-slug`)).status, 404);
    assert.equal((await fetch(`${srv.prodUrl}/api/shortlister/export.csv`)).status, 404);
  } finally {
    for (const jid of createdJobIds) {
      await db.execute('DELETE FROM shortlist_jobs WHERE id = ?', [jid]).catch(() => {});
    }
    await srv.close();
  }
});
