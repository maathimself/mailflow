// Asks the service worker to take down or rewrite a new-mail notification whose messages were read,
// archived, moved or deleted (#865). Called when the app opens, comes back to the foreground, or
// its unread count moves; a burst of those (a bulk archive, say) asks once.
export const RECONCILE_DELAY_MS = 1000;

let timer = null;

export function requestNotificationReconcile({ nav = globalThis.navigator, doc = globalThis.document } = {}) {
  const controller = nav?.serviceWorker?.controller;
  if (!controller) return false;
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    // A hidden page is not someone dealing with their mail; the next time it shows will ask.
    if (doc?.visibilityState === 'hidden') return;
    try { controller.postMessage({ type: 'mailflow_reconcile_notifications' }); } catch { /* worker gone */ }
  }, RECONCILE_DELAY_MS);
  return true;
}
