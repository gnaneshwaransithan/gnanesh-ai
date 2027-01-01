import test from 'node:test';
import assert from 'node:assert/strict';
import db, { initDatabase } from '../database/db.js';
import { listSecurityScans, saveSecurityScan } from '../services/securityAuditorService.js';
import { listReminders } from '../services/reminderService.js';
import { listProjects } from '../controllers/projectController.js';

test('Batch 19: saveSecurityScan batches findings in 1 INSERT and rolls back atomically on error', async () => {
  await initDatabase();
  const userId = 'b19-user-1';
  const scanId = 'b19-scan-batch';
  const origTx = db.transaction;
  let txExecCalls = 0;

  db.transaction = async (fn) =>
    origTx.call(db, async (tx) => {
      const wrapped = {
        ...tx,
        async execute(sql, params) {
          txExecCalls += 1;
          return tx.execute(sql, params);
        },
      };
      return fn(wrapped);
    });

  try {
    const findings = Array.from({ length: 12 }, (_, i) => ({
      id: `b19-f-${i}`,
      category: 'headers',
      checkKey: `chk_${i}`,
      title: `Finding ${i}`,
      severity: 'low',
      status: 'passed',
      evidence: 'ok',
      explanation: 'ok',
      recommendation: 'none',
    }));

    await saveSecurityScan(userId, {
      id: scanId,
      targetUrl: 'https://example.com',
      hostname: 'example.com',
      status: 'completed',
      securityScore: 95,
      riskLevel: 'low',
      findings,
      createdAt: '2027-01-01T00:00:00.000Z',
    });

    // 1 INSERT for security_scans + 1 batched INSERT for all 12 findings (not 13!)
    assert.equal(txExecCalls, 2);

    const savedCount = await db.queryOne(
      'SELECT COUNT(*) AS cnt FROM security_findings WHERE scan_id = ?',
      [scanId]
    );
    assert.equal(Number(savedCount.cnt), 12);

    // Trigger PK conflict on duplicate finding ID — scan row must roll back atomically
    const badScanId = 'b19-scan-rollback';
    await assert.rejects(() =>
      saveSecurityScan(userId, {
        id: badScanId,
        targetUrl: 'https://example.com',
        hostname: 'example.com',
        findings: [findings[0]], // duplicate PK 'b19-f-0'
        createdAt: '2027-01-01T00:00:01.000Z',
      })
    );
    const ghostScan = await db.queryOne('SELECT id FROM security_scans WHERE id = ?', [badScanId]);
    assert.equal(ghostScan, null);
  } finally {
    db.transaction = origTx;
    await db.execute('DELETE FROM security_findings WHERE user_id = ?', [userId]);
    await db.execute('DELETE FROM security_scans WHERE user_id = ?', [userId]);
  }
});

test('Batch 19: listSecurityScans uses summary column projection without large JSON blobs', async () => {
  const origQuery = db.query;
  const sqls = [];
  db.query = async (sql, params) => {
    sqls.push({ sql, params });
    return [];
  };
  try {
    await listSecurityScans('u1', { limit: 25 });
    assert.equal(sqls.length, 1);
    assert.doesNotMatch(sqls[0].sql, /SELECT \*/i);
    assert.doesNotMatch(sqls[0].sql, /scoring_json|checks_json|ai_summary_json|limitations_json/i);
    assert.match(sqls[0].sql, /LIMIT \?$/);
    assert.equal(sqls[0].params.at(-1), 25);
  } finally {
    db.query = origQuery;
  }
});

test('Batch 19: listReminders and listProjects enforce SQL LIMIT bounds', async () => {
  const remSqls = [];
  await listReminders('u1', {
    async query(sql) {
      remSqls.push(sql);
      return [];
    },
  });
  assert.match(remSqls[0], /LIMIT 500$/);

  const origQuery = db.query;
  const projSqls = [];
  db.query = async (sql) => {
    projSqls.push(sql);
    return [];
  };
  try {
    await listProjects({ user: { id: 'u1' } }, { json() {} }, (err) => {
      if (err) throw err;
    });
    assert.match(projSqls[0], /LIMIT 100$/);
  } finally {
    db.query = origQuery;
  }
});
