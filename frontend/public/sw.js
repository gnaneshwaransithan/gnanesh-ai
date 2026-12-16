/* Service Worker for Gnanesh AI Smart Reminders Web Push */

self.addEventListener('push', (event) => {
  let payload = {
    title: 'Gnanesh AI Reminder',
    body: 'You have a scheduled reminder.',
    url: '/',
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      payload = { ...payload, ...parsed };
    } catch {
      payload.body = event.data.text() || payload.body;
    }
  }

  const options = {
    body: payload.body,
    icon: '/gnanesh-icon.jpg',
    badge: '/gnanesh-icon.jpg',
    tag: payload.reminderId
      ? `gnanesh-push-${payload.reminderId}-${payload.dueAt || ''}`
      : 'gnanesh-push-reminder',
    requireInteraction: true,
    data: { url: payload.url || '/' },
  };

  event.waitUntil(self.registration.showNotification(payload.title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification?.data?.url || '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
