/**
 * Optional server-side WhatsApp and Email reminder dispatchers.
 * Uses environment variables when configured; never fabricates delivery.
 */

export async function dispatchWhatsAppReminder({ to, title, dueAt, timezone }) {
  const recipient = String(to || process.env.WHATSAPP_DEFAULT_TO || '').trim();
  const waToken = String(process.env.WHATSAPP_TOKEN || '').trim();
  const waPhoneId = String(process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();

  if (waToken && waPhoneId && recipient) {
    const cleanPhone = recipient.replace(/[^\d]/g, '');
    const timeStr = dueAt ? new Date(dueAt).toLocaleString() : 'Now';
    const bodyText = `Gnanesh AI Reminder: ${title}\nScheduled: ${timeStr}${timezone ? ` (${timezone})` : ''}`;

    const res = await fetch(
      `https://graph.facebook.com/v20.0/${encodeURIComponent(waPhoneId)}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${waToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: cleanPhone,
          type: 'text',
          text: { body: bodyText },
        }),
      }
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { sent: false, provider: 'whatsapp-cloud', reason: `HTTP ${res.status}: ${errText.slice(0, 120)}` };
    }
    return { sent: true, provider: 'whatsapp-cloud' };
  }

  return {
    sent: false,
    provider: 'whatsapp',
    reason: 'WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID / WHATSAPP_DEFAULT_TO not configured.',
  };
}

export async function dispatchEmailReminder({ to, title, dueAt, timezone }) {
  const recipient = String(to || process.env.EMAIL_DEFAULT_TO || '').trim();
  const resendKey = String(process.env.RESEND_API_KEY || '').trim();
  const emailFrom = String(process.env.EMAIL_FROM || 'reminders@gnanesh-ai.local').trim();
  const webhookUrl = String(process.env.EMAIL_WEBHOOK_URL || '').trim();

  const timeStr = dueAt ? new Date(dueAt).toLocaleString() : 'Now';
  const subject = `Gnanesh AI Reminder: ${title}`;
  const textBody = `Reminder: ${title}\nScheduled: ${timeStr}${timezone ? ` (${timezone})` : ''}`;

  if (resendKey && recipient) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: emailFrom,
        to: [recipient],
        subject,
        text: textBody,
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { sent: false, provider: 'resend', reason: `HTTP ${res.status}: ${errText.slice(0, 120)}` };
    }
    return { sent: true, provider: 'resend' };
  }

  if (webhookUrl && recipient) {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: recipient, subject, text: textBody, title, dueAt, timezone }),
    });
    return { sent: res.ok, provider: 'webhook', ...(res.ok ? {} : { reason: `HTTP ${res.status}` }) };
  }

  return {
    sent: false,
    provider: 'email',
    reason: 'RESEND_API_KEY (or EMAIL_WEBHOOK_URL) not configured.',
  };
}
