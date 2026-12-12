import test from 'node:test';
import assert from 'node:assert/strict';
import {
  completeReminder,
  createReminder,
  deleteReminder,
  getDueAndMarkNotified,
  listReminders,
  parseNaturalReminder,
} from './reminderService.js';

test('parseNaturalReminder parses tomorrow, daily, weekly, and relative reminders', () => {
  const base = new Date('2026-12-12T10:00:00.000Z'); // Saturday
  const r1 = parseNaturalReminder('Remind me tomorrow at 8 AM to call my manager', {
    now: base,
    tzOffsetMinutes: 0,
  });
  assert.equal(r1.localDate, '2026-12-13');
  assert.equal(r1.localTime, '08:00');
  assert.equal(r1.recurrence, 'once');
  assert.match(r1.title, /call my manager/i);

  const r2 = parseNaturalReminder('Remind me every day at 7 PM to exercise', {
    now: base,
    tzOffsetMinutes: 0,
  });
  assert.equal(r2.localTime, '19:00');
  assert.equal(r2.recurrence, 'daily');
  assert.match(r2.title, /exercise/i);

  const r3 = parseNaturalReminder('Remind me next Monday to submit my report', {
    now: base,
    tzOffsetMinutes: 0,
  });
  assert.equal(r3.localDate, '2026-12-14');
  assert.match(r3.title, /submit my report/i);
});

test('reminder CRUD, recurrence advancement, and duplicate notification prevention', async () => {
  const store = [];
  const mockDb = {
    async query(sql, params) {
      if (sql.includes('AND status = \'pending\'')) {
        return store.filter(
          (r) =>
            r.user_id === params[0] &&
            r.status === 'pending' &&
            r.due_at <= params[1] &&
            (!r.last_notified_at || r.last_notified_at < r.due_at)
        );
      }
      return store.filter((r) => r.user_id === params[0]);
    },
    async queryOne(sql, params) {
      if (params.length === 2) {
        return store.find((r) => r.id === params[0] && r.user_id === params[1]) || null;
      }
      return store.find((r) => r.id === params[0]) || null;
    },
    async execute(sql, params) {
      if (sql.startsWith('INSERT INTO reminders')) {
        store.push({
          id: params[0],
          user_id: params[1],
          title: params[2],
          raw_input: params[3],
          due_at: params[4],
          timezone: params[5],
          recurrence: params[6],
          status: 'pending',
          last_notified_at: null,
          completed_at: null,
          created_at: params[7],
          updated_at: params[8],
        });
      } else if (sql.startsWith('UPDATE reminders SET last_notified_at')) {
        const row = store.find((r) => r.id === params[2] && r.user_id === params[3]);
        if (row) {
          row.last_notified_at = params[0];
          row.updated_at = params[1];
        }
      } else if (sql.includes('SET due_at = ?, completed_at = ?')) {
        const row = store.find((r) => r.id === params[3] && r.user_id === params[4]);
        if (row) {
          row.due_at = params[0];
          row.completed_at = params[1];
          row.last_notified_at = null;
          row.updated_at = params[2];
        }
      } else if (sql.includes("SET status = 'completed'")) {
        const row = store.find((r) => r.id === params[2] && r.user_id === params[3]);
        if (row) {
          row.status = 'completed';
          row.completed_at = params[0];
          row.updated_at = params[1];
        }
      } else if (sql.startsWith('DELETE FROM reminders')) {
        const idx = store.findIndex((r) => r.id === params[0] && r.user_id === params[1]);
        if (idx >= 0) {
          store.splice(idx, 1);
          return { changes: 1 };
        }
        return { changes: 0 };
      }
      return { changes: 1 };
    },
  };

  const pastDue = new Date(Date.now() - 120000).toISOString();
  const created = await createReminder(
    {
      userId: 'u-rem-1',
      title: 'Daily Standup',
      dueAt: pastDue,
      timezone: 'Asia/Kolkata',
      recurrence: 'daily',
    },
    mockDb
  );
  assert.equal(created.title, 'Daily Standup');

  const list = await listReminders('u-rem-1', mockDb);
  assert.equal(list.length, 1);
  assert.equal(list[0].isMissed, true);

  // First check-due notifies once; second check-due does NOT duplicate
  const due1 = await getDueAndMarkNotified('u-rem-1', new Date().toISOString(), mockDb);
  assert.equal(due1.length, 1);
  const due2 = await getDueAndMarkNotified('u-rem-1', new Date().toISOString(), mockDb);
  assert.equal(due2.length, 0);

  // Completing daily reminder advances due_at to the future and resets last_notified_at
  const completed = await completeReminder(created.id, 'u-rem-1', mockDb);
  assert.equal(completed.status, 'pending');
  assert.ok(new Date(completed.due_at).getTime() > Date.now());
  assert.equal(completed.last_notified_at, null);

  const del = await deleteReminder(created.id, 'u-rem-1', mockDb);
  assert.equal(del.deleted, true);
});
