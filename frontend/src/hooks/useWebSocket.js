import { useEffect, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '../store/index.js';
import { api } from '../utils/api.js';
import { installCapacitorNativeBridge } from '../utils/capacitorNativeBridge.js';
import { playNotificationSound } from '../utils/notificationSounds.js';
import { accountAffectsUnifiedInbox } from '../utils/unifiedInbox.js';
import { dispatchPluginWsMessage, dispatchPluginReconnect } from '../plugins/events.js';
import { recordDiagEvent } from '../utils/diagEvents.js';
import { scheduledFeed } from '../utils/scheduledFeed.js';
import { SOCKET_CAUGHT_UP_EVENT } from '../utils/resumeRefresh.js';
import { invalidateTags, refreshAllTags, bumpTagDefinitions } from '../tags/tagStore.js';
import { effectiveListOrder } from '../utils/listSort.js';
import { STARRED_VIEW, aggregateTargets } from '../utils/mailboxScope.js';

function _applyServerCounts(counts) {
  useStore.getState().setUnreadCounts(counts);
}

async function _forwardNativeNewMailNotification(notification) {
  await installCapacitorNativeBridge();
  window.mailflowNative?.notifications?.showNewMail?.({
    title: notification.title,
    body: notification.body,
    count: notification.count,
    accountId: notification.accountId,
    folder: notification.folder,
    messageId: notification.messageId,
    message: notification.message,
  }).catch(() => {});
}

// Auth-related close codes that should not trigger reconnect
const NO_RECONNECT_CODES = new Set([4001, 4003]);

// Module-level timer for debouncing backfill_progress refreshes
let backfillRefreshTimer = null;
// Debounce the unread-count refetch triggered by cross-device flag updates.
let flagCountRefreshTimer = null;
const BACKOFF_BASE = 1000;
const BACKOFF_MAX = 30000;
// How long a socket must stay open before the backoff starts over. One the server accepts and then
// closes at once (an address other than APP_URL is refused, 1008) otherwise reset it on every open
// and was retried every second or two, each retry refetching the message list.
const STABLE_MS = 10000;
// How long a socket that still says OPEN has to answer a ping when the tab comes back. A
// connection that died while the device slept leaves the socket OPEN with no close to come.
const PROBE_MS = 8000;
// A push reached this browser: MailApp dispatches it when the service worker says so.
export const PUSH_RECEIVED_EVENT = 'mailflow:push_received';

export function useWebSocket() {
  const { t } = useTranslation();
  const wsRef = useRef(null);
  const reconnectTimer = useRef(null);
  const mountedRef = useRef(true);
  const reconnectAttempt = useRef(0);
  // True once the socket has connected at least once. Distinguishes the initial
  // page-load connect (message list is freshly fetched anyway) from any later
  // reconnect — backoff OR a wake/visibility revive — which must run the catch-up
  // so mail that arrived while the socket was down shows without a manual refresh.
  // reconnectAttempt can't be used for this: revive() resets it to 0 before
  // reconnecting, which made a wake-triggered reconnect look like a first connect.
  const hasConnectedBefore = useRef(false);
  const { addNotification, updateAccount, setFolders, setBackfillProgress } = useStore();

  const connect = useCallback(() => {
    // Clean up any existing socket before opening a new one — prevents duplicate
    // connections if connect() is called while a previous socket is still open.
    if (wsRef.current && wsRef.current.readyState !== WebSocket.CLOSED) {
      wsRef.current.onclose = null;  // prevent old socket's close from scheduling another reconnect
      wsRef.current.onmessage = null;
      clearInterval(wsRef.current._pingInterval);
      clearTimeout(wsRef.current._stableTimer);
      clearTimeout(wsRef.current._probeTimer);
      wsRef.current.close();
    }
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${window.location.host}/ws`);

    ws.onopen = () => {
      const wasReconnect = hasConnectedBefore.current;
      hasConnectedBefore.current = true;
      ws._stableTimer = setTimeout(() => { reconnectAttempt.current = 0; }, STABLE_MS);
      ws._lastActivity = Date.now();
      // Ping every 30s. If no message (including the server's pong) has arrived in ~2.5 intervals,
      // the socket is half-open — common after sleep/network blips, where onclose never fires and
      // the tab silently stops receiving updates. Replace it now: close() on a dead connection
      // waits on a closing handshake that never completes, so its onclose may never come either.
      const pingInterval = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - (ws._lastActivity || 0) > 75000) {
          clearTimeout(reconnectTimer.current);
          connect();
          return;
        }
        ws.send(JSON.stringify({ type: 'ping' }));
      }, 30000);
      ws._pingInterval = pingInterval;
      // On reconnect, catch up on any messages that arrived during the outage
      if (wasReconnect) {
        recordDiagEvent({ category: 'ws', type: 'reconnect' });
        window.dispatchEvent(new CustomEvent('mailflow:refresh'));
        api.getUnreadCounts().then(counts => {
          useStore.getState().setUnreadCounts(counts);
          // The counts stand for the whole catch-up, as they do for a resume resync: once they
          // are in, a resume resync still being retried is settled. Not before, or a failed
          // catch-up would cancel the retry and leave the list stale.
          window.dispatchEvent(new CustomEvent(SOCKET_CAUGHT_UP_EVENT));
        }).catch(() => {});
        // A plugin's rail/derived data can drift during the outage — events fired while the socket
        // was down are lost, not buffered. Let each activated plugin resync (GTD refetches its
        // sections). Core stays plugin-agnostic.
        dispatchPluginReconnect();
        // Scheduled messages that changed during the outage (#543): their list, once it is loaded.
        if (useStore.getState().scheduledList) scheduledFeed.changed();
      }
    };

    ws.onmessage = (event) => {
      ws._lastActivity = Date.now(); // any inbound frame (incl. pong) proves the socket is alive
      try {
        const data = JSON.parse(event.data);
        handleMessage(data);
      } catch (err) { console.error('WS message error:', err); }
    };

    ws.onclose = (event) => {
      clearInterval(ws._pingInterval);
      clearTimeout(ws._stableTimer);
      if (!mountedRef.current || NO_RECONNECT_CODES.has(event.code)) return;
      const attempt = reconnectAttempt.current;
      const delay = Math.min(BACKOFF_BASE * 2 ** attempt, BACKOFF_MAX);
      const jitter = Math.random() * 0.3 * delay;
      reconnectAttempt.current = attempt + 1;
      reconnectTimer.current = setTimeout(connect, delay + jitter);
    };

    ws.onerror = () => ws.close();
    wsRef.current = ws;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleMessage = useCallback((data) => {
    switch (data.type) {
      case 'new_messages': {
        // Blip the sync icon — a real change just synced in, so show background activity
        // even though we no longer broadcast sync_complete on every (mostly-idle) tick.
        window.dispatchEvent(new CustomEvent('mailflow:sync_done'));
        const { messages, count, accountId, folder } = data;
        // alertMessages/alertCount are provided by the server when inbox rules ran;
        // they exclude messages silenced by a mark_read rule. Fall back to the full
        // messages/count for servers or code paths that don't send the alert fields.
        const alertMessages = data.alertMessages ?? messages;
        const alertCount = data.alertCount ?? count;
        const isInbox = !folder || folder === 'INBOX';

        // Note: no raw folder name here — a custom folder name would be identifying,
        // and the scrub net only catches emails/IPs/tokens. isInbox is the safe signal.
        recordDiagEvent({ category: 'event', type: 'new_messages', accountId, isInbox, count, alertCount });

        // In-app notifications and sounds are inbox-only — non-inbox folder syncs
        // (Archive, Spam, on-demand syncs) should not trigger alerts for old mail.
        // Also skipped when all messages were silenced by a mark_read rule (alertCount === 0).
        // An alert can come with no new Inbox mail at all: mail a "Notify me" rule filed
        // elsewhere (#588), which is opened in the folder it went to.
        if (isInbox && alertCount > 0 && alertMessages?.length) {
          const latest = alertMessages[0];
          const notification = {
            type: 'new_mail',
            accountId,
            folder: latest.folder || folder || 'INBOX',
            messageId: latest.id,
            message: latest,
            title: latest.fromName || latest.fromEmail || t('notifications.newMessage'),
            body: latest.subject || t('common.noSubject'),
            count: alertCount,
          };

          if (document.visibilityState === 'visible') {
            addNotification(notification);
            const { notificationSound, customSoundDataUrl } = useStore.getState();
            playNotificationSound(notificationSound, customSoundDataUrl);
          }

          _forwardNativeNewMailNotification(notification);
        }

        if (messages && messages.length > 0) {
          // Refresh the message list when the affected folder is visible
          const store = useStore.getState();
          const isRelevant =
            (store.selectedAccountId === null && accountAffectsUnifiedInbox(store.accounts, accountId)) ||
            store.selectedAccountId === accountId;
          // A Gmail sidebar mailbox shows one folder per account (utils/mailboxScope.js).
          const folderVisible = store.selectedFolder === STARRED_VIEW || store.selectedFolder === (folder || 'INBOX')
            || aggregateTargets(store.selectedFolder, store.accounts, store.folders)
              .some(([id, path]) => id === accountId && path === (folder || 'INBOX'));

          if (isRelevant && folderVisible) {
            window.dispatchEvent(new CustomEvent('mailflow:refresh'));
          }
        }

        // Fetch the latest independently observed server count.
        if (isInbox) {
          api.getUnreadCounts().then(_applyServerCounts).catch(() => {});
        }
        break;
      }

      case 'exists_hint':
        // EXISTS reports membership, not UNSEEN. The status observer supplies badges.
        break;

      case 'folder_counts':
        api.getUnreadCounts().then(_applyServerCounts).catch(() => {});
        if (useStore.getState().folders[data.accountId]) {
          api.getFolders(data.accountId)
            .then(f => useStore.getState().setFolders(data.accountId, f)).catch(() => {});
        }
        break;

      case 'account_connected': {
        updateAccount(data.accountId, { sync_error: null, sync_error_code: null });
        break;
      }

      case 'folders_synced': {
        // The folder structure was re-listed (periodic folder sync or a manual
        // "Sync folders now") — refetch so new/renamed folders appear in the sidebar.
        api.getFolders(data.accountId)
          .then(f => useStore.getState().setFolders(data.accountId, f))
          .catch(() => {});
        break;
      }

      case 'account_error': {
        updateAccount(data.accountId, { sync_error: data.error, sync_error_code: data.code ?? null });
        break;
      }

      case 'backfill_all_start': {
        setBackfillProgress(data.accountId, { synced: 0, total: null });
        break;
      }

      case 'backfill_progress': {
        // Update progress state for the settings UI
        setBackfillProgress(data.accountId, { synced: data.synced, total: data.total });
        // Trigger a silent message list refresh so newly synced messages appear
        // Debounce to avoid hammering the API on every batch
        clearTimeout(backfillRefreshTimer);
        backfillRefreshTimer = setTimeout(() => {
          window.dispatchEvent(new CustomEvent('mailflow:refresh'));
        }, 2000);
        break;
      }

      case 'backfill_complete': {
        clearTimeout(backfillRefreshTimer);
        window.dispatchEvent(new CustomEvent('mailflow:refresh'));
        break;
      }

      case 'backfill_all_complete': {
        clearTimeout(backfillRefreshTimer);
        window.dispatchEvent(new CustomEvent('mailflow:refresh'));
        setBackfillProgress(data.accountId, null);
        break;
      }

      case 'folder_updated': {
        // Emitted by move/archive/delete routes after messages leave one folder and land in
        // another. The event names ONE folder (usually the move destination), but the change
        // matters to whoever is viewing the *source* too — that's the device the message must
        // disappear from. So refresh the current view for any relevant account rather than only
        // when the viewed folder matches the event's folder; otherwise a move on one device
        // isn't reflected on another until a manual reload. Blip the sync icon so the change is
        // visible, refresh counts for sidebar badges, but no sounds/notifications.
        const { accountId: fuAccountId } = data;
        const fuStore = useStore.getState();
        const fuRelevant =
          (fuStore.selectedAccountId === null && accountAffectsUnifiedInbox(fuStore.accounts, fuAccountId)) ||
          fuStore.selectedAccountId === fuAccountId;
        if (fuRelevant) {
          window.dispatchEvent(new CustomEvent('mailflow:refresh'));
          window.dispatchEvent(new CustomEvent('mailflow:sync_done'));
        }
        api.getUnreadCounts().then(_applyServerCounts).catch(() => {});
        break;
      }

      case 'sync_complete': {
        window.dispatchEvent(new CustomEvent('mailflow:refresh'));
        window.dispatchEvent(new CustomEvent('mailflow:sync_done'));
        // Re-fetch unread counts so sidebar badges reflect messages marked read
        // in external clients (the message list refresh alone doesn't update counts).
        api.getUnreadCounts().then(_applyServerCounts).catch(() => {});
        // Re-fetch per-folder counts for the affected account so sidebar folder
        // badges stay in sync (unread_count, total_count). Only refresh accounts
        // whose folders are already loaded to avoid unnecessary requests.
        if (data.accountId && useStore.getState().folders[data.accountId]) {
          api.getFolders(data.accountId).then(f => setFolders(data.accountId, f)).catch(() => {});
        }
        break;
      }

      case 'drafts_changed': {
        // A Drafts folder gained or lost a draft: synced from another client (which saves it
        // read, so no new_messages), or saved, discarded or sent from another tab or device.
        // The Inbox re-checks its reply-draft markers; the visible list does not reload.
        useStore.getState().invalidateReplyDrafts();
        break;
      }

      case 'folder_emptied': {
        // Background empty finished (see mail.js /folders/empty). Toast the outcome and refresh
        // the view and counts either way — on failure the messages are still on the server and
        // should reappear.
        addNotification({ title: data.ok ? t('sidebar.emptied') : t('sidebar.emptyFailed') });
        window.dispatchEvent(new CustomEvent('mailflow:refresh'));
        window.dispatchEvent(new CustomEvent('mailflow:sync_done'));
        api.getUnreadCounts().then(_applyServerCounts).catch(() => {});
        if (data.accountId && useStore.getState().folders[data.accountId]) {
          api.getFolders(data.accountId).then(f => setFolders(data.accountId, f)).catch(() => {});
        }
        break;
      }

      case 'rules_run_complete': {
        // Background "Run rules on inbox" finished (see rules.js /run). Toast the outcome,
        // hand the counts to the settings panel if it is open, and refresh views and
        // counts — rules move messages between folders.
        addNotification({
          title: data.ok === false
            ? t('admin.rules.runError')
            : t('admin.rules.runResult', { matched: data.matched, processed: data.processed }),
        });
        window.dispatchEvent(new CustomEvent('mailflow:rules-run-complete', { detail: data }));
        window.dispatchEvent(new Event('mailflow:rules-ran'));
        api.getUnreadCounts().then(_applyServerCounts).catch(() => {});
        break;
      }

      case 'snooze_wakeup': {
        window.dispatchEvent(new CustomEvent('mailflow:refresh'));
        api.getUnreadCounts().then(counts => {
          useStore.getState().setUnreadCounts(counts);
        }).catch(() => {});
        break;
      }

      // A scheduled message changed (#543, design 5.3): the event says only which one, so the
      // Scheduled view's list and the counts are fetched again, once for a burst of changes. A
      // composer editing that message checks its hold (mailflow:scheduled_changed).
      case 'scheduled_changed': {
        scheduledFeed.changed();
        window.dispatchEvent(new CustomEvent('mailflow:scheduled_changed', { detail: { id: data.id, status: data.status } }));
        break;
      }

      case 'flags_synced': {
        // Lightweight flag update (read/starred changed on another client).
        // Refresh the message list and unread counts, and blip the sync icon so background
        // sync activity stays visible now that sync_complete no longer fires every tick.
        window.dispatchEvent(new CustomEvent('mailflow:refresh'));
        window.dispatchEvent(new CustomEvent('mailflow:sync_done'));
        api.getUnreadCounts().then(_applyServerCounts).catch(() => {});
        break;
      }

      case 'message_flags': {
        // A read/star flag changed on ANOTHER of this user's devices. Apply it to the matching
        // rows in place — no full folder refetch (that would flicker and refetch-storm while
        // speeding through mail on another device). Sidebar counts follow via a debounced poll.
        const { changes } = data;
        if (Array.isArray(changes) && changes.length) {
          const { updateMessage } = useStore.getState();
          for (const c of changes) {
            if (!c || !c.id) continue;
            const patch = {};
            if (typeof c.is_read === 'boolean') patch.is_read = c.is_read;
            if (typeof c.is_starred === 'boolean') patch.is_starred = c.is_starred;
            if (Object.keys(patch).length) updateMessage(c.id, patch);
          }
          const state = useStore.getState();
          const unreadFirst = effectiveListOrder(state.listSort, state.selectedAccountId, state.selectedFolder, state.layout).unreadFirst;
          // Older events may lack scope; refresh conservatively when it is unknown. Current
          // bulk events include every changed sibling, including off-page Inbox rows.
          const affectsInbox = c => {
            if (typeof c?.is_read !== 'boolean') return false;
            const accountId = c.accountId ?? data.accountId;
            const folder = c.folder ?? data.folder;
            if (folder != null && folder !== 'INBOX') return false;
            if (accountId == null) return true;
            if (state.selectedAccountId != null) return accountId === state.selectedAccountId;
            const known = state.accounts.some(account => account.id === accountId);
            return !known || accountAffectsUnifiedInbox(state.accounts, accountId);
          };
          if ((state.selectedFolder === STARRED_VIEW && changes.some(c => typeof c?.is_starred === 'boolean'))
            || (unreadFirst && changes.some(affectsInbox))) {
            window.dispatchEvent(new CustomEvent('mailflow:refresh'));
          }
          clearTimeout(flagCountRefreshTimer);
          flagCountRefreshTimer = setTimeout(() => {
            api.getUnreadCounts().then(_applyServerCounts).catch(() => {});
          }, 400);
        }
        break;
      }

      case 'tags_updated':
        // A tag was added or removed (in another tab): refetch those rows' tags.
        invalidateTags(Array.isArray(data.messageIds) ? data.messageIds : []);
        break;
      case 'tag_definitions_updated':
        // A tag was created, renamed, recolored or deleted (in another tab).
        refreshAllTags();
        bumpTagDefinitions();
        break;

      default:
        // A message type core doesn't handle — hand it to any activated plugin that registered for
        // it (e.g. GTD's 'gtd_sections_updated'). No-op when nothing is registered.
        dispatchPluginWsMessage(data);
    }
  }, [addNotification, updateAccount, setFolders, setBackfillProgress, t]);

  useEffect(() => {
    mountedRef.current = true;
    connect();
    return () => {
      mountedRef.current = false;
      clearTimeout(reconnectTimer.current);
      if (wsRef.current) wsRef.current.close();
    };
  }, [connect]);

  // Revive a dropped socket the moment the user returns to the tab or the network comes back,
  // instead of waiting out the reconnect backoff. One that still says OPEN is asked for a pong
  // first: the heartbeat would only notice a dead one after 75s of silence, and its timer was
  // frozen while the tab was away.
  useEffect(() => {
    const reviveNow = () => {
      clearTimeout(reconnectTimer.current);
      reconnectAttempt.current = 0;
      connect();
    };
    const probe = () => {
      const ws = wsRef.current;
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        reviveNow();
        return;
      }
      if (ws.readyState !== WebSocket.OPEN || ws._probeTimer) return;
      const askedAt = Date.now();
      try { ws.send(JSON.stringify({ type: 'ping' })); } catch { /* no answer either way */ }
      ws._probeTimer = setTimeout(() => {
        ws._probeTimer = null;
        if (wsRef.current !== ws || ws.readyState !== WebSocket.OPEN) return;
        if ((ws._lastActivity || 0) < askedAt) reviveNow();
      }, PROBE_MS);
    };
    const revive = () => {
      if (document.visibilityState !== 'visible') return;
      probe();
    };
    // A push reached this browser (MailApp forwards the service worker's note). The push travels
    // through the browser's push service, not this socket, so it still arrives when the socket
    // died without closing, which a VPN or proxy dropping an idle stream does. The polled counts
    // then rose while the list never got the new mail. A healthy socket already delivered it, so
    // only the socket is checked, hidden tab or not: a dead one is replaced, and the reconnect
    // reloads the list and counts. One that is not open is reconnected, and the list and counts
    // are reloaded now as well, in case the socket cannot come back but the API can.
    const onPush = () => {
      const state = wsRef.current?.readyState;
      recordDiagEvent({ category: 'push', type: 'received', socketOpen: state === WebSocket.OPEN });
      if (state !== WebSocket.OPEN) {
        window.dispatchEvent(new CustomEvent('mailflow:refresh'));
        window.dispatchEvent(new CustomEvent('mailflow:counts_refresh'));
      }
      probe();
    };
    document.addEventListener('visibilitychange', revive);
    window.addEventListener('online', revive);
    window.addEventListener(PUSH_RECEIVED_EVENT, onPush);
    return () => {
      document.removeEventListener('visibilitychange', revive);
      window.removeEventListener('online', revive);
      window.removeEventListener(PUSH_RECEIVED_EVENT, onPush);
    };
  }, [connect]);

  return wsRef;
}
