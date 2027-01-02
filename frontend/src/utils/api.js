import { trackUndoable } from './undoableAction.js';
import { orderedRead } from './readOrder.js';

const BASE = '/api';

// Sent on every /api request so the backend CSRF guard accepts it. A cross-site
// form/navigation cannot set a custom header, and a cross-origin fetch that tries
// triggers a CORS preflight the server rejects. Any raw fetch() to /api elsewhere
// in the app must include this same header (see CSRF_HEADER).
export const CSRF_HEADER = 'X-Requested-With';
export const CSRF_VALUE = 'MailFlow';
const messageBodyRequests = new Map();
// Message id: bulk-read requests sent and not yet answered.
const readsSent = new Map();
// Hover prefetches of bodies under way (prefetchMessageBody), by the same keys.
const prefetchRequests = new Map();

// Set while the page is being hidden for good (pagehide): a request sent then is keepalive, so
// the browser completes it after the page is gone. Cleared on pageshow, because keepalive bodies
// share a 64 KB budget that an attachment upload would exceed.
let pageClosing = false;
export function setPageClosing(closing) {
  pageClosing = Boolean(closing);
}

// quiet: a refusal raises no lock or session event (bootPrefetch.js asks before the session is
// confirmed, and its caller asks again the usual way when it was refused).
async function request(method, path, body, extraHeaders, { quiet = false } = {}) {
  const opts = {
    method,
    credentials: 'include',
    headers: { [CSRF_HEADER]: CSRF_VALUE, ...(extraHeaders || {}) },
    ...(pageClosing ? { keepalive: true } : {}),
  };
  if (body) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(BASE + path, opts);
  if (!res.ok) {
    if (res.status === 423 && !quiet) {
      // Server-enforced screen lock (#235) — surface the lock overlay from any call.
      window.dispatchEvent(new CustomEvent('mailflow:locked'));
    }
    if (res.status === 401 && !path.startsWith('/auth/') && !quiet) {
      window.dispatchEvent(new CustomEvent('mailflow:session_expired'));
    }
    const err = await res.json().catch(() => ({ error: 'Request failed' }));
    // The status rides along so a caller can tell a refusal (409) from a failure, and the code
    // (and the server's clock, for a scheduled time it refused) which refusal it was.
    throw Object.assign(new Error(err.error || 'Request failed'), {
      status: res.status,
      ...(typeof err.code === 'string' ? { code: err.code } :
        path === '/webhooks/test' && typeof err.skipped === 'string' ? { code: err.skipped } : {}),
      ...(typeof err.serverNow === 'string' ? { serverNow: err.serverNow } : {}),
      // What a scheduled message is doing when the server refused to change it (sending, sent...).
      ...(typeof err.status === 'string' ? { state: err.status } : {}),
      // A GTD label row that named another message on the server, so nothing was removed (#665).
      ...(err.changed === true ? { changed: true } : {}),
    });
  }
  // No Content (a DELETE): there is no body to read.
  if (res.status === 204) return null;
  return res.json();
}

// purpose is 'compose' (writing assistant), 'summarize' (summaries and AI actions) or 'reply'
// (Reply with AI, which needs both): the server checks it against the admin's switches (#644).
export async function streamAiChat(messages, { purpose, signal, onDelta } = {}) {
  const response = await fetch(`${BASE}/ai/chat`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', [CSRF_HEADER]: CSRF_VALUE },
    body: JSON.stringify({ messages, purpose }),
    signal,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({ error: 'AI request failed' }));
    // The status and code ride along so a caller can tell a refusal from a failure, and which
    // refusal it is: 'ai_user_disabled' or 'ai_feature_disabled', with the switch that is off as
    // feature.
    throw Object.assign(new Error(error.error || 'AI request failed'), { status: response.status, code: error.code, feature: error.feature });
  }
  if (!response.body) throw new Error('AI response body is unavailable');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let fullText = '';
  let completed = false;

  function consumeLine(line) {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') {
      completed = true;
      return;
    }
    try {
      const parsed = JSON.parse(data);
      if (parsed?.error) {
        const message = typeof parsed.error === 'string' ? parsed.error : parsed.error.message;
        throw new Error(message || 'AI request failed');
      }
      const delta = parsed?.choices?.[0]?.delta?.content;
      if (typeof delta === 'string' && delta) {
        fullText += delta;
        onDelta?.(fullText, delta);
      }
    } catch (error) {
      if (error instanceof SyntaxError) return;
      throw error;
    }
  }

  try {
    while (!completed) {
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        consumeLine(line);
        if (completed) break;
      }
    }
    if (!completed && buffer) consumeLine(buffer);
    if (!completed) throw new Error('AI response ended before completion');
    return fullText;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// `original`: inline images as sent, not fitted for reading (backend services/inlineImageFit.js),
// for a forward.
function getMessageBody(id, remoteImages = false, { original = false } = {}) {
  const key = `${id}:${remoteImages ? 'remote' : 'blocked'}${original ? ':original' : ''}`;
  const existing = messageBodyRequests.get(key);
  if (existing) return existing;
  const params = [remoteImages && 'remoteImages=1', original && 'original=1'].filter(Boolean).join('&');
  const load = () => request('GET', `/mail/messages/${id}/body${params ? `?${params}` : ''}`);
  // A click during a hover prefetch of the same body waits for it, and takes the body when it
  // brings one; when the server declined it or it failed, the click fetches as always.
  const prefetching = prefetchRequests.get(key);
  const promise = (prefetching ? prefetching.then(r => r.body ?? load(), load) : load())
    .finally(() => messageBodyRequests.delete(key));
  messageBodyRequests.set(key, promise);
  return promise;
}

// A hover prefetch of a body (#677, utils/hoverPrefetch.js): ?prefetch=1, always with remote
// images blocked by the user's setting. Resolves to { body } with the body, or { body: null, hint }
// when the server declined it (a 204 whose X-Prefetch says why: 'later', 'never' or 'repair');
// rejects with the status when it failed. Joins a view's request for the same
// body already under way.
function prefetchMessageBody(id) {
  const key = `${id}:blocked`;
  const viewing = messageBodyRequests.get(key);
  if (viewing) return viewing.then(body => ({ body }));
  const existing = prefetchRequests.get(key);
  if (existing) return existing;
  const promise = fetch(`${BASE}/mail/messages/${id}/body?prefetch=1`, { credentials: 'include', headers: { [CSRF_HEADER]: CSRF_VALUE } })
    .then(async (res) => {
      if (res.status === 204) return { body: null, hint: res.headers.get('X-Prefetch') || '' };
      if (!res.ok) throw Object.assign(new Error('Prefetch failed'), { status: res.status });
      return { body: await res.json() };
    })
    .finally(() => prefetchRequests.delete(key));
  prefetchRequests.set(key, promise);
  return promise;
}

// Sign-out must not hang here: getRegistration(), not serviceWorker.ready, because ready
// never settles when the worker failed to register; and unsubscribe() is not awaited,
// because it can wait on the push service.
async function endPushSubscription() {
  let sub;
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    sub = await reg?.pushManager?.getSubscription();
  } catch {
    return null;
  }
  sub?.unsubscribe().catch(() => {});
  return sub?.endpoint ?? null;
}

// A request that takes mail out of a folder, or copies it from there: a copy that comes second finds
// nothing to copy. Emptying a folder waits for these (settleUndoables, #954),
// whichever feature sends them.
const moving = (sent) => { trackUndoable(sent); return sent; };

export const api = {
  webhooks: {
    get: () => request('GET', '/webhooks'),
    save: data => request('PUT', '/webhooks', data),
    test: () => request('POST', '/webhooks/test'),
    remove: () => request('DELETE', '/webhooks'),
    getAdmin: () => request('GET', '/webhooks/admin'),
    saveAdmin: data => request('PUT', '/webhooks/admin', data),
  },
  get: (path) => request('GET', path),
  post: (path, body, extraHeaders) => request('POST', path, body, extraHeaders),
  put: (path, body) => request('PUT', path, body),
  patch: (path, body) => request('PATCH', path, body),
  delete: (path) => request('DELETE', path),

  // Auth
  login: (username, password) => request('POST', '/auth/login', { username, password }),
  register: (username, password, inviteToken) => request('POST', '/auth/register', { username, password, inviteToken }),
  // A push subscription outlives the session, so sign-out ends this browser's and names
  // its endpoint for the server to delete.
  logout: async () => {
    const pushEndpoint = await endPushSubscription();
    return request('POST', '/auth/logout', pushEndpoint ? { pushEndpoint } : undefined);
  },
  lock: () => request('POST', '/auth/lock'),
  // The composer open at lock time, kept on the server while locked (GHSA-9gm3-4jrr-28mw).
  putComposeStash: (token, data) => request('PUT', '/auth/compose-stash', { token, data }),
  takeComposeStash: (token) => request('GET', `/auth/compose-stash/${encodeURIComponent(token)}`),
  unlock: async (pin) => {
    // Custom (not request()) so we can read the lockout flag on failure: after too many
    // attempts the server destroys the session and returns { signedOut: true }; route to
    // login via session_expired rather than showing an error.
    const res = await fetch(BASE + '/auth/unlock', {
      method: 'POST', credentials: 'include',
      headers: { [CSRF_HEADER]: CSRF_VALUE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    if (data.signedOut) {
      // A lockout signs out without api.logout(), and the session is already gone, so only
      // the browser's subscription can be ended here. Once it is, the push service answers
      // the next send with 404/410, which prunes the row.
      await endPushSubscription();
      window.dispatchEvent(new CustomEvent('mailflow:session_expired'));
      const e = new Error('signed_out'); e.signedOut = true; throw e;
    }
    throw new Error(data.error || 'Incorrect PIN');
  },
  setLockPin: (pin, currentPin) => request('POST', '/auth/lock-pin', { pin, currentPin }),
  removeLockPin: (currentPin) => request('DELETE', '/auth/lock-pin', { currentPin }),
  me: () => request('GET', '/auth/me'),
  forgotPassword: (email) => request('POST', '/auth/forgot-password', { email }),
  resetPassword: (token, password) => request('POST', '/auth/reset-password', { token, password }),
  getPreferences: (opts) => request('GET', '/auth/preferences', undefined, undefined, opts),
  savePreferences: (prefs) => request('PATCH', '/auth/preferences', prefs),
  // The same write, but issued while the page is going away. keepalive lets the browser
  // finish the request after the document is gone; an ordinary fetch is cancelled and the
  // setting is lost, then overwritten by the older server value on the next load. Bypasses
  // request() deliberately: there is no point parsing a response nobody will see, and the
  // 401/423 events it dispatches cannot be acted on during unload.
  savePreferencesOnExit: (prefs) => fetch(BASE + '/auth/preferences', {
    method: 'PATCH',
    credentials: 'include',
    keepalive: true,
    headers: { 'Content-Type': 'application/json', [CSRF_HEADER]: CSRF_VALUE },
    body: JSON.stringify(prefs),
  }),
  updateProfile: (data) => request('PATCH', '/auth/profile', data),
  // The signed-in user's own password (#816): the current one is required.
  changePassword: (currentPassword, newPassword) => request('POST', '/auth/change-password', { currentPassword, newPassword }),
  uploadAvatar: (avatar) => request('POST', '/auth/avatar', { avatar }),
  deleteAvatar: () => request('DELETE', '/auth/avatar'),
  getRegistrationStatus: () => request('GET', '/auth/registration-status'),
  validateInvite: (token) => request('GET', `/auth/invite/${token}`),

  // Recovery email (profile security)
  getRecoveryEmail: () => request('GET', '/auth/profile/recovery-email'),
  // `confirm` is what the server asked for: { password } or { totpCode } (apiTokenReauth.js).
  updateRecoveryEmail: (email, confirm = {}) => request('PATCH', '/auth/profile/recovery-email', { email, ...confirm }),

  // TOTP / 2FA
  totp: {
    setup: () => request('GET', '/totp/setup'),
    enable: (code, confirm = {}) => request('POST', '/totp/enable', { code, ...confirm }),
    disable: (password) => request('POST', '/totp/disable', { password }),
    cancel: () => request('POST', '/totp/cancel'),
    challenge: (code, rememberDevice) => request('POST', '/auth/2fa/challenge', { code, rememberDevice }),
    // The second step a pending sign-in waits for, after a single sign-on redirect.
    pending: () => request('GET', '/auth/2fa/pending'),
    sendEmailOtp: () => request('POST', '/auth/2fa/send-email-otp'),
    verifyEmailOtp: (code, rememberDevice) => request('POST', '/auth/2fa/verify-email-otp', { code, rememberDevice }),
    enrollmentSetup: () => request('GET', '/auth/2fa/enrollment/setup'),
    enrollmentEnable: (code) => request('POST', '/auth/2fa/enrollment/enable', { code }),
  },

  // Personal API tokens (#617), managed from the browser session. create's response is the only
  // place the new token's secret ever appears.
  apiTokens: {
    list: () => request('GET', '/api-tokens'),
    create: (data) => request('POST', '/api-tokens', data),
    revoke: (id) => request('DELETE', `/api-tokens/${encodeURIComponent(id)}`),
  },

  // Admin
  admin: {
    getUsers: (params) => request('GET', '/admin/users' + (params ? '?' + new URLSearchParams(params) : '')),
    updateUser: (id, data) => request('PATCH', `/admin/users/${id}`, data),
    deleteUser: (id) => request('DELETE', `/admin/users/${id}`),
    disableUserTotp: (id) => request('POST', `/admin/users/${id}/totp/disable`),
    setUserPassword: (id, password) => request('POST', `/admin/users/${id}/password`, { password }),
    // A user added directly, with a username and password, without an invite (#816).
    createUser: (username, password) => request('POST', '/admin/users', { username, password }),
    getUserIdentities: (id) => request('GET', `/admin/users/${id}/identities`),
    unlinkUserIdentity: (id, identityId) => request('DELETE', `/admin/users/${id}/identities/${identityId}`),
    getSettings: () => request('GET', '/admin/settings'),
    updateSettings: (data) => request('PATCH', '/admin/settings', data),
    getBusinessNotice: () => request('GET', '/admin/business-notice'),
    setBusinessNotice: (choice) => request('POST', '/admin/business-notice', { choice }),
    getInvites: (params) => request('GET', '/admin/invites' + (params ? '?' + new URLSearchParams(params) : '')),
    createInvite: (email) => request('POST', '/admin/invites', { email }),
    deleteInvite: (id) => request('DELETE', `/admin/invites/${id}`),
    getSystemEmail: () => request('GET', '/admin/system-email'),
    saveSystemEmail: (data) => request('POST', '/admin/system-email', data),
    testSystemEmail: () => request('POST', '/admin/system-email/test'),
    deleteSystemEmail: () => request('DELETE', '/admin/system-email'),
    getAuthEvents: (params) => request('GET', '/admin/auth-events?' + new URLSearchParams(params)),
    checkBackup: (scope) => request('GET', `/admin/backup/check?scope=${encodeURIComponent(scope)}`),
    backupUrl: (scope) => `${BASE}/admin/backup?scope=${encodeURIComponent(scope)}`,
    // The file streams up and the server streams progress lines back, one JSON object per
    // line, ending with the result. Resolves with that result. An error with `lost` set means
    // the connection ended before the server said how the restore went.
    restoreBackup: async (file, onProgress) => {
      const lost = cause => { const e = new Error(cause?.message || 'Connection lost'); e.lost = true; return e; };
      let res;
      try {
        res = await fetch(`${BASE}/admin/backup/restore`, {
          method: 'POST',
          credentials: 'include',
          headers: { [CSRF_HEADER]: CSRF_VALUE, 'Content-Type': 'application/gzip' },
          body: file,
        });
      } catch (err) {
        throw lost(err);
      }
      if (!res.ok) {
        if (res.status === 423) window.dispatchEvent(new CustomEvent('mailflow:locked'));
        if (res.status === 401) window.dispatchEvent(new CustomEvent('mailflow:session_expired'));
        const err = await res.json().catch(() => ({ error: 'Request failed' }));
        const e = new Error(err.error || 'Request failed'); e.status = res.status; throw e;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (let done = false; !done;) {
        let chunk;
        try {
          chunk = await reader.read();
        } catch (err) {
          throw lost(err);
        }
        done = chunk.done;
        buffer += done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
        let at;
        while ((at = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, at).trim();
          buffer = buffer.slice(at + 1);
          if (!line) continue;
          let entry;
          try {
            entry = JSON.parse(line);
          } catch (err) {
            throw lost(err);
          }
          if (entry.error) throw new Error(entry.error);
          if (entry.ok) return entry;
          if (onProgress) onProgress(entry);
        }
      }
      throw lost();
    },
    oidc: {
      getProviders: () => request('GET', '/admin/oidc'),
      createProvider: (data) => request('POST', '/admin/oidc', data),
      updateProvider: (id, data) => request('PATCH', `/admin/oidc/${id}`, data),
      deleteProvider: (id) => request('DELETE', `/admin/oidc/${id}`),
    },
  },

  // OIDC
  oidc: {
    getProviders: () => request('GET', '/auth/oidc/providers'),
    getIdentities: () => request('GET', '/auth/oidc/identities'),
    unlinkIdentity: (id) => request('DELETE', `/auth/oidc/identities/${id}`),
    // Before linking another identity (#714): the password or totpCode the server asked for, or
    // nothing when a sign-in through single sign-on counts. The link start then takes what it records.
    confirmLink: (data) => request('POST', '/auth/oidc/link-confirm', data),
  },

  // Accounts
  getAccounts: (opts) => request('GET', '/accounts', undefined, undefined, opts),
  addAccount: (data) => request('POST', '/accounts', data),
  updateAccount: (id, data) => request('PUT', `/accounts/${id}`, data),
  reorderAccounts: (ids) => request('PATCH', '/accounts/order', { ids }),
  deleteAccount: (id) => request('DELETE', `/accounts/${id}`),
  // { wait: true } answers with how the attempt went: { connection, code, error }.
  reconnectAccount: (id, { wait = false } = {}) => request('POST', `/accounts/${id}/reconnect${wait ? '?wait=1' : ''}`),
  reindexAccount: (id) => request('POST', `/accounts/${id}/reindex`),
  getFolders: (accountId) => request('GET', `/accounts/${accountId}/folders`),
  getAliases: (accountId) => request('GET', `/accounts/${accountId}/aliases`),
  addAlias: (accountId, data) => request('POST', `/accounts/${accountId}/aliases`, data),
  updateAlias: (accountId, aliasId, data) => request('PUT', `/accounts/${accountId}/aliases/${aliasId}`, data),
  deleteAlias: (accountId, aliasId) => request('DELETE', `/accounts/${accountId}/aliases/${aliasId}`),

  // Mail
  getMessages: (params) => {
    const qs = new URLSearchParams(params).toString();
    return request('GET', `/mail/messages?${qs}`);
  },
  getMessage: (id) => request('GET', `/mail/messages/${id}`),
  // Resolve a deep-link reference (stable Message-ID header, or a legacy UUID) to the
  // current message row — durable across folder moves (#270).
  resolveMessage: (ref, accountId) => {
    const qs = new URLSearchParams({ ref });
    if (accountId) qs.set('accountId', accountId);
    return request('GET', `/mail/resolve-message?${qs}`);
  },
  getMessageBody,
  prefetchMessageBody,
  // Body requests a view made that are under way (hover prefetches are not counted), and a promise
  // for when they have all settled.
  bodyRequestsInFlight: () => messageBodyRequests.size,
  bodyRequestsSettled: () => Promise.allSettled([...messageBodyRequests.values()]),
  // The id rides in the query string, not the path: GitHub's Message-IDs contain slashes, which
  // some reverse proxies reject when encoded in a path (#509).
  getThread: (threadId, folder, unified = false) => {
    const qs = new URLSearchParams({ id: threadId });
    if (folder) qs.set('folder', folder);
    if (unified) qs.set('unified', 'true');
    return request('GET', `/mail/thread?${qs}`);
  },
  // Per message, in the order the user acted (utils/readOrder.js). `since`, from reserveReadIntent,
  // leaves out the messages acted on after it was taken.
  bulkRead: (ids, read, { since } = {}) => orderedRead(ids, async list => {
    for (const id of list) readsSent.set(id, (readsSent.get(id) || 0) + 1);
    let result;
    try {
      result = await request('POST', '/mail/messages/bulk-read', { ids: list, read });
    } finally {
      for (const id of list) readsSent.get(id) > 1 ? readsSent.set(id, readsSent.get(id) - 1) : readsSent.delete(id);
    }
    // A committed change moves rows in a list the server orders by read state (MessageList).
    // An old server that omits `updated` is treated as changed; only an empty list proves it was not.
    if ((!Array.isArray(result?.updated) || result.updated.length) && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mailflow:read-committed'));
    }
    return result;
  }, { since }),
  // Whether a read of this message is awaiting its response, which announces it (useWebSocket).
  readInFlight: (id) => readsSent.has(id),
  bulkStar: (ids, starred) => request('POST', '/mail/messages/bulk-star', { ids, starred }),
  markStarred: (id, starred) => request('PATCH', `/mail/messages/${id}/star`, { starred }),
  markAllRead: (accountId, folder) => request('POST', '/mail/mark-all-read', { accountId, folder }),
  deleteMessage: (id) => moving(request('DELETE', `/mail/messages/${id}`)),
  bulkDelete: (ids) => moving(request('POST', '/mail/messages/bulk-delete', { ids })),
  bulkMove: (ids, folder) => moving(request('POST', '/mail/messages/bulk-move', { ids, folder })),
  copyMessage: (id, folder) => moving(request('POST', `/mail/messages/${encodeURIComponent(id)}/copy`, { folder })),
  bulkArchive: (ids) => moving(request('POST', '/mail/messages/bulk-archive', { ids })),
  getUnreadCounts: () => request('GET', '/mail/unread-counts'),

  // Mailbox cleanup (read-only analysis; actual cleanup reuses bulkDelete above).
  mailboxUsage: (accountId) => request('GET', `/mail/mailbox-usage?accountId=${encodeURIComponent(accountId)}`),
  cleanupPreview: (accountId, fromEmail) =>
    request('GET', `/mail/cleanup-preview?accountId=${encodeURIComponent(accountId)}&fromEmail=${encodeURIComponent(fromEmail)}`),

  // Antispam (v0.1) — manual user feedback.
  // markSpam moves the message to the account's spam/junk folder and
  // records the decision in spam_training_log. markHam moves it back to
  // INBOX. No automatic classification runs here yet.
  markSpam: (id) => moving(request('POST', `/mail/messages/${id}/spam`)),
  markHam:  (id) => moving(request('POST', `/mail/messages/${id}/ham`)),

  getMessageHeaders: (id) => request('GET', `/mail/messages/${id}/headers`),
  getMessageBcc: (id) => request('GET', `/mail/messages/${id}/bcc`),
  // `withIds`: the other messages shown grouped with it, snoozed together (#923).
  snoozeMessage: (id, until, withIds = []) => moving(request('POST', `/mail/messages/${id}/snooze`, withIds.length ? { until, with: withIds } : { until })),
  // The Snoozed view (#269): change when a snoozed message comes back, or bring it back now.
  changeSnooze: (id, until) => request('PATCH', `/mail/messages/${id}/snooze`, { until }),
  unsnoozeMessage: (id) => moving(request('POST', `/mail/messages/${id}/unsnooze`)),

  // Sanitized diagnostics report (server-owned sections; scoped to the user).
  diagnosticsReport: (salt) => request('POST', '/diagnostics/report', { salt }),

  // Integrations
  getIntegrations: () => request('GET', '/integrations'),
  // How the last redirect sign-in ended (kept in the session, not the URL), read once.
  oauthResult: async () => {
    const res = await fetch('/oauth/result', { credentials: 'include' });
    return res.ok ? (await res.json()).result : null;
  },
  getIntegrationsStatus: () => request('GET', '/integrations/status'),
  saveIntegration: (provider, config) => request('POST', `/integrations/${provider}`, config),
  deleteIntegration: (provider) => request('DELETE', `/integrations/${provider}`),
  setMsBuiltinApp: (enabled) => request('PUT', '/integrations/microsoft/builtin-app', { enabled }),
  // accountId signs in again to repair that account: the server then refuses a different
  // address instead of adding a second account (poll status 'wrong_account').
  // kind ('personal' | 'work') picks the app a new account signs in through.
  startMsDeviceFlow: async (accountId, kind) => {
    const res = await fetch('/oauth/microsoft/device', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...(accountId ? { accountId } : {}), ...(kind ? { kind } : {}) }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to start device code flow');
    return data;
  },
  pollMsDeviceFlow: async () => {
    const res = await fetch('/oauth/microsoft/device/poll', { credentials: 'include' });
    return res.json();
  },

  // Sync
  syncNow: (accountId) => request('POST', '/mail/sync', accountId ? { accountId } : {}),
  syncFolder: (accountId, folder) => request('POST', '/mail/sync-folder', { accountId, folder }),
  syncFoldersNow: (accountId) => request('POST', '/mail/sync-folders', accountId ? { accountId } : {}),

  // Folder management
  createFolder: (accountId, name, parentPath) => request('POST', '/mail/folders', { accountId, name, parentPath }),
  deleteFolder: (accountId, path) => request('POST', '/mail/folders/delete', { accountId, path }),
  renameFolder: (accountId, oldPath, newName) => request('POST', '/mail/folders/rename', { accountId, oldPath, newName }),
  emptyFolder: (accountId, path) => request('POST', '/mail/folders/empty', { accountId, path }),

  // Search
  // unreadOnly is the list's Unread filter: the server already reads is:unread in the query.
  search: (q, accountId, { offset = 0, limit, folder, unreadOnly } = {}) => {
    const params = new URLSearchParams({ q: unreadOnly ? `${q} is:unread` : q });
    if (accountId) params.set('accountId', accountId);
    if (limit) params.set('limit', limit);
    if (folder) params.set('folder', folder);
    if (offset) params.set('offset', offset);
    return request('GET', `/search?${params}`);
  },
  suggestContacts: (q) => request('GET', `/search/contacts?q=${encodeURIComponent(q)}`),

  // Contacts
  getContacts:   ({ q, limit, offset, is_auto } = {}) => {
    const p = new URLSearchParams();
    if (q) p.set('q', q);
    if (limit !== undefined) p.set('limit', limit);
    if (offset !== undefined) p.set('offset', offset);
    if (is_auto !== undefined) p.set('is_auto', is_auto);
    const qs = p.toString();
    return request('GET', `/contacts${qs ? '?' + qs : ''}`);
  },
  getContact:    (id)       => request('GET',    `/contacts/${id}`),
  createContact: (data)     => request('POST',   '/contacts', data),
  updateContact: (id, data) => request('PATCH',  `/contacts/${id}`, data),
  deleteContact: (id)       => request('DELETE', `/contacts/${id}`),

  // CardDAV contact sync (Nextcloud etc.)
  carddav: {
    status:     ()     => request('GET',    '/carddav'),
    connect:    (data) => request('POST',   '/carddav/connect', data),
    update:     (data) => request('PATCH',  '/carddav', data),
    sync:       ()     => request('POST',   '/carddav/sync'),
    disconnect: ()     => request('DELETE', '/carddav'),
  },

  // Image whitelist
  addToImageWhitelist: (entry) => request('POST', '/auth/preferences/whitelist-add', entry),

  // Web Push
  getPushVapidKey:  ()           => request('GET',    '/auth/push/vapid-key'),
  pushSubscribe:    (subscription) => request('POST',   '/auth/push/subscribe',    subscription),
  pushUnsubscribe:  (body)       => request('POST',    '/auth/push/unsubscribe',   body),

  // Inbox Rules
  getRules:    ()         => request('GET',    '/rules'),
  createRule:  (data)     => request('POST',   '/rules', data),
  updateRule:  (id, data) => request('PUT',    `/rules/${id}`, data),
  deleteRule:  (id)       => request('DELETE', `/rules/${id}`),
  reorderRules:(ids)      => request('PATCH',  '/rules/reorder', { ids }),
  runRules:    (accountId) => request('POST',  '/rules/run', accountId ? { accountId } : {}),
  // Server filters (#374): the Sieve scripts on an account's mail server, over ManageSieve.
  sieve: {
    status:      (accountId)               => request('GET',    `/sieve/${accountId}`),
    saveSettings:(accountId, host, port, password) => request('PUT', `/sieve/${accountId}/settings`, { host, port, ...(password ? { password } : {}) }),
    getScript:   (accountId, name)         => request('GET',    `/sieve/${accountId}/script?name=${encodeURIComponent(name)}`),
    saveScript:  (accountId, name, content, activate = false) => request('PUT', `/sieve/${accountId}/script`, { name, content, activate }),
    check:       (accountId, content)      => request('POST',   `/sieve/${accountId}/check`, { content }),
    setActive:   (accountId, name)         => request('POST',   `/sieve/${accountId}/active`, { name: name || null }),
    rename:      (accountId, from, to)     => request('POST',   `/sieve/${accountId}/rename`, { from, to }),
    remove:      (accountId, name)         => request('DELETE', `/sieve/${accountId}/script?name=${encodeURIComponent(name)}`),
  },

  // Undo send: a send held on the server for the undo window (backend/src/services/sendHold.js)
  getSendStatus: (id) => request('GET',  `/mail/send/${encodeURIComponent(id)}`),
  cancelSend:    (id) => request('POST', `/mail/send/${encodeURIComponent(id)}/cancel`),

  // Scheduled send (#543): backend/src/routes/scheduled.js
  scheduled: {
    list:    ()                => request('GET',  '/mail/scheduled'),
    get:     (id)              => request('GET',  `/mail/scheduled/${encodeURIComponent(id)}`),
    // How many unsent scheduled messages deleting the account would delete with it.
    count:   (accountId)       => request('GET',  `/mail/scheduled/count?accountId=${encodeURIComponent(accountId)}`),
    create:  (data)            => request('POST', '/mail/scheduled', data),
    update:  (id, data)        => request('PUT',  `/mail/scheduled/${encodeURIComponent(id)}`, data),
    // takeover: edit it here although another window holds it (that one then has lost it).
    hold:    (id, editToken, { takeover = false } = {}) =>
      request('POST', `/mail/scheduled/${encodeURIComponent(id)}/hold`, editToken ? { editToken } : takeover ? { takeover: true } : {}),
    // keepPaused: a message that fell due while open is paused (by the user) instead of going out.
    release: (id, editToken, { keepPaused = false } = {}) =>
      request('POST', `/mail/scheduled/${encodeURIComponent(id)}/release`, { editToken, ...(keepPaused ? { keepPaused: true } : {}) }),
    cancel:  (id)              => request('POST', `/mail/scheduled/${encodeURIComponent(id)}/cancel`),
    // One attachment's content, base64, as the composer holds an upload.
    attachmentBase64: async (id, index) => {
      const res = await fetch(`${BASE}/mail/scheduled/${encodeURIComponent(id)}/attachments/${Number(index)}`, {
        credentials: 'include', headers: { [CSRF_HEADER]: CSRF_VALUE },
      });
      if (!res.ok) {
        // As request() does: a lock or an expired session shows its screen.
        if (res.status === 423) window.dispatchEvent(new CustomEvent('mailflow:locked'));
        if (res.status === 401) window.dispatchEvent(new CustomEvent('mailflow:session_expired'));
        throw Object.assign(new Error('Attachment not found'), { status: res.status });
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return btoa(binary);
    },
    // editToken: send a message this composer holds for editing, in the same request.
    sendNow: (id, confirm, editToken) => request('POST', `/mail/scheduled/${encodeURIComponent(id)}/send-now`,
      { ...(confirm ? { confirm: true } : {}), ...(editToken ? { editToken } : {}) }),
    undoSendNow: (id, undoToken) => request('POST', `/mail/scheduled/${encodeURIComponent(id)}/send-now/undo`, { undoToken }),
    // confirm: the user's yes to the server's question (confirm_uncertain, confirm_restored).
    reschedule: (id, { sendAt, timeZone }, confirm) => request('PATCH', `/mail/scheduled/${encodeURIComponent(id)}`,
      { sendAt, ...(timeZone ? { timeZone } : {}), ...(confirm ? { confirm: true } : {}) }),
    resume:  (id, confirm)     => request('POST', `/mail/scheduled/${encodeURIComponent(id)}/resume`, confirm ? { confirm: true } : {}),
    sendAnyway: (id)           => request('POST', `/mail/scheduled/${encodeURIComponent(id)}/send-anyway`, { confirm: true }),
    markSent: (id)             => request('POST', `/mail/scheduled/${encodeURIComponent(id)}/mark-sent`),
    restore: (id)              => request('POST', `/mail/scheduled/${encodeURIComponent(id)}/restore`),
    remove:  (id)              => request('DELETE', `/mail/scheduled/${encodeURIComponent(id)}`),
    // For a page that is going away: keepalive lets the request outlive it, which a beacon
    // could too, but a beacon cannot carry the CSRF header.
    releaseOnUnload: (id, editToken, { keepPaused = false } = {}) => {
      try {
        fetch(`${BASE}/mail/scheduled/${encodeURIComponent(id)}/release`, {
          method: 'POST', credentials: 'include', keepalive: true,
          headers: { [CSRF_HEADER]: CSRF_VALUE, 'Content-Type': 'application/json' },
          body: JSON.stringify({ editToken, ...(keepPaused ? { keepPaused: true } : {}) }),
        }).catch(() => {});
      } catch { /* the lease lapses on its own */ }
    },
  },

  // Drafts
  getReplyDraftIndicators: (ids, scope = {}) => request('POST', '/mail/reply-drafts/indicators', { ids, ...scope }),
  getReplyDraft: (id, options = {}) => {
    const params = new URLSearchParams(Object.entries(options).filter(([, value]) => value !== undefined));
    return request('GET', `/mail/messages/${encodeURIComponent(id)}/reply-draft?${params}`);
  },
  saveDraft:   (data)              => request('POST',   '/mail/draft', data),
  deleteDraft: (accountId, uid, folder) =>
    request('DELETE', `/mail/draft/${uid}?accountId=${encodeURIComponent(accountId)}&folder=${encodeURIComponent(folder)}`),

  // Block List
  getBlockList:          ()      => request('GET',    '/block-list'),
  addToBlockList:        (email) => request('POST',   '/block-list', { emailAddress: email }),
  removeFromBlockList:   (id)    => request('DELETE', `/block-list/${id}`),

  // AI assistant
  ai: {
    getConfig: () => request('GET', '/admin/ai'),
    saveConfig: (data) => request('PATCH', '/admin/ai', data),
    deleteConfig: () => request('DELETE', '/admin/ai'),
    test: () => request('POST', '/admin/ai/test'),
    status: () => request('GET', '/ai/status'),
    chat: streamAiChat,
    codex: {
      start: () => request('POST', '/admin/ai/codex/device'),
      poll: (flowId) => request('POST', '/admin/ai/codex/device/poll', { flowId }),
      status: () => request('GET', '/admin/ai/codex/status'),
      cancel: (flowId) => request('DELETE', '/admin/ai/codex/device', { flowId }),
      disconnect: () => request('DELETE', '/admin/ai/codex'),
    },
  },

  // Category counts for inbox tab badges
  getCategoryCounts: (params) => {
    const qs = new URLSearchParams(params || {}).toString();
    return request('GET', `/mail/category-counts${qs ? '?' + qs : ''}`);
  },

  // Manual category override for a single message
  setMessageCategory: (id, category) => request('PATCH', `/mail/messages/${id}/category`, { category }),
  // "Always for this sender/domain" (#490): saves a set_category rule and recategorizes that sender's inbox mail.
  setSenderCategory: (messageId, scope, category, name) => request('POST', '/rules/sender-category', { messageId, scope, category, name }),

  // Trigger unsubscribe for a newsletter message
  unsubscribeMessage: (id) => request('POST', `/mail/messages/${id}/unsubscribe`),

  // Email categorization
  categories: {
    getSources: () => request('GET', '/categories/sources'),
    addSource: (data) => request('POST', '/categories/sources', data),
    toggleSource: (id, enabled) => request('PATCH', `/categories/sources/${id}`, { enabled }),
    deleteSource: (id) => request('DELETE', `/categories/sources/${id}`),
    refreshSource: (id) => request('POST', `/categories/sources/${id}/refresh`),
    recategorize: (accountId) => request('POST', `/categories/recategorize/${accountId}`),
    aiClassify: (messageId) => request('POST', `/categories/ai-classify/${messageId}`),
  },

  // GTD — sections feed (rail + tabs) and classify/unclassify (COPY / remove copy)
  getGtdSections: (params) => {
    const p = new URLSearchParams();
    if (params?.accountId) p.set('accountId', params.accountId);
    if (params?.limit != null) p.set('limit', params.limit);
    const qs = p.toString();
    return request('GET', `/gtd/sections${qs ? '?' + qs : ''}`);
  },
  gtdMetadata: (accountId, messageIds) => request('POST', '/gtd/metadata', { accountId, messageIds }),
  gtdClassify: (messageId, state) => moving(request('POST', '/gtd/classify', { messageId, state })),
  gtdUndoClassify: (undoToken) => moving(request('POST', '/gtd/classify/undo', undoToken)),
  gtdUnclassify: (messageId, state) => moving(request('DELETE', '/gtd/classify', { messageId, state })),
  // GTD "done": strip the row's label(s) for these states, mark read, archive the INBOX
  // copy. id is the rail head's row id (its label-folder copy); the server resolves the
  // INBOX copy from the shared Message-ID.
  gtdDone: (id, states) => moving(request('POST', '/gtd/done', { id, states })),
  gtdEnsureFolders: (accountId, folders) => request('POST', '/gtd/folders/ensure', { accountId, folders }),

  // Tags: definitions, and the tags on messages.
  tagDefinitions: () => request('GET', '/tags/definitions'),
  tagCreate: (body) => request('POST', '/tags/definitions', body),
  tagUpdate: (id, patch) => request('PATCH', `/tags/definitions/${id}`, patch),
  tagDelete: (id) => request('DELETE', `/tags/definitions/${id}`),
  tagsForMessages: (ids) => request('GET', `/tags/messages?ids=${ids.join(',')}`),
  tagSet: (messageId, tagId, applied) => request('PUT', `/tags/messages/${messageId}/tags/${tagId}`, { applied }),

  // GTD — Inbox-Zero pet. Import uploads your own pet (pet.json text + a base64 spritesheet)
  // and caches it server-side; meta returns the animation descriptor; the sheet URL is used
  // directly as an <img>/background src (authenticated same-origin, cookies ride along).
  importGtdPet: (payload) => request('POST', '/gtd/pet/import', payload),
  getGtdPetMeta: (slug) => request('GET', `/gtd/pet/${encodeURIComponent(slug)}/meta`),
  gtdPetSheetUrl: (slug) => `${BASE}/gtd/pet/${encodeURIComponent(slug)}/sheet`,

  // Plugins — registered plugins for this build plus the user's per-user activation. Activation is
  // independent of a plugin's own per-account config (e.g. GTD's gtd_enabled).
  plugins: {
    list: () => request('GET', '/plugins'),
    setActivated: (id, activated) => request('PATCH', `/plugins/${encodeURIComponent(id)}`, { activated }),
  },

  // Todoist integration
  todoist: {
    status:       ()       => request('GET',    '/todoist/status'),
    connect:      (token)  => request('POST',   '/todoist/connect', { token }),
    disconnect:   ()       => request('DELETE', '/todoist/disconnect'),
    getProjects:  ()       => request('GET',    '/todoist/projects'),
    getLabels:    ()       => request('GET',    '/todoist/labels'),
    createTask:   (data)   => request('POST',   '/todoist/tasks', data),
  },
};
