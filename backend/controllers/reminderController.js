import {
  completeReminder,
  createReminder,
  deleteReminder,
  getDueAndMarkNotified,
  listPushSubscriptionsForUser,
  listReminders,
  parseNaturalReminder,
  removePushSubscription,
  savePushSubscription,
  updateReminder,
} from '../services/reminderService.js';
import {
  getActiveEmailProvider,
  getWebPushConfig,
  isEmailConfigured,
  isWhatsAppConfigured,
} from '../services/reminderDispatchService.js';
import { dispatchReminderChannels } from '../services/reminderScheduler.js';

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
    const {
      title,
      rawInput,
      dueAt,
      timezone,
      recurrence,
      notifyEmail,
      notifyPhone,
      channels,
    } = req.body || {};
    const reminder = await createReminder({
      userId: req.user?.id || 'local-dev-guest',
      title,
      rawInput,
      dueAt,
      timezone,
      recurrence,
      notifyEmail,
      notifyPhone,
      channels,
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
    const userId = req.user?.id || 'local-dev-guest';
    const due = await getDueAndMarkNotified(userId);
    const targets =
      req.body?.targets && typeof req.body.targets === 'object' && !Array.isArray(req.body.targets)
        ? req.body.targets
        : {};
    const delivery = [];
    for (const item of due) {
      // Security: never allow arbitrary third-party email/phone relay overrides via request body.
      // Only honor validated targets matching the stored reminder target or authenticated user's own email.
      const rawOverride = Object.hasOwn(targets, item.id) && targets[item.id] && typeof targets[item.id] === 'object'
        ? targets[item.id]
        : {};
      const safeOverride = {};
      if (typeof rawOverride.email === 'string' && rawOverride.email.trim()) {
        const em = rawOverride.email.trim().toLowerCase();
        const allowedEmails = new Set(
          [req.user?.email, item.notify_email].filter(Boolean).map((x) => String(x).trim().toLowerCase())
        );
        if (allowedEmails.has(em)) safeOverride.email = em;
      }
      if (typeof rawOverride.phone === 'string' && rawOverride.phone.trim()) {
        const ph = rawOverride.phone.trim();
        if (item.notify_phone && ph === String(item.notify_phone).trim()) {
          safeOverride.phone = ph;
        }
      }
      const resItem = await dispatchReminderChannels(item, {
        targetOverride: safeOverride,
        fallbackEmail: req.user?.email || '',
      });
      delivery.push(resItem);
    }
    return res.json({ due, delivery });
  } catch (err) {
    return next(err);
  }
}

export async function getReminderChannelsStatusHandler(req, res, next) {
  try {
    const userId = req.user?.id || 'local-dev-guest';
    const vapid = getWebPushConfig();
    const subs = req.user?.id ? await listPushSubscriptionsForUser(userId) : [];
    return res.json({
      channels: {
        inApp: { configured: true },
        push: {
          configured: vapid.configured,
          publicKey: vapid.configured ? vapid.publicKey : null,
          subscribed: subs.length > 0,
          subscriptionCount: subs.length,
        },
        email: {
          configured: isEmailConfigured(),
          provider: getActiveEmailProvider() || 'unconfigured',
        },
        whatsapp: {
          configured: isWhatsAppConfigured(),
          provider: 'whatsapp-cloud',
        },
      },
    });
  } catch (err) {
    return next(err);
  }
}

export async function subscribePushHandler(req, res, next) {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Authentication required.' });
    const sub = req.body?.subscription || req.body || {};
    const result = await savePushSubscription({
      userId,
      endpoint: sub.endpoint,
      keys: sub.keys,
      userAgent: req.headers['user-agent'] || '',
    });
    return res.status(201).json(result);
  } catch (err) {
    return next(err);
  }
}

export async function unsubscribePushHandler(req, res, next) {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Authentication required.' });
    const endpoint = req.body?.endpoint || '';
    const result = await removePushSubscription(userId, endpoint);
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}
