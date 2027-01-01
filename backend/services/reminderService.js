import crypto from 'node:crypto';
import db from '../database/db.js';
import { validateAndResolveUrl } from './webFetchService.js';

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
const REMINDER_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const REMINDER_PHONE_RE = /^\+?[0-9][0-9\s\-()]{6,20}$/;

function validateNotifyEmail(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return null;
  const clean = String(raw).trim().slice(0, 160);
  if (!REMINDER_EMAIL_RE.test(clean)) {
    const err = new Error('Please enter a valid notification email address.');
    err.status = 400;
    throw err;
  }
  return clean;
}

function validateNotifyPhone(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return null;
  const clean = String(raw).trim().slice(0, 40);
  const digits = clean.replace(/\D/g, '');
  if (!REMINDER_PHONE_RE.test(clean) || digits.length < 7 || digits.length > 15) {
    const err = new Error('Please enter a valid notification phone number.');
    err.status = 400;
    throw err;
  }
  return clean;
}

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

function safeParseJson(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function normalizeReminderChannels(channels) {
  const src = channels && typeof channels === 'object' ? channels : {};
  return {
    inApp: src.inApp !== false,
    push: src.push !== false,
    email: src.email !== false,
    whatsapp: Boolean(src.whatsapp),
  };
}

function enrichReminderRow(r, nowMs = Date.now()) {
  if (!r) return null;
  return {
    ...r,
    channels: normalizeReminderChannels(safeParseJson(r.channels_json, null)),
    deliveryStatus: safeParseJson(r.delivery_status_json, null),
    isMissed: r.status === 'pending' && new Date(r.due_at).getTime() < nowMs - 60000,
  };
}

export async function listReminders(userId, dbClient = db) {
  const uid = String(userId || 'local-dev-guest');
  const rows = await dbClient.query(
    `SELECT * FROM reminders WHERE user_id = ? ORDER BY due_at ASC LIMIT 500`,
    [uid]
  );
  const nowMs = Date.now();
  return (rows || []).map((r) => enrichReminderRow(r, nowMs));
}

export async function createReminder(
  {
    userId,
    title,
    rawInput = '',
    dueAt,
    timezone = 'UTC',
    recurrence = 'once',
    notifyEmail = '',
    notifyPhone = '',
    channels = null,
  },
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
  const cleanEmail = validateNotifyEmail(notifyEmail);
  const cleanPhone = validateNotifyPhone(notifyPhone);
  const normChannels = normalizeReminderChannels(channels);

  await dbClient.execute(
    `INSERT INTO reminders
      (id, user_id, title, raw_input, due_at, timezone, recurrence, status, notify_email, notify_phone, channels_json, delivery_status_json, retry_count, last_notified_at, completed_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, NULL, 0, NULL, NULL, ?, ?)`,
    [
      id,
      uid,
      cleanTitle.slice(0, 200),
      String(rawInput || '').slice(0, 400),
      dueDate.toISOString(),
      String(timezone || 'UTC').slice(0, 80),
      rec,
      cleanEmail,
      cleanPhone,
      JSON.stringify(normChannels),
      now,
      now,
    ]
  );

  const created = await dbClient.queryOne(`SELECT * FROM reminders WHERE id = ?`, [id]);
  return enrichReminderRow(created);
}

export async function updateReminder(id, userId, updates = {}, dbClient = db) {
  const uid = String(userId || 'local-dev-guest');
  const existing = await dbClient.queryOne(`SELECT * FROM reminders WHERE id = ? AND user_id = ?`, [
    id,
    uid,
  ]);
  if (!existing) return null;

  const title = updates.title !== undefined ? String(updates.title).trim() : existing.title;
  if (!title) {
    const err = new Error('Reminder title cannot be empty.');
    err.status = 400;
    throw err;
  }
  let dueAt = existing.due_at;
  if (updates.dueAt !== undefined) {
    const parsedDue = new Date(updates.dueAt);
    if (Number.isNaN(parsedDue.getTime())) {
      const err = new Error('Invalid reminder due date.');
      err.status = 400;
      throw err;
    }
    dueAt = parsedDue.toISOString();
  }
  const recurrence =
    updates.recurrence && VALID_RECURRENCES.has(updates.recurrence)
      ? updates.recurrence
      : existing.recurrence;
  const timezone = updates.timezone ? String(updates.timezone).slice(0, 80) : existing.timezone;
  const notifyEmail =
    updates.notifyEmail !== undefined
      ? validateNotifyEmail(updates.notifyEmail)
      : existing.notify_email ?? null;
  const notifyPhone =
    updates.notifyPhone !== undefined
      ? validateNotifyPhone(updates.notifyPhone)
      : existing.notify_phone ?? null;
  const channelsJson =
    updates.channels !== undefined
      ? JSON.stringify(normalizeReminderChannels(updates.channels))
      : existing.channels_json || JSON.stringify(normalizeReminderChannels(null));
  const now = new Date().toISOString();

  await dbClient.execute(
    `UPDATE reminders
     SET title = ?, due_at = ?, recurrence = ?, timezone = ?, notify_email = ?, notify_phone = ?, channels_json = ?, delivery_status_json = NULL, retry_count = 0, last_notified_at = NULL, updated_at = ?
     WHERE id = ? AND user_id = ?`,
    [
      title.slice(0, 200),
      dueAt,
      recurrence,
      timezone,
      notifyEmail,
      notifyPhone,
      channelsJson,
      now,
      id,
      uid,
    ]
  );

  const updated = await dbClient.queryOne(`SELECT * FROM reminders WHERE id = ?`, [id]);
  return enrichReminderRow(updated);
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
       SET due_at = ?, completed_at = ?, last_notified_at = NULL, delivery_status_json = NULL, retry_count = 0, updated_at = ?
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

  const updated = await dbClient.queryOne(`SELECT * FROM reminders WHERE id = ?`, [id]);
  return enrichReminderRow(updated);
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

  const claimed = [];
  for (const r of dueRows || []) {
    const upd = await dbClient.execute(
      `UPDATE reminders SET last_notified_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND (last_notified_at IS NULL OR last_notified_at < due_at)`,
      [nowIso, nowIso, r.id, uid]
    );
    if ((upd?.changes ?? 0) > 0) {
      claimed.push(enrichReminderRow({ ...r, last_notified_at: nowIso }));
    }
  }

  return claimed;
}

/**
 * Find and atomically claim all due pending reminders across all users for the background scheduler.
 */
export async function getAllDueAndMarkNotified(nowIso = new Date().toISOString(), dbClient = db) {
  const dueRows = await dbClient.query(
    `SELECT r.*, u.email AS account_email
     FROM reminders r
     LEFT JOIN users u ON u.id = r.user_id
     WHERE r.status = 'pending'
       AND r.due_at <= ?
       AND (r.last_notified_at IS NULL OR r.last_notified_at < r.due_at)
     ORDER BY r.due_at ASC`,
    [nowIso]
  );

  const claimed = [];
  for (const r of dueRows || []) {
    const upd = await dbClient.execute(
      `UPDATE reminders
       SET last_notified_at = ?, updated_at = ?
       WHERE id = ? AND (last_notified_at IS NULL OR last_notified_at < due_at)`,
      [nowIso, nowIso, r.id]
    );
    if ((upd?.changes ?? 0) > 0) {
      claimed.push({
        ...enrichReminderRow({ ...r, last_notified_at: nowIso }),
        account_email: r.account_email || '',
      });
    }
  }

  return claimed;
}

export async function recordReminderDeliveryStatus(
  id,
  userId,
  deliveryStatus,
  retryCount = 0,
  dbClient = db
) {
  const uid = String(userId || 'local-dev-guest');
  const now = new Date().toISOString();
  await dbClient.execute(
    `UPDATE reminders
     SET delivery_status_json = ?, retry_count = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
    [JSON.stringify(deliveryStatus || {}), Number(retryCount) || 0, now, id, uid]
  );
}

/**
 * Find pending reminders that were already claimed (last_notified_at >= due_at)
 * but either crashed before recording delivery_status_json or have failed channels,
 * and atomically claim one retry attempt up to maxRetries.
 */
export async function getRetryableDueReminders(maxRetries = 3, dbClient = db, excludeIds = []) {
  const excludeSet = new Set(Array.isArray(excludeIds) ? excludeIds : []);
  const rows = await dbClient.query(
    `SELECT r.*, u.email AS account_email
     FROM reminders r
     LEFT JOIN users u ON u.id = r.user_id
     WHERE r.status = 'pending'
       AND r.last_notified_at IS NOT NULL
       AND r.last_notified_at >= r.due_at
       AND COALESCE(r.retry_count, 0) < ?
     ORDER BY r.due_at ASC`,
    [maxRetries]
  );

  const nowIso = new Date().toISOString();
  const claimed = [];
  for (const r of rows || []) {
    if (excludeSet.has(r.id)) continue;
    const parsedStatus = safeParseJson(r.delivery_status_json, null);
    const hasFailedChannel =
      parsedStatus &&
      ['push', 'email', 'whatsapp'].some((ch) => parsedStatus[ch]?.status === 'failed');
    const crashedBeforeStatus = r.delivery_status_json === null || r.delivery_status_json === undefined;

    if (!crashedBeforeStatus && !hasFailedChannel) {
      continue;
    }

    const currentRetry = Number(r.retry_count) || 0;
    const nextRetry = currentRetry + 1;
    const upd = await dbClient.execute(
      `UPDATE reminders
       SET retry_count = ?, updated_at = ?
       WHERE id = ? AND COALESCE(retry_count, 0) = ?`,
      [nextRetry, nowIso, r.id, currentRetry]
    );
    if ((upd?.changes ?? 0) > 0) {
      claimed.push({
        ...enrichReminderRow({ ...r, retry_count: nextRetry }),
        account_email: r.account_email || '',
      });
    }
  }

  return claimed;
}

export async function validatePushEndpoint(rawEndpoint, options = {}) {
  const cleanEndpoint = String(rawEndpoint || '').trim();
  let parsedEndpoint;
  try {
    parsedEndpoint = new URL(cleanEndpoint);
  } catch {
    const err = new Error('Invalid push subscription endpoint URL.');
    err.status = 400;
    throw err;
  }
  if (parsedEndpoint.protocol !== 'https:') {
    const err = new Error('Push subscription endpoint must be a valid public HTTPS push service URL.');
    err.status = 400;
    throw err;
  }
  try {
    return await validateAndResolveUrl(cleanEndpoint, options);
  } catch {
    const err = new Error('Push subscription endpoint must be a valid public HTTPS push service URL.');
    err.status = 400;
    throw err;
  }
}

export async function savePushSubscription(
  { userId, endpoint, keys = {}, userAgent = '' },
  dbClient = db,
  options = {}
) {
  const uid = String(userId || '').trim();
  const cleanEndpoint = String(endpoint || '').trim();
  const p256dh = String(keys?.p256dh || '').trim();
  const auth = String(keys?.auth || '').trim();
  if (!uid || !cleanEndpoint || !p256dh || !auth) {
    const err = new Error('Valid push subscription endpoint and keys are required.');
    err.status = 400;
    throw err;
  }
  await validatePushEndpoint(cleanEndpoint, options);
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  await dbClient.execute(
    `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id, endpoint)
     DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent, updated_at = excluded.updated_at`,
    [id, uid, cleanEndpoint.slice(0, 1000), p256dh, auth, String(userAgent || '').slice(0, 250), now, now]
  );
  return { subscribed: true };
}

export async function removePushSubscription(userId, endpoint, dbClient = db) {
  const uid = String(userId || '').trim();
  const cleanEndpoint = String(endpoint || '').trim();
  if (!uid) return { removed: 0 };
  if (cleanEndpoint) {
    const res = await dbClient.execute(
      `DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?`,
      [uid, cleanEndpoint]
    );
    return { removed: res?.changes ?? 0 };
  }
  const res = await dbClient.execute(`DELETE FROM push_subscriptions WHERE user_id = ?`, [uid]);
  return { removed: res?.changes ?? 0 };
}

export async function listPushSubscriptionsForUser(userId, dbClient = db) {
  const uid = String(userId || '').trim();
  if (!uid) return [];
  return dbClient.query(
    `SELECT id, user_id, endpoint, p256dh, auth, created_at, updated_at
     FROM push_subscriptions
     WHERE user_id = ?`,
    [uid]
  );
}
