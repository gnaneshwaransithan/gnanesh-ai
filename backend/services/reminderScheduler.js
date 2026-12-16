import db from '../database/db.js';
import {
  getAllDueAndMarkNotified,
  getRetryableDueReminders,
  listPushSubscriptionsForUser,
  normalizeReminderChannels,
  recordReminderDeliveryStatus,
  removePushSubscription,
} from './reminderService.js';
import {
  dispatchEmailReminder,
  dispatchWebPushReminder,
  dispatchWhatsAppReminder,
} from './reminderDispatchService.js';

export const MAX_CROSS_CYCLE_RETRIES = 3;

let schedulerTimer = null;
let cycleInProgress = false;

function shouldSkipChannelOnRetry(prevChannelStatus) {
  if (!prevChannelStatus) return false;
  return prevChannelStatus.status !== 'failed';
}

/**
 * Dispatch enabled channels for a single claimed due reminder and persist delivery status.
 * On retry passes, only channels with status === 'failed' (or missing status from a crash) are retried.
 * Never logs personal phone numbers, email addresses, or tokens.
 */
export async function dispatchReminderChannels(
  item,
  {
    targetOverride = {},
    fallbackEmail = '',
    dbClient = db,
    webpushImpl,
    fetchImpl = fetch,
    retryOnlyFailed = false,
  } = {}
) {
  const channels = normalizeReminderChannels(item.channels);
  const prev = item.deliveryStatus && typeof item.deliveryStatus === 'object' ? item.deliveryStatus : null;
  const emailTo = targetOverride.email || item.notify_email || fallbackEmail || item.account_email || '';
  const phoneTo = targetOverride.phone || item.notify_phone || '';

  const skipPush = retryOnlyFailed && prev && shouldSkipChannelOnRetry(prev.push);
  const skipEmail = retryOnlyFailed && prev && shouldSkipChannelOnRetry(prev.email);
  const skipWhatsapp = retryOnlyFailed && prev && shouldSkipChannelOnRetry(prev.whatsapp);

  const [pushRes, emailRes, waRes] = await Promise.all([
    skipPush
      ? Promise.resolve(prev.push)
      : channels.push
        ? listPushSubscriptionsForUser(item.user_id, dbClient)
            .then((subs) =>
              dispatchWebPushReminder({
                subscriptions: subs,
                title: item.title,
                dueAt: item.due_at,
                timezone: item.timezone,
                reminderId: item.id,
                webpushImpl,
                onExpiredEndpoint: (endpoint) =>
                  removePushSubscription(item.user_id, endpoint, dbClient),
              })
            )
            .catch((e) => ({ sent: false, status: 'failed', provider: 'web-push', reason: e.message }))
        : Promise.resolve({ sent: false, status: 'disabled', provider: 'web-push' }),

    skipEmail
      ? Promise.resolve(prev.email)
      : channels.email
        ? dispatchEmailReminder({
            to: emailTo,
            title: item.title,
            dueAt: item.due_at,
            timezone: item.timezone,
            fetchImpl,
          }).catch((e) => ({ sent: false, status: 'failed', provider: 'resend', reason: e.message }))
        : Promise.resolve({ sent: false, status: 'disabled', provider: 'resend' }),

    skipWhatsapp
      ? Promise.resolve(prev.whatsapp)
      : channels.whatsapp
        ? dispatchWhatsAppReminder({
            to: phoneTo,
            title: item.title,
            dueAt: item.due_at,
            timezone: item.timezone,
            fetchImpl,
          }).catch((e) => ({
            sent: false,
            status: 'failed',
            provider: 'whatsapp-cloud',
            reason: e.message,
          }))
        : Promise.resolve({ sent: false, status: 'disabled', provider: 'whatsapp-cloud' }),
  ]);

  const deliveryStatus = {
    checkedAt: new Date().toISOString(),
    inApp:
      retryOnlyFailed && prev?.inApp
        ? prev.inApp
        : channels.inApp
          ? { sent: true, status: 'queued' }
          : { sent: false, status: 'disabled' },
    push: pushRes,
    email: emailRes,
    whatsapp: waRes,
  };

  await recordReminderDeliveryStatus(
    item.id,
    item.user_id,
    deliveryStatus,
    Number(item.retry_count) || 0,
    dbClient
  );

  return { id: item.id, ...deliveryStatus };
}

export async function runDueReminderCycle({
  nowIso = new Date().toISOString(),
  dbClient = db,
  webpushImpl,
  fetchImpl = fetch,
} = {}) {
  if (cycleInProgress) return { skipped: true, processed: 0, retried: 0 };
  cycleInProgress = true;
  try {
    const due = await getAllDueAndMarkNotified(nowIso, dbClient);
    const results = [];
    for (const item of due) {
      const res = await dispatchReminderChannels(item, { dbClient, webpushImpl, fetchImpl });
      results.push(res);
    }

    const excludeIds = due.map((item) => item.id);
    const retryable = await getRetryableDueReminders(MAX_CROSS_CYCLE_RETRIES, dbClient, excludeIds);
    const retryResults = [];
    for (const item of retryable) {
      const res = await dispatchReminderChannels(item, {
        dbClient,
        webpushImpl,
        fetchImpl,
        retryOnlyFailed: true,
      });
      retryResults.push(res);
    }

    return {
      skipped: false,
      processed: results.length,
      retried: retryResults.length,
      results,
      retryResults,
    };
  } catch (err) {
    console.error('[Reminder Scheduler Error]', err?.message || 'Unknown error');
    return { skipped: false, processed: 0, retried: 0, error: err?.message };
  } finally {
    cycleInProgress = false;
  }
}

export function startReminderScheduler(intervalMs = 30000) {
  if (schedulerTimer) return schedulerTimer;
  schedulerTimer = setInterval(() => {
    runDueReminderCycle().catch(() => {});
  }, intervalMs);
  if (typeof schedulerTimer.unref === 'function') {
    schedulerTimer.unref();
  }
  return schedulerTimer;
}

export function stopReminderScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}
