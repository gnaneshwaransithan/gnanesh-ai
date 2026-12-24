import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPkKey,
  diffRowColumns,
  normalizeCellValue,
  planTableReconciliation,
} from './reconcilePgDatabases.js';

test('normalizeCellValue and diffRowColumns compare buffers, dates, JSON, and nulls accurately', () => {
  assert.equal(normalizeCellValue(null), 'NULL');
  assert.equal(
    normalizeCellValue(Buffer.from('abc')),
    normalizeCellValue(Buffer.from('abc'))
  );
  assert.notEqual(
    normalizeCellValue(Buffer.from('abc')),
    normalizeCellValue(Buffer.from('abd'))
  );
  assert.equal(
    diffRowColumns(
      { id: '1', name: 'Alice', updated_at: new Date('2026-12-20T00:00:00Z') },
      { id: '1', name: 'Alice', updated_at: new Date('2026-12-20T00:00:00Z') },
      ['id', 'name', 'updated_at']
    ).length,
    0
  );
  assert.deepEqual(
    diffRowColumns(
      { id: '1', role: 'user', name: 'Alice' },
      { id: '1', role: 'admin', name: 'Alice' },
      ['id', 'role', 'name']
    ),
    ['role']
  );
});

test('planTableReconciliation classifies identical, sourceOnly, targetOnly, conflicts, and unique collisions safely', () => {
  const plan = planTableReconciliation({
    table: 'conversations',
    pkCols: ['id'],
    commonCols: ['id', 'user_id', 'title', 'updated_at'],
    sourceRows: [
      { id: 'c_same', user_id: 'u1', title: 'Same', updated_at: '2026-12-19T00:00:00Z' },
      { id: 'c_conflict', user_id: 'u1', title: 'Old title', updated_at: '2026-12-19T00:00:00Z' },
      { id: 'c_render_only', user_id: 'u1', title: 'Render only', updated_at: '2026-12-22T00:00:00Z' },
      { id: 'c_guest_dup', user_id: 'guest:g1', title: 'Guest old', updated_at: '2026-12-20T00:00:00Z' },
    ],
    targetRows: [
      { id: 'c_same', user_id: 'u1', title: 'Same', updated_at: '2026-12-19T00:00:00Z' },
      { id: 'c_conflict', user_id: 'u1', title: 'Neon updated title', updated_at: '2026-12-21T00:00:00Z' },
      { id: 'c_neon_only', user_id: 'u1', title: 'Neon extra', updated_at: '2026-12-23T00:00:00Z' },
      { id: 'c_guest_neon', user_id: 'guest:g1', title: 'Guest neon', updated_at: '2026-12-21T00:00:00Z' },
    ],
  });

  assert.equal(plan.identical, 1);
  assert.equal(plan.conflictCount, 1);
  assert.deepEqual(plan.conflicts[0].differingCols, ['title', 'updated_at']);
  assert.equal(plan.sourceOnlyCount, 2);
  assert.equal(plan.uniqueCollisionCount, 1);
  assert.equal(plan.uniqueCollisions[0].reason, 'idx_conversations_single_guest_collision');
  assert.equal(plan.insertableCount, 1);
  assert.equal(plan.insertable[0].id, 'c_render_only');
  assert.equal(plan.targetOnlyCount, 2);
});

test('planTableReconciliation handles composite primary keys (user_settings)', () => {
  const pk = buildPkKey({ user_id: 'u1', key: 'theme' }, ['user_id', 'key']);
  assert.ok(pk.includes('u1') && pk.includes('theme'));

  const plan = planTableReconciliation({
    table: 'user_settings',
    pkCols: ['user_id', 'key'],
    commonCols: ['user_id', 'key', 'value'],
    sourceRows: [
      { user_id: 'u1', key: 'theme', value: 'dark' },
      { user_id: 'u2', key: 'theme', value: 'light' },
    ],
    targetRows: [{ user_id: 'u1', key: 'theme', value: 'dark' }],
  });

  assert.equal(plan.identical, 1);
  assert.equal(plan.insertableCount, 1);
  assert.equal(plan.insertable[0].user_id, 'u2');
});
