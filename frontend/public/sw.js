// MailFlow Service Worker — handles Web Push and notification clicks.
// Intentionally minimal: no fetch interception, no caching strategy.
// The sole purpose of this SW is push delivery and notification click handling.

self.addEventListener('install', () => {
  // Force this SW to activate immediately, bypassing the waiting phase.
  // Safe here because this SW does no fetch interception or caching — there
  // is no state to hand off from the old version to the new one.
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  // Take control of all existing clients so push events reach this SW version.
  event.waitUntil(self.clients.claim());
});

const MESSAGE_ACTIONS = [
  { action: 'read', title: 'Mark as read' },
  { action: 'archive', title: 'Archive' },
];

const NEW_MAIL_TAG = 'mailflow-new-mail';
const NOTIFICATION_ICON = '/icon-512.png';
const NOTIFICATION_BADGE = '/badge-96.png';
// The messages one card stands for (#865): those it announced, and those of the cards it replaced,
// since a new push replaces the card. Capped, oldest dropped first.
const MAX_PENDING = 50;

function isPendingMessage(m) {
  return !!m && typeof m.id === 'string' && typeof m.folder === 'string';
}

function mergePending(older, newer) {
  const byId = new Map();
  for (const m of [...(older || []), ...(newer || [])]) {
    if (!isPendingMessage(m)) continue;
    byId.delete(m.id);
    byId.set(m.id, { id: m.id, folder: m.folder });
  }
  return [...byId.values()].slice(-MAX_PENDING);
}

function currentNewMailCards() {
  try {
    if (typeof self.registration.getNotifications !== 'function') return Promise.resolve([]);
    return Promise.resolve(self.registration.getNotifications({ tag: NEW_MAIL_TAG })).catch(() => []);
  } catch (_) {
    return Promise.resolve([]);
  }
}

function setBadge(unreadCount) {
  try {
    if (!self.navigator || !('setAppBadge' in self.navigator) || unreadCount == null) return Promise.resolve();
    const p = unreadCount > 0 ? self.navigator.setAppBadge(unreadCount) : self.navigator.clearAppBadge();
    return p && typeof p.then === 'function' ? p.catch(() => {}) : Promise.resolve();
  } catch (_) {
    return Promise.resolve();
  }
}

self.addEventListener('push', (event) => {
  if (!event.data) return;

  let data;
  try {
    data = event.data.json();
  } catch (_) {
    return;
  }

  const {
    title       = 'MailFlow',
    body        = 'New message',
    icon        = '/icon-512.png',
    badge       = '/badge-96.png',
    url         = '/',
    messageId,            // only for a push about one message: enables the action buttons
    unreadCount,          // intentionally no default — undefined means "don't touch badge"
    messages,             // [{ id, folder }] announced, for taking the card down once dealt with
  } = data;

  event.waitUntil(
    Promise.all([
      self.clients.matchAll({ type: 'window', includeUncontrolled: true }),
      currentNewMailCards(),
    ])
      .then(([clients, cards]) => {
        const promises = [];

        // Update the home screen badge (iOS 17.4+, Android Chrome PWA).
        // Only runs when unreadCount is explicitly provided — a missing value
        // means the backend couldn't determine the count and should not clear it.
        // Uses self.navigator — bare `navigator` is not reliably exposed in iOS
        // Safari service worker scope.
        promises.push(setBadge(unreadCount));

        const replaced = cards.flatMap((card) => card.data?.messages || []);
        const pending = mergePending(replaced, messages);

        // iOS/WebKit requires showNotification() to be called for every push event.
        // Skipping it — even when a client is focused — causes WebKit to log a
        // user-visible-notification violation and will eventually revoke push permission.
        // The in-app WebSocket toast still fires independently via the open client.
        promises.push(
          self.registration.showNotification(title, {
            body,
            icon,
            badge,
            data:  { url, messageId, ...(pending.length ? { messages: pending } : {}) },
            // Mark as read / Archive act on the one message the card is about (#689).
            // Browsers that don't support actions (Safari) drop them and show the card as before.
            ...(messageId ? { actions: MESSAGE_ACTIONS } : {}),
            // Replace any existing MailFlow notification so rapid arrivals
            // don't stack unboundedly in the notification center.
            tag:      NEW_MAIL_TAG,
            renotify: true,
          })
        );

        // Tell every open MailFlow tab a push came. The push did not use the tab's socket, so a
        // tab whose socket died without closing (a VPN or proxy dropping an idle stream) learns
        // of the new mail here, and checks its socket (useWebSocket's PUSH_RECEIVED_EVENT).
        for (const client of clients) {
          try { client.postMessage({ type: 'mailflow_push' }); } catch (_) {}
        }

        return Promise.all(promises);
      })
  );
});

// Take down or rewrite the new-mail card once its messages were dealt with (#865): read, archived,
// moved or deleted, here or on another device. The app asks whenever it opens, comes back to the
// foreground, or its unread count moves. A card from before messages were sent is left alone.
function reconcileNewMailCards() {
  return currentNewMailCards().then((cards) => Promise.all(cards.map((card) => {
    const pending = (card.data?.messages || []).filter(isPendingMessage);
    if (!pending.length) return undefined;
    return apiRequest('POST', '/api/mail/messages/still-new', { messages: pending })
      .then((res) => (res.ok ? res.json() : null))
      .then((result) => {
        // Signed out, locked or offline: leave the card as it is.
        if (!result || !Array.isArray(result.messages)) return undefined;
        const badge = setBadge(result.unreadCount);
        const left = result.messages.filter((m) => m && typeof m.id === 'string');
        if (!left.length) {
          card.close();
          return badge;
        }
        if (left.length === pending.length) return badge;
        const folders = new Map(pending.map((m) => [m.id, m.folder]));
        const latest = left[left.length - 1];
        const one = left.length === 1;
        return Promise.all([badge, self.registration.showNotification(latest.fromName || latest.fromEmail || 'New mail', {
          body: one ? (latest.subject || '(no subject)') : `${left.length} new messages`,
          icon: NOTIFICATION_ICON,
          badge: NOTIFICATION_BADGE,
          data: {
            url: `/?m=${latest.id}`,
            ...(one ? { messageId: latest.id } : {}),
            messages: left.map((m) => ({ id: m.id, folder: folders.get(m.id) })).filter(isPendingMessage),
          },
          ...(one ? { actions: MESSAGE_ACTIONS } : {}),
          tag: NEW_MAIL_TAG,
          // Fewer than before is not news: no sound or vibration again.
          renotify: false,
          silent: true,
        })]);
      })
      .catch(() => undefined);
  })));
}

self.addEventListener('message', (event) => {
  if (event.data?.type !== 'mailflow_reconcile_notifications') return;
  // Only MailFlow's own pages: a message from anywhere else is ignored.
  if (event.origin && event.origin !== self.location.origin) return;
  event.waitUntil(reconcileNewMailCards());
});

// Persist a deep-link target in IndexedDB so the page can consume it on focus or
// launch. This is the reliable channel on iOS: postMessage can be missed on a
// focus-with-reload, and iOS ignores the openWindow() URL on a cold launch — but a
// persisted target survives both. Fully guarded so a storage error never rejects
// the waitUntil. (Only reachable when the app is backgrounded — iOS does not fire
// notificationclick at all for a fully-terminated PWA.)
function storePendingDeepLink(url) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    try {
      const open = indexedDB.open('mailflow-nav', 1);
      open.onupgradeneeded = () => { try { open.result.createObjectStore('kv'); } catch (_) {} };
      open.onerror = done;
      open.onblocked = done;
      open.onsuccess = () => {
        try {
          const db = open.result;
          const tx = db.transaction('kv', 'readwrite');
          tx.objectStore('kv').put(url, 'pending_deeplink');
          tx.oncomplete = () => { db.close(); done(); };
          tx.onerror = () => { db.close(); done(); };
          tx.onabort = () => { db.close(); done(); };
        } catch (_) { done(); }
      };
    } catch (_) { done(); }
  });
}

// Open the app, at the deep link when there is one: focus a live client, or open a window.
function openApp(targetUrl) {
  const deepLink = !!targetUrl && targetUrl !== '/';
  return (deepLink ? storePendingDeepLink(targetUrl) : Promise.resolve())
    .then(() => self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
    .then((clients) => {
      const existing = clients.find(
        (c) => new URL(c.url).origin === self.location.origin
      );
      if (existing) {
        // Nudge the live client to consume the persisted deep-link immediately
        // (no reload). Harmless if nothing is listening.
        if (deepLink) existing.postMessage({ type: 'mailflow_deeplink' });
        return existing.focus();
      }
      // Cold/killed: openWindow's URL is honored on Chromium and ignored on iOS,
      // but the persisted target above covers iOS on the next app launch.
      return self.clients.openWindow(targetUrl);
    });
}

function apiRequest(method, path, body) {
  return fetch(path, {
    method,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MailFlow' },
    body: JSON.stringify(body),
  });
}

// Run a notification button without opening the app. Resolves 'done', 'no-archive-folder', or
// 'open' when it could not run here: signed out (401), screen lock (423), offline, or a refusal.
// The app then opens at the message, as a plain tap would.
function runMessageAction(action, messageId) {
  const id = encodeURIComponent(messageId);
  const request = action === 'read'
    ? apiRequest('PATCH', `/api/mail/messages/${id}/read`, { read: true })
    : apiRequest('POST', '/api/mail/messages/bulk-archive', { ids: [messageId] });
  return request
    .then((res) => {
      if (!res.ok) return 'open';
      if (action === 'read') return 'done';
      return res.json().then((result) => {
        if (Array.isArray(result?.archived) && result.archived.includes(messageId)) return 'done';
        if (Array.isArray(result?.noArchiveFolder) && result.noArchiveFolder.length) return 'no-archive-folder';
        return 'open';
      });
    })
    .catch(() => 'open');
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || '/';
  const messageId = event.notification.data?.messageId;

  if (messageId && (event.action === 'read' || event.action === 'archive')) {
    event.waitUntil(runMessageAction(event.action, messageId).then((outcome) => {
      if (outcome === 'done') return undefined;
      if (outcome === 'no-archive-folder') {
        return self.registration.showNotification('Not archived', {
          body: 'This account has no Archive folder. Tap to open the message.',
          icon: NOTIFICATION_ICON,
          badge: NOTIFICATION_BADGE,
          data: { url: targetUrl },
          tag: 'mailflow-action-failed',
        });
      }
      return openApp(targetUrl);
    }));
    return;
  }

  event.waitUntil(openApp(targetUrl));
});
