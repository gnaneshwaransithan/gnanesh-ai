import https from 'node:https';
import { createRequire } from 'node:module';
import { validatePushEndpoint } from './reminderService.js';

const require = createRequire(import.meta.url);
const webpush = require('web-push');
const nodemailer = require('nodemailer');

let lastVapidSignature = '';

function ensureVapidDetails(webpushImpl, cfg) {
  const sig = `${cfg.subject}|${cfg.publicKey}|${cfg.privateKey}`;
  if (webpushImpl !== webpush || sig !== lastVapidSignature) {
    webpushImpl.setVapidDetails(cfg.subject, cfg.publicKey, cfg.privateKey);
    if (webpushImpl === webpush) {
      lastVapidSignature = sig;
    }
  }
}

function cleanEnv(val) {
  return String(val ?? '')
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .trim();
}

export const DEFAULT_DISPATCH_TIMEOUT_MS = 10000;

function createTimeoutSignal(timeoutMs = DEFAULT_DISPATCH_TIMEOUT_MS) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(timeoutMs), cleanup: () => {} };
  }
  if (typeof AbortController !== 'undefined') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Request timed out')), timeoutMs);
    return { signal: controller.signal, cleanup: () => clearTimeout(timer) };
  }
  return { signal: undefined, cleanup: () => {} };
}

function isTimeoutOrAbort(err) {
  const name = String(err?.name || '');
  return name === 'TimeoutError' || name === 'AbortError';
}

export function getWebPushConfig() {
  const publicKey = cleanEnv(process.env.VAPID_PUBLIC_KEY);
  const privateKey = cleanEnv(process.env.VAPID_PRIVATE_KEY);
  const subject = cleanEnv(process.env.VAPID_SUBJECT) || 'mailto:support@gnanesh-ai.local';
  return {
    configured: Boolean(publicKey && privateKey),
    publicKey: publicKey || null,
    privateKey: privateKey || null,
    subject,
  };
}

/**
 * Read SMTP configuration from environment variables.
 * SMTP_PASS is read only from process.env and must never be logged or returned.
 */
export function getSmtpConfig() {
  const host = cleanEnv(process.env.SMTP_HOST);
  const portRaw = cleanEnv(process.env.SMTP_PORT);
  const port = Number(portRaw) || 465;
  const secureRaw = cleanEnv(process.env.SMTP_SECURE).toLowerCase();
  const secure = secureRaw ? secureRaw === 'true' : port === 465;
  const user = cleanEnv(process.env.SMTP_USER);
  const pass = cleanEnv(process.env.SMTP_PASS);
  return {
    configured: Boolean(host && user && pass),
    host,
    port,
    secure,
    user,
    pass,
  };
}

/**
 * Email provider precedence:
 * 1. smtp (SMTP_HOST + SMTP_USER + SMTP_PASS)
 * 2. resend (RESEND_API_KEY)
 * 3. webhook (EMAIL_WEBHOOK_URL)
 */
export function getActiveEmailProvider() {
  if (getSmtpConfig().configured) return 'smtp';
  if (cleanEnv(process.env.RESEND_API_KEY)) return 'resend';
  if (cleanEnv(process.env.EMAIL_WEBHOOK_URL)) return 'webhook';
  return null;
}

export function isEmailConfigured() {
  return Boolean(getActiveEmailProvider());
}

export function isWhatsAppConfigured() {
  const token = cleanEnv(process.env.WHATSAPP_TOKEN);
  const phoneId = cleanEnv(process.env.WHATSAPP_PHONE_NUMBER_ID);
  const templateName = cleanEnv(process.env.WHATSAPP_TEMPLATE_NAME);
  const allowFreeformTest = cleanEnv(process.env.WHATSAPP_ALLOW_FREEFORM_TEST) === 'true';
  return Boolean(token && phoneId && (templateName || allowFreeformTest));
}

export async function dispatchWebPushReminder({
  subscriptions = [],
  title,
  dueAt,
  timezone,
  reminderId,
  webpushImpl = webpush,
  dnsLookup = undefined,
  onExpiredEndpoint = null,
}) {
  const cfg = getWebPushConfig();
  if (!cfg.configured) {
    return {
      sent: false,
      status: 'unconfigured',
      provider: 'web-push',
      reason: 'Web Push VAPID keys are not configured on the server.',
    };
  }
  if (!Array.isArray(subscriptions) || subscriptions.length === 0) {
    return {
      sent: false,
      status: 'no_subscription',
      provider: 'web-push',
      reason: 'No active browser push subscription for this account.',
    };
  }

  ensureVapidDetails(webpushImpl, cfg);
  const timeStr = dueAt ? new Date(dueAt).toLocaleString() : 'Now';
  const payload = JSON.stringify({
    title: 'Gnanesh AI Reminder',
    body: `${title} (${timeStr}${timezone ? ` • ${timezone}` : ''})`,
    reminderId,
    dueAt,
    url: '/',
  });

  let delivered = 0;
  let lastReason = '';
  for (const sub of subscriptions) {
    let pinnedAgent = null;
    try {
      // Re-validate HTTPS, DNS resolution, and all resolved IPs immediately before dispatch
      const { pinnedIp } = await validatePushEndpoint(
        sub.endpoint,
        dnsLookup ? { dnsLookup } : undefined
      );
      pinnedAgent = new https.Agent({
        keepAlive: false,
        lookup: (_hostname, opts, cb) => {
          if (opts && opts.all) {
            cb(null, [{ address: pinnedIp.address, family: pinnedIp.family }]);
          } else {
            cb(null, pinnedIp.address, pinnedIp.family);
          }
        },
      });
      await webpushImpl.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth },
        },
        payload,
        { agent: pinnedAgent, timeout: DEFAULT_DISPATCH_TIMEOUT_MS }
      );
      delivered += 1;
    } catch (err) {
      const code = Number(err?.statusCode || err?.status || 0);
      lastReason = err?.message || `HTTP ${code || 'error'}`;
      if ((code === 404 || code === 410) && typeof onExpiredEndpoint === 'function') {
        await Promise.resolve(onExpiredEndpoint(sub.endpoint)).catch(() => {});
      }
    } finally {
      pinnedAgent?.destroy?.();
    }
  }

  if (delivered > 0) {
    return { sent: true, status: 'sent', provider: 'web-push', delivered };
  }
  return {
    sent: false,
    status: 'failed',
    provider: 'web-push',
    reason: lastReason || 'Push delivery failed.',
  };
}

/**
 * Meta WhatsApp Cloud API dispatcher.
 * Only sends when free-tier eligible configuration (approved template or explicit test mode) is present.
 */
export async function dispatchWhatsAppReminder({
  to,
  title,
  dueAt,
  timezone,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_DISPATCH_TIMEOUT_MS,
}) {
  const recipient = String(to || cleanEnv(process.env.WHATSAPP_DEFAULT_TO) || '').trim();
  const waToken = cleanEnv(process.env.WHATSAPP_TOKEN);
  const waPhoneId = cleanEnv(process.env.WHATSAPP_PHONE_NUMBER_ID);
  const templateName = cleanEnv(process.env.WHATSAPP_TEMPLATE_NAME);
  const templateLang = cleanEnv(process.env.WHATSAPP_TEMPLATE_LANG) || 'en_US';
  const allowFreeformTest = cleanEnv(process.env.WHATSAPP_ALLOW_FREEFORM_TEST) === 'true';

  if (!waToken || !waPhoneId) {
    return {
      sent: false,
      status: 'unconfigured',
      provider: 'whatsapp-cloud',
      reason: 'WhatsApp Cloud API credentials are not configured.',
    };
  }
  if (!templateName && !allowFreeformTest) {
    return {
      sent: false,
      status: 'disabled',
      provider: 'whatsapp-cloud',
      reason: 'Approved WhatsApp template (WHATSAPP_TEMPLATE_NAME) is required for outbound reminders.',
    };
  }
  if (!recipient) {
    return {
      sent: false,
      status: 'no_recipient',
      provider: 'whatsapp-cloud',
      reason: 'No recipient phone number provided.',
    };
  }

  const cleanPhone = recipient.replace(/[^\d]/g, '');
  if (cleanPhone.length < 8) {
    return {
      sent: false,
      status: 'invalid_recipient',
      provider: 'whatsapp-cloud',
      reason: 'Invalid recipient phone number.',
    };
  }

  const timeStr = dueAt ? new Date(dueAt).toLocaleString() : 'Now';
  const payload = templateName
    ? {
        messaging_product: 'whatsapp',
        to: cleanPhone,
        type: 'template',
        template: {
          name: templateName,
          language: { code: templateLang },
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: String(title || 'Reminder').slice(0, 120) },
                { type: 'text', text: `${timeStr}${timezone ? ` (${timezone})` : ''}` },
              ],
            },
          ],
        },
      }
    : {
        messaging_product: 'whatsapp',
        to: cleanPhone,
        type: 'text',
        text: {
          body: `Gnanesh AI Reminder: ${title}\nScheduled: ${timeStr}${timezone ? ` (${timezone})` : ''}`,
        },
      };

  const { signal, cleanup } = createTimeoutSignal(timeoutMs);
  let res;
  try {
    res = await fetchImpl(
      `https://graph.facebook.com/v20.0/${encodeURIComponent(waPhoneId)}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${waToken}`,
          'Content-Type': 'application/json',
        },
        ...(signal ? { signal } : {}),
        body: JSON.stringify(payload),
      }
    );
  } catch (err) {
    return {
      sent: false,
      status: 'failed',
      provider: 'whatsapp-cloud',
      reason: isTimeoutOrAbort(err)
        ? `Request timed out after ${timeoutMs}ms`
        : err?.message || 'Network error',
    };
  } finally {
    cleanup();
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const status = res.status === 429 ? 'rate_limited' : 'failed';
    return {
      sent: false,
      status,
      provider: 'whatsapp-cloud',
      reason: `HTTP ${res.status}: ${errText.slice(0, 120)}`,
    };
  }
  return { sent: true, status: 'sent', provider: 'whatsapp-cloud' };
}

/**
 * Email reminder dispatcher.
 * Provider precedence:
 * 1. SMTP (SMTP_HOST + SMTP_USER + SMTP_PASS) — e.g. Gmail SMTP with App Password
 * 2. Resend free-tier API (RESEND_API_KEY) with transient retry (max 2 retries on 5xx/network)
 * 3. Generic email webhook (EMAIL_WEBHOOK_URL)
 */
export async function dispatchEmailReminder({
  to,
  title,
  dueAt,
  timezone,
  fetchImpl = fetch,
  smtpTransportImpl = null,
  maxRetries = 2,
  retryDelayMs = 300,
  timeoutMs = DEFAULT_DISPATCH_TIMEOUT_MS,
}) {
  const recipient = String(to || cleanEnv(process.env.EMAIL_DEFAULT_TO) || '').trim();
  const smtpCfg = getSmtpConfig();
  const resendKey = cleanEnv(process.env.RESEND_API_KEY);
  const emailFrom = cleanEnv(process.env.EMAIL_FROM);
  const webhookUrl = cleanEnv(process.env.EMAIL_WEBHOOK_URL);
  const activeProvider = getActiveEmailProvider();

  if (!activeProvider) {
    return {
      sent: false,
      status: 'unconfigured',
      provider: 'smtp',
      reason: 'Email provider (SMTP or RESEND_API_KEY) is not configured.',
    };
  }
  if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(recipient)) {
    return {
      sent: false,
      status: 'no_recipient',
      provider: activeProvider,
      reason: 'No valid recipient email address provided.',
    };
  }

  const timeStr = dueAt ? new Date(dueAt).toLocaleString() : 'Now';
  const subject = `Gnanesh AI Reminder: ${title}`;
  const textBody = `Reminder: ${title}\nScheduled: ${timeStr}${timezone ? ` (${timezone})` : ''}`;

  if (activeProvider === 'smtp') {
    const ownsTransporter = !smtpTransportImpl;
    const transporter =
      smtpTransportImpl ||
      nodemailer.createTransport({
        host: smtpCfg.host,
        port: smtpCfg.port,
        secure: smtpCfg.secure,
        auth: {
          user: smtpCfg.user,
          pass: smtpCfg.pass,
        },
        connectionTimeout: timeoutMs,
        greetingTimeout: timeoutMs,
        socketTimeout: timeoutMs,
      });

    let timerId = null;
    try {
      const sendPromise = transporter.sendMail({
        from: emailFrom || smtpCfg.user,
        to: recipient,
        subject,
        text: textBody,
      });
      const timeoutPromise = new Promise((_, reject) => {
        timerId = setTimeout(() => {
          const err = new Error(`Request timed out after ${timeoutMs}ms`);
          err.name = 'TimeoutError';
          reject(err);
        }, timeoutMs);
      });
      await Promise.race([sendPromise, timeoutPromise]);
      return { sent: true, status: 'sent', provider: 'smtp' };
    } catch (err) {
      const rawMsg = String(err?.message || 'SMTP delivery failed');
      const safeReason = smtpCfg.pass ? rawMsg.split(smtpCfg.pass).join('[REDACTED]') : rawMsg;
      const isTimeout = isTimeoutOrAbort(err) || /timed out/i.test(safeReason);
      return {
        sent: false,
        status: 'failed',
        provider: 'smtp',
        reason: isTimeout
          ? `Request timed out after ${timeoutMs}ms`
          : safeReason.slice(0, 180),
      };
    } finally {
      if (timerId) clearTimeout(timerId);
      if (ownsTransporter && typeof transporter.close === 'function') {
        try {
          transporter.close();
        } catch {
          // ignore close errors
        }
      }
    }
  }

  const resendFrom = emailFrom || 'reminders@gnanesh-ai.local';

  if (resendKey) {
    let attempts = 0;
    while (attempts <= maxRetries) {
      attempts += 1;
      const { signal, cleanup } = createTimeoutSignal(timeoutMs);
      try {
        const res = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${resendKey}`,
            'Content-Type': 'application/json',
          },
          ...(signal ? { signal } : {}),
          body: JSON.stringify({
            from: resendFrom,
            to: [recipient],
            subject,
            text: textBody,
          }),
        });
        if (res.ok) {
          return { sent: true, status: 'sent', provider: 'resend', attempts };
        }
        const errText = await res.text().catch(() => '');
        if (res.status === 429) {
          return {
            sent: false,
            status: 'rate_limited',
            provider: 'resend',
            attempts,
            reason: 'Resend free-tier limit reached. Delivery paused without paid billing.',
          };
        }
        if (res.status < 500 || attempts > maxRetries) {
          return {
            sent: false,
            status: 'failed',
            provider: 'resend',
            attempts,
            reason: `HTTP ${res.status}: ${errText.slice(0, 120)}`,
          };
        }
      } catch (err) {
        if (attempts > maxRetries) {
          return {
            sent: false,
            status: 'failed',
            provider: 'resend',
            attempts,
            reason: isTimeoutOrAbort(err)
              ? `Request timed out after ${timeoutMs}ms`
              : err?.message || 'Network error',
          };
        }
      } finally {
        cleanup();
      }
      if (retryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }
  }

  const { signal, cleanup } = createTimeoutSignal(timeoutMs);
  try {
    const res = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      ...(signal ? { signal } : {}),
      body: JSON.stringify({ to: recipient, subject, text: textBody, title, dueAt, timezone }),
    });
    return {
      sent: res.ok,
      status: res.ok ? 'sent' : 'failed',
      provider: 'webhook',
      ...(res.ok ? {} : { reason: `HTTP ${res.status}` }),
    };
  } catch (err) {
    return {
      sent: false,
      status: 'failed',
      provider: 'webhook',
      reason: isTimeoutOrAbort(err)
        ? `Request timed out after ${timeoutMs}ms`
        : err?.message || 'Network error',
    };
  } finally {
    cleanup();
  }
}
