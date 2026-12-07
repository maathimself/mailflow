// Why turning on push notifications failed, as a key for Settings to explain. The Enable button
// used to flash and go back with the reason only in the browser console.
//
// stage: where it failed. 'permission' (the browser's prompt was dismissed or blocked),
// 'subscribe' (the browser's push service: pushManager.subscribe or its 30-second timeout),
// 'server' (MailFlow could not store the subscription).
// Brave ships with Google's push service off, so pushManager.subscribe() fails at once with
// "AbortError: Registration failed - push service error" until the user turns on
// brave://settings/privacy > "Use Google services for push messaging" and restarts Brave. Brave's
// user agent is Chrome's, so it is told apart by navigator.brave.
export const PUSH_TIMEOUT_MESSAGE = 'push-service-timeout';

export function isBraveBrowser(nav = globalThis.navigator) {
  return typeof nav?.brave?.isBrave === 'function';
}

export function describePushFailure(err, stage, { brave = false } = {}) {
  const detail = String(err?.message || err?.name || err || '').slice(0, 200);
  if (stage === 'permission') return { kind: 'permission', detail: '' };
  if (stage === 'server') return { kind: 'server', detail };
  if (stage === 'subscribe') {
    if (err?.message === PUSH_TIMEOUT_MESSAGE) return { kind: 'timeout', detail: '' };
    // "Registration failed - permission denied" (Chromium: an AbortError, like Brave's push service
    // error): notifications are blocked for the site after all, by a browser or system setting,
    // which no push service setting changes.
    if (err?.name === 'NotAllowedError' || /permission denied/i.test(err?.message || '')) return { kind: 'permission', detail: '' };
    if (brave) return { kind: 'brave', detail };
    return { kind: 'service', detail };
  }
  return { kind: 'other', detail };
}
