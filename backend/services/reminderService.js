import crypto from 'node:crypto';
import db from '../database/db.js';

const WEEKDAYS = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

const VALID_RECURRENCES = new Set(['once', 'daily', 'weekly']);

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * Parse natural language reminder requests (in the user's local timezone offset)
 * into editable title, local date/time, UTC ISO dueAt, and recurrence.
 */
export function parseNaturalReminder(rawInput = '', options = {}) {
  const input = String(rawInput || '').replace(/\s+/g, ' ').trim();
  const tzOffsetMinutes = Number.isFinite(Number(options.tzOffsetMinutes))
    ? Number(options.tzOffsetMinutes)
    : 0; // JS getTimezoneOffset(): UTC - local (e.g. -330 for IST)
  const nowUtc = options.now instanceof Date ? options.now : new Date();

  // Compute local wall-clock parts using offset
  const localNow = new Date(nowUtc.getTime() - tzOffsetMinutes * 60000);
  let year = localNow.getUTCFullYear();
  let month = localNow.getUTCMonth();
  let day = localNow.getUTCDate();
  let hours = 9;
  let minutes = 0;
  let recurrence = 'once';

  const lower = input.toLowerCase();

  // Recurrence detection
  if (/\bevery\s+day\b|\bdaily\b/i.test(lower)) {
    recurrence = 'daily';
  } else if (/\bevery\s+week\b|\bweekly\b|\bevery\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i.test(lower)) {
    recurrence = 'weekly';
  }

  // Relative "in N minutes / hours"
  const inMatch = lower.match(/\bin\s+(\d+)\s+(minute|minutes|min|mins|hour|hours|hr|hrs)\b/i);
  if (inMatch) {
    const qty = Number(inMatch[1]);
    const unit = inMatch[2];
    const addMs = unit.startsWith('h') ? qty * 3600000 : qty * 60000;
    const targetUtc = new Date(nowUtc.getTime() + addMs);
    const targetLocal = new Date(targetUtc.getTime() - tzOffsetMinutes * 60000);
    year = targetLocal.getUTCFullYear();
    month = targetLocal.getUTCMonth();
    day = targetLocal.getUTCDate();
    hours = targetLocal.getUTCHours();
    minutes = targetLocal.getUTCMinutes();
  } else {
    // Date detection
    if (/\btomorrow\b/i.test(lower)) {
      const d = new Date(Date.UTC(year, month, day + 1));
      year = d.getUTCFullYear();
      month = d.getUTCMonth();
      day = d.getUTCDate();
    } else {
      const weekdayMatch = lower.match(
        /\b(?:next|this|every)?\s*(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i
      );
      if (weekdayMatch) {
        const targetDow = WEEKDAYS[weekdayMatch[1].toLowerCase()];
        const currentDow = localNow.getUTCDay();
        let delta = (targetDow - currentDow + 7) % 7;
        if (delta === 0 || /\bnext\b/i.test(weekdayMatch[0])) {
          delta = delta === 0 ? 7 : delta;
        }
        const d = new Date(Date.UTC(year, month, day + delta));
        year = d.getUTCFullYear();
        month = d.getUTCMonth();
        day = d.getUTCDate();
      }
    }

    // Time detection (e.g. "at 8 AM", "at 7:30 pm", "at 19:00")
    const timeMatch = lower.match(/\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
    if (timeMatch && (timeMatch[3] || lower.includes('at ') || timeMatch[2] !== undefined)) {
      let h = Number(timeMatch[1]);
      const m = Number(timeMatch[2] || 0);
      const meridiem = (timeMatch[3] || '').toLowerCase();
      if (meridiem === 'pm' && h < 12) h += 12;
      if (meridiem === 'am' && h === 12) h = 0;
      if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
        hours = h;
        minutes = m;
      }
    }
  }

  const localDueWallMs = Date.UTC(year, month, day, hours, minutes, 0, 0);
  const utcDue = new Date(localDueWallMs + tzOffsetMinutes * 60000);

  // Clean title
  let title = input
    .replace(/^remind\s+me\s+/i, '')
    .replace(/\b(today|tomorrow|next\s+\w+|every\s+day|daily|weekly|every\s+\w+)\b/gi, '')
    .replace(/\bin\s+\d+\s+(?:minutes?|mins?|hours?|hrs?)\b/gi, '')
    .replace(/\bat\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b/gi, '')
    .replace(/^(to|about|for)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!title) title = input || 'Reminder';
  title = title.charAt(0).toUpperCase() + title.slice(1);

  return {
    title,
    recurrence,
    localDate: `${year}-${pad2(month + 1)}-${pad2(day)}`,
    localTime: `${pad2(hours)}:${pad2(minutes)}`,
    dueAt: utcDue.toISOString(),
  };
}

export async function listReminders(userId, dbClient = db) {
  const uid = String(userId || 'local-dev-guest');
  const rows = await dbClient.query(
    `SELECT * FROM reminders WHERE user_id = ? ORDER BY due_at ASC`,
    [uid]
  );
  const nowMs = Date.now();
  return (rows || []).map((r) => ({
    ...r,
    isMissed: r.status === 'pending' && new Date(r.due_at).getTime() < nowMs - 60000,
  }));
}

export async function createReminder(
  { userId, title, rawInput = '', dueAt, timezone = 'UTC', recurrence = 'once' },
  dbClient = db
) {
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) {
    const err = new Error('Reminder title is required.');
    err.status = 400;
    throw err;
  }
  const dueDate = new Date(dueAt);
  if (Number.isNaN(dueDate.getTime())) {
    const err = new Error('Valid due date/time is required.');
    err.status = 400;
    throw err;
  }
  const rec = VALID_RECURRENCES.has(recurrence) ? recurrence : 'once';
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const uid = String(userId || 'local-dev-guest');

  await dbClient.execute(
    `INSERT INTO reminders
      (id, user_id, title, raw_input, due_at, timezone, recurrence, status, last_notified_at, completed_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?)`,
    [id, uid, cleanTitle.slice(0, 200), String(rawInput || '').slice(0, 400), dueDate.toISOString(), String(timezone || 'UTC').slice(0, 80), rec, now, now]
  );

  return dbClient.queryOne(`SELECT * FROM reminders WHERE id = ?`, [id]);
}

export async function updateReminder(id, userId, updates = {}, dbClient = db) {
  const uid = String(userId || 'local-dev-guest');
  const existing = await dbClient.queryOne(`SELECT * FROM reminders WHERE id = ? AND user_id = ?`, [
    id,
    uid,
  ]);
  if (!existing) return null;

  const title = updates.title !== undefined ? String(updates.title).trim() : existing.title;
  const dueAt = updates.dueAt !== undefined ? new Date(updates.dueAt).toISOString() : existing.due_at;
  const recurrence =
    updates.recurrence && VALID_RECURRENCES.has(updates.recurrence)
      ? updates.recurrence
      : existing.recurrence;
  const timezone = updates.timezone ? String(updates.timezone).slice(0, 80) : existing.timezone;
  const now = new Date().toISOString();

  await dbClient.execute(
    `UPDATE reminders
     SET title = ?, due_at = ?, recurrence = ?, timezone = ?, last_notified_at = NULL, updated_at = ?
     WHERE id = ? AND user_id = ?`,
    [title.slice(0, 200), dueAt, recurrence, timezone, now, id, uid]
  );

  return dbClient.queryOne(`SELECT * FROM reminders WHERE id = ?`, [id]);
}

export async function completeReminder(id, userId, dbClient = db) {
  const uid = String(userId || 'local-dev-guest');
  const existing = await dbClient.queryOne(`SELECT * FROM reminders WHERE id = ? AND user_id = ?`, [
    id,
    uid,
  ]);
  if (!existing) return null;

  const now = new Date().toISOString();
  if (existing.recurrence === 'daily' || existing.recurrence === 'weekly') {
    const stepMs = existing.recurrence === 'daily' ? 86400000 : 7 * 86400000;
    let nextDueMs = new Date(existing.due_at).getTime() + stepMs;
    const nowMs = Date.now();
    while (nextDueMs <= nowMs) {
      nextDueMs += stepMs;
    }
    await dbClient.execute(
      `UPDATE reminders
       SET due_at = ?, completed_at = ?, last_notified_at = NULL, updated_at = ?
       WHERE id = ? AND user_id = ?`,
      [new Date(nextDueMs).toISOString(), now, now, id, uid]
    );
  } else {
    await dbClient.execute(
      `UPDATE reminders
       SET status = 'completed', completed_at = ?, updated_at = ?
       WHERE id = ? AND user_id = ?`,
      [now, now, id, uid]
    );
  }

  return dbClient.queryOne(`SELECT * FROM reminders WHERE id = ?`, [id]);
}

export async function deleteReminder(id, userId, dbClient = db) {
  const uid = String(userId || 'local-dev-guest');
  const res = await dbClient.execute(`DELETE FROM reminders WHERE id = ? AND user_id = ?`, [id, uid]);
  return { deleted: (res.changes ?? 0) > 0, id };
}

/**
 * Find due pending reminders that have not yet been notified for their current due_at,
 * and mark last_notified_at atomically to prevent duplicate notifications.
 */
export async function getDueAndMarkNotified(userId, nowIso = new Date().toISOString(), dbClient = db) {
  const uid = String(userId || 'local-dev-guest');
  const dueRows = await dbClient.query(
    `SELECT * FROM reminders
     WHERE user_id = ?
       AND status = 'pending'
       AND due_at <= ?
       AND (last_notified_at IS NULL OR last_notified_at < due_at)
     ORDER BY due_at ASC`,
    [uid, nowIso]
  );

  for (const r of dueRows || []) {
    await dbClient.execute(
      `UPDATE reminders SET last_notified_at = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
      [nowIso, nowIso, r.id, uid]
    );
  }

  return dueRows || [];
}
