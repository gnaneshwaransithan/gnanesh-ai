import {
  completeReminder,
  createReminder,
  deleteReminder,
  getDueAndMarkNotified,
  listReminders,
  parseNaturalReminder,
  updateReminder,
} from '../services/reminderService.js';
import {
  dispatchEmailReminder,
  dispatchWhatsAppReminder,
} from '../services/reminderDispatchService.js';

export function parseReminderHandler(req, res) {
  const text = String(req.body?.text || '').trim();
  if (!text) {
    return res.status(400).json({ error: 'Reminder text is required.' });
  }
  const tzOffsetMinutes = req.body?.tzOffsetMinutes;
  const parsed = parseNaturalReminder(text, { tzOffsetMinutes });
  return res.json({ parsed });
}

export async function listRemindersHandler(req, res, next) {
  try {
    const items = await listReminders(req.user?.id || 'local-dev-guest');
    return res.json({ reminders: items });
  } catch (err) {
    return next(err);
  }
}

export async function createReminderHandler(req, res, next) {
  try {
    const { title, rawInput, dueAt, timezone, recurrence } = req.body || {};
    const reminder = await createReminder({
      userId: req.user?.id || 'local-dev-guest',
      title,
      rawInput,
      dueAt,
      timezone,
      recurrence,
    });
    return res.status(201).json({ reminder });
  } catch (err) {
    return next(err);
  }
}

export async function updateReminderHandler(req, res, next) {
  try {
    const updated = await updateReminder(
      req.params.id,
      req.user?.id || 'local-dev-guest',
      req.body || {}
    );
    if (!updated) return res.status(404).json({ error: 'Reminder not found.' });
    return res.json({ reminder: updated });
  } catch (err) {
    return next(err);
  }
}

export async function completeReminderHandler(req, res, next) {
  try {
    const completed = await completeReminder(req.params.id, req.user?.id || 'local-dev-guest');
    if (!completed) return res.status(404).json({ error: 'Reminder not found.' });
    return res.json({ reminder: completed });
  } catch (err) {
    return next(err);
  }
}

export async function deleteReminderHandler(req, res, next) {
  try {
    const resDel = await deleteReminder(req.params.id, req.user?.id || 'local-dev-guest');
    if (!resDel.deleted) return res.status(404).json({ error: 'Reminder not found.' });
    return res.json(resDel);
  } catch (err) {
    return next(err);
  }
}

export async function checkDueRemindersHandler(req, res, next) {
  try {
    const due = await getDueAndMarkNotified(req.user?.id || 'local-dev-guest');
    const targets = req.body?.targets && typeof req.body.targets === 'object' ? req.body.targets : {};
    const delivery = [];
    for (const item of due) {
      const itemTarget = targets[item.id] || {};
      const [waRes, emailRes] = await Promise.all([
        dispatchWhatsAppReminder({
          to: itemTarget.phone || '',
          title: item.title,
          dueAt: item.due_at,
          timezone: item.timezone,
        }).catch((e) => ({ sent: false, provider: 'whatsapp', reason: e.message })),
        dispatchEmailReminder({
          to: itemTarget.email || req.user?.email || '',
          title: item.title,
          dueAt: item.due_at,
          timezone: item.timezone,
        }).catch((e) => ({ sent: false, provider: 'email', reason: e.message })),
      ]);
      delivery.push({ id: item.id, whatsapp: waRes, email: emailRes });
    }
    return res.json({ due, delivery });
  } catch (err) {
    return next(err);
  }
}
