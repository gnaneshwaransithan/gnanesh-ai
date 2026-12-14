import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigration003SingleGuestConversation } from './db.js';

function createSqliteExecutor(sqliteDb) {
  return {
    async query(sql, params = []) {
      return sqliteDb.prepare(sql).all(...params);
    },
    async queryOne(sql, params = []) {
      return sqliteDb.prepare(sql).get(...params) || null;
    },
    async execute(sql, params = []) {
      const info = sqliteDb.prepare(sql).run(...params);
      return { changes: info.changes ?? 0 };
    },
  };
}

function createBaseSchema(sqliteDb) {
  sqliteDb.exec(`
    CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      guest_id TEXT,
      title TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'chat',
      language_hint TEXT NOT NULL DEFAULT 'auto',
      model TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      attachments_json TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

test('migration 003 succeeds when no duplicate guest conversations exist and is idempotent', async () => {
  const mem = new Database(':memory:');
  createBaseSchema(mem);
  mem.exec(`
    INSERT INTO conversations (id, user_id, guest_id, title, model) VALUES
      ('g1', NULL, 'guest-1', 'Guest 1', 'gemini'),
      ('u1', 'user-1', NULL, 'Auth 1', 'gemini'),
      ('u2', 'user-1', NULL, 'Auth 2', 'gemini');
  `);

  const executor = createSqliteExecutor(mem);
  const first = await runMigration003SingleGuestConversation(executor);
  assert.deepEqual(first, { applied: true, alreadyApplied: false });

  const idx = mem
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_conversations_single_guest'")
    .get();
  assert.equal(idx?.name, 'idx_conversations_single_guest');

  // Re-running is idempotent and does not error
  const second = await runMigration003SingleGuestConversation(executor);
  assert.deepEqual(second, { applied: false, alreadyApplied: true });
  mem.close();
});

test('migration 003 fails safely on duplicate guest rows, preserves all rows, and succeeds after manual resolution', async () => {
  const mem = new Database(':memory:');
  createBaseSchema(mem);
  mem.exec(`
    INSERT INTO conversations (id, user_id, guest_id, title, model) VALUES
      ('g1', NULL, 'dup-guest', 'Guest Dup 1', 'gemini'),
      ('g2', NULL, 'dup-guest', 'Guest Dup 2', 'gemini'),
      ('u1', 'user-1', NULL, 'Auth 1', 'gemini'),
      ('u2', 'user-1', NULL, 'Auth 2', 'gemini');
    INSERT INTO messages (id, conversation_id, role, content) VALUES
      ('m1', 'g1', 'user', 'Msg 1'),
      ('m2', 'g2', 'user', 'Msg 2'),
      ('m3', 'u1', 'user', 'Auth Msg');
  `);

  const executor = createSqliteExecutor(mem);

  await assert.rejects(
    () => runMigration003SingleGuestConversation(executor),
    (err) => {
      assert.equal(err.code, 'MIGRATION_003_DUPLICATE_GUEST_CONVERSATIONS');
      assert.ok(err.message.includes('dup-guest (count=2)'));
      return true;
    }
  );

  // Index was NOT created and migration was NOT recorded
  const idxAfterFail = mem
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_conversations_single_guest'")
    .get();
  assert.equal(idxAfterFail, undefined);
  const migAfterFail = mem
    .prepare("SELECT version FROM schema_migrations WHERE version = '003_single_guest_conversation'")
    .get();
  assert.equal(migAfterFail, undefined);

  // Existing conversations and messages remain completely intact
  assert.equal(mem.prepare('SELECT COUNT(*) AS c FROM conversations').get().c, 4);
  assert.equal(mem.prepare('SELECT COUNT(*) AS c FROM messages').get().c, 3);

  // Manually resolve duplicate guest row -> migration now succeeds
  mem.exec("DELETE FROM conversations WHERE id = 'g2'");
  const afterResolve = await runMigration003SingleGuestConversation(executor);
  assert.deepEqual(afterResolve, { applied: true, alreadyApplied: false });

  // Authenticated conversations remain unaffected and multiple auth rows are allowed
  assert.equal(mem.prepare("SELECT COUNT(*) AS c FROM conversations WHERE user_id = 'user-1'").get().c, 2);
  mem.close();
});
