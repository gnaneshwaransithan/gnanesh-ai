import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeConflictsAndMappings } from './migrateSqliteToPg.js';

test('maps matching email to PG user ID and passes identical records as skips', () => {
  const snapshot = {
    users: [{ id: 'u-local', email: 'admin@example.com' }],
    guest_sessions: [{ id: 'g1', daily_count: 2, quota_date: '2026-12-11' }],
    conversations: [{ id: 'c1', user_id: 'u-local', guest_id: null, title: 'Chat 1' }],
    messages: [{ id: 'm1', conversation_id: 'c1', role: 'user', content: 'Hi' }],
    projects: [],
    documents: [],
    generated_documents: [{ id: 'gd1', user_id: 'u-local', title: 'Report', format: 'pdf' }],
    generated_images: [],
    user_settings: [{ user_id: 'u-local', key: 'temperature', value: '0.2' }],
    settings: [{ key: 'defaultModel', value: 'qwen2.5-coder:3b' }],
  };

  const pgExisting = {
    users: [{ id: 'u-pg', email: 'admin@example.com' }],
    guest_sessions: [{ id: 'g1', daily_count: 2, quota_date: '2026-12-11' }],
    conversations: [{ id: 'c1', user_id: 'u-pg', guest_id: null, title: 'Chat 1' }],
    messages: [{ id: 'm1', conversation_id: 'c1', role: 'user', content: 'Hi' }],
    projects: [],
    documents: [],
    generated_documents: [{ id: 'gd1', user_id: 'u-pg', title: 'Report', format: 'pdf' }],
    generated_images: [],
    user_settings: [{ user_id: 'u-pg', key: 'temperature', value: '0.2' }],
    settings: [{ key: 'defaultModel', value: 'qwen2.5-coder:3b' }],
  };

  const res = analyzeConflictsAndMappings(snapshot, pgExisting);
  assert.equal(res.conflicts.length, 0);
  assert.equal(res.userIdMap.get('u-local'), 'u-pg');
  assert.equal(res.identicalSkips.users, 1);
  assert.equal(res.identicalSkips.guest_sessions, 1);
  assert.equal(res.identicalSkips.conversations, 1);
  assert.equal(res.identicalSkips.messages, 1);
  assert.equal(res.identicalSkips.generated_documents, 1);
  assert.equal(res.identicalSkips.user_settings, 1);
  assert.equal(res.identicalSkips.settings, 1);
  assert.equal(res.settingsComparison.matching.length, 1);
});

test('detects duplicate IDs, different ownership, and conflicting settings/messages/guest_sessions', () => {
  const snapshot = {
    users: [{ id: 'u1', email: 'local@example.com' }],
    guest_sessions: [{ id: 'g1', daily_count: 5, quota_date: '2026-12-11' }],
    conversations: [{ id: 'c1', user_id: 'u1', guest_id: null, title: 'Local Chat' }],
    messages: [{ id: 'm1', conversation_id: 'c1', role: 'user', content: 'Local text' }],
    projects: [],
    documents: [],
    generated_documents: [{ id: 'gd1', user_id: 'u1', title: 'Local Doc', format: 'pdf' }],
    generated_images: [],
    user_settings: [{ user_id: 'u1', key: 'temperature', value: '0.3' }],
    settings: [{ key: 'defaultModel', value: 'qwen2.5-coder:3b' }],
  };

  const pgExisting = {
    users: [{ id: 'u1', email: 'other@example.com' }],
    guest_sessions: [{ id: 'g1', daily_count: 1, quota_date: '2026-12-11' }],
    conversations: [{ id: 'c1', user_id: 'u2', guest_id: null, title: 'PG Chat' }],
    messages: [{ id: 'm1', conversation_id: 'c1', role: 'user', content: 'Different text' }],
    projects: [],
    documents: [],
    generated_documents: [{ id: 'gd1', user_id: 'u2', title: 'Local Doc', format: 'pdf' }],
    generated_images: [],
    user_settings: [{ user_id: 'u1', key: 'temperature', value: '0.2' }],
    settings: [
      { key: 'defaultModel', value: 'qwen3:4b' },
      { key: 'extraKey', value: 'extraVal' },
    ],
  };

  const res = analyzeConflictsAndMappings(snapshot, pgExisting);
  const conflictTables = new Set(res.conflicts.map((c) => c.table));
  assert.ok(conflictTables.has('users'));
  assert.ok(conflictTables.has('guest_sessions'));
  assert.ok(conflictTables.has('conversations'));
  assert.ok(conflictTables.has('messages'));
  assert.ok(conflictTables.has('generated_documents'));
  assert.ok(conflictTables.has('user_settings'));
  assert.ok(conflictTables.has('settings'));
  assert.equal(res.settingsComparison.differing.length, 1);
  assert.equal(res.settingsComparison.extraInPg.length, 1);
});

test('counts fresh destination rows as expectedInserts with zero skips or conflicts', () => {
  const snapshot = {
    users: [{ id: 'u1', email: 'a@example.com' }],
    guest_sessions: [{ id: 'g1', daily_count: 0, quota_date: '2026-12-11' }],
    conversations: [{ id: 'c1', user_id: 'u1', guest_id: null, title: 'Chat' }],
    messages: [{ id: 'm1', conversation_id: 'c1', role: 'user', content: 'Hello' }],
    projects: [],
    documents: [],
    generated_documents: [{ id: 'gd1', user_id: 'u1', title: 'Doc', format: 'docx' }],
    generated_images: [],
    user_settings: [],
    settings: [{ key: 'newKey', value: 'v1' }],
  };

  const res = analyzeConflictsAndMappings(snapshot, {});
  assert.equal(res.conflicts.length, 0);
  assert.equal(res.expectedInserts.users, 1);
  assert.equal(res.expectedInserts.guest_sessions, 1);
  assert.equal(res.expectedInserts.conversations, 1);
  assert.equal(res.expectedInserts.messages, 1);
  assert.equal(res.expectedInserts.generated_documents, 1);
  assert.equal(res.expectedInserts.settings, 1);
  assert.equal(res.settingsComparison.missingInPg.length, 1);
});
