import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { REPAIR_FLAG, signInResultNotice, trustedWrongAccount } from '../utils/accountErrors.js';
import InboxReplyDraftObserver from './InboxReplyDraftObserver.js';
import { useStore } from '../store/index.js';
import { requestNotificationReconcile } from '../utils/notificationReconcile.js';
import { api, setPageClosing } from '../utils/api.js';
import { flushUndoables } from '../utils/undoableAction.js';
import { useWebSocket, PUSH_RECEIVED_EVENT } from '../hooks/useWebSocket.js';
import { useMobile } from '../hooks/useMobile.js';
import { getLayout } from '../layouts.js';
import { closeOpenMessage } from '../utils/closeMessage.js';
import { updateFaviconBadge } from '../themes.js';
import { installResumeRefresh, RESUME_RETRY_EVENT } from '../utils/resumeRefresh.js';
import { refreshListAndWait } from '../utils/listRefreshClaims.js';
import { shortcutBus } from '../utils/shortcutBus.js';
import { dispatchHoveredGtdShortcut } from '../utils/gtdHoveredRow.js';
import { runMailboxShortcut, canRunMailboxShortcut, browserShortcutFallback } from '../utils/visibleMailboxes.js';
import { canRunSelectedAction, canRunGlobalAction } from '../utils/shortcutApplicability.js';
import { selectedPickerMessage } from '../utils/labelPicker.js';
import { applyMarkRead } from '../utils/markRead.js';
import { buildKeyMap, resolveShortcutAction, shortcutActionText, getEffectiveShortcuts, getGroupedActions, parseModKey, modLabel, SPECIAL_KEYS, SPECIAL_KEY_LABELS } from '../utils/defaultShortcuts.js';
import Sidebar from './Sidebar.jsx';
import GmailHeader from './GmailHeader.jsx';
import { usePaneWidthTier } from '../hooks/usePaneWidthTier.js';
import MessageList from './MessageList.jsx';
import ReadingPane from './ReadingPane.jsx';
import NotificationToasts from './NotificationToasts.jsx';
import CommandPalette from './CommandPalette.jsx';
import BusinessNotice from './BusinessNotice.jsx';
import { usePluginSlot, PluginRuntime } from '../plugins/PluginSlot.jsx';
import { takePendingDeepLink, watchPendingDeepLink } from '../utils/pendingDeepLink.js';
import { scheduledFeed } from '../utils/scheduledFeed.js';
import { noticeToast, scheduledLinkId } from '../utils/scheduledView.js';
import { openScheduledView } from '../utils/scheduledCompose.js';
import { openSentMessage } from '../utils/openSentMessage.js';
import { descaleCss } from '../utils/uiScaleCss.js';
import { prefetchedOr } from '../utils/bootPrefetch.js';

// Opens the Scheduled view at one message, highlighted (a notification link or a toast's Open).
function openScheduledMessage(id) {
  openScheduledView(useStore, id);
}

const ContactsPage = lazy(() => import('./ContactsPage.jsx'));
const WindowLayer  = lazy(() => import('./WindowLayer.jsx'));

const ComposeModal = lazy(() => import('./ComposeModal.jsx'));
const AdminPanel   = lazy(() => import('./AdminPanel.jsx'));
const ElectronNotificationBridge = lazy(() => import('./ElectronNotificationBridge.jsx'));

const lazyFallback = (
  <div style={{ position: 'fixed', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
    <div style={{ width: 24, height: 24, border: '2px solid var(--border)', borderTopColor: 'var(--accent)', borderRadius: '50%', animation: 'spin 0.8s linear infinite' }} />
  </div>
);

// Waits before each new try of a failed account load: quick for a server that is restarting,
// then once a minute.
const ACCOUNTS_RETRY_MS = [2000, 5000, 15000, 30000, 60000];

export default function MailApp() {
  const { t } = useTranslation();
  const {
    setAccounts, setUnreadCounts, showAdmin,
    setShowAdmin, setAdminTab, composing, composeSession, sidebarCollapsed, layout,
    unreadCounts, selectedAccountId, openCompose, setSelectedAccount,
    shortcuts, selectedMessageId, setSelectedMessage,
    mobileSidebarOpen, setMobileSidebarOpen, addNotification,
    fontSize, showAppBadge, showFaviconBadge,
    sidebarWidth, setSidebarWidth, setIsSidebarResizing,
    showContacts, setTodoistConnected,
    accounts, rightSidebarWidth, setRightSidebarWidth, isRightSidebarResizing, setIsRightSidebarResizing,
    rightSidebarHidden, toggleRightSidebarHidden,
  } = useStore();
  // Contacts loads when it is first opened, not with every launch; once open it stays mounted,
  // keeping its place.
  const [contactsOpened, setContactsOpened] = useState(showContacts);
  if (showContacts && !contactsOpened) setContactsOpened(true);
  const syncInterval = useStore(s => s.syncInterval);
  const autoLockMinutes = useStore(s => s.autoLockMinutes);
  const lockScreen = useStore(s => s.lockScreen);

  // An archive, move or other action still in its undo window goes to the server when the tab
  // closes or reloads (keepalive, so the request outlives the page), and before the screen locks,
  // rather than never. pageshow undoes the flag for a page restored from the back-forward cache.
  useEffect(() => {
    // A page kept in the back-forward cache comes back with the Undo toasts of the actions just
    // sent; their Undo refuses (releaseUndoable says they are no longer pending).
    const onHide = () => { setPageClosing(true); flushUndoables(); };
    const onShow = () => setPageClosing(false);
    window.addEventListener('pagehide', onHide);
    window.addEventListener('pageshow', onShow);
    window.addEventListener('mailflow:will-lock', flushUndoables);
    return () => {
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('pageshow', onShow);
      window.removeEventListener('mailflow:will-lock', flushUndoables);
    };
  }, []);

  // Auto-lock after inactivity (#235). MailApp only mounts while unlocked, so this
  // timer runs only when unlocked; hitting the timeout locks and unmounts this tree.
  useEffect(() => {
    if (!autoLockMinutes) return undefined;
    const ms = autoLockMinutes * 60 * 1000;
    let last = Date.now();
    const bump = () => { last = Date.now(); };
    const maybeLock = () => { if (Date.now() - last >= ms) lockScreen(); };
    const events = ['mousemove', 'mousedown', 'keydown', 'touchstart', 'scroll', 'wheel'];
    events.forEach(e => window.addEventListener(e, bump, { passive: true }));
    // Poll + check on refocus rather than a single setTimeout: a lone timeout gets
    // throttled/frozen in a backgrounded tab, so an idle session might never fire.
    // Comparing timestamps every 15s (and on visibilitychange) locks reliably and
    // catches up when the tab is brought back to the foreground.
    document.addEventListener('visibilitychange', maybeLock);
    const iv = setInterval(maybeLock, 15000);
    return () => {
      clearInterval(iv);
      document.removeEventListener('visibilitychange', maybeLock);
      events.forEach(e => window.removeEventListener(e, bump));
    };
  }, [autoLockMinutes, lockScreen]);

  const scale = fontSize / 100;
  const hasNativeBridge = Boolean(window.mailflowNative || window.Capacitor?.isNativePlatform?.());

  const [showShortcutHelp, setShowShortcutHelp] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [labelPickerMessage, setLabelPickerMessage] = useState(null);
  const labelPickerRef = useRef(null);
  useEffect(() => { labelPickerRef.current = labelPickerMessage; }, [labelPickerMessage]);
  const isMobile = useMobile();
  const gmailDesktop = layout === 'gmail' && !isMobile;
  const [searchTarget, setSearchTarget] = useState(null);
  const listPaneRef = usePaneWidthTier(gmailDesktop);
  const readerPaneRef = usePaneWidthTier(gmailDesktop);
  const sidebarDragRef = useRef(null);
  const sidebarResizeRef = useRef(null);
  const listResizeRef = useRef(null);
  const rightSidebarResizeRef = useRef(null);

  // Keep the right sidebar's width CSS var in sync with the persisted preference.
  useEffect(() => {
    document.documentElement.style.setProperty('--right-sidebar-width', rightSidebarWidth + 'px');
  }, [rightSidebarWidth]);

  const handleSidebarResizeMouseDown = (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = sidebarWidth;
    setIsSidebarResizing(true);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMouseMove = (mv) => {
      const dx = mv.clientX - startX;
      const clamped = Math.min(400, Math.max(160, startWidth + dx));
      setSidebarWidth(clamped);
    };

    const onMouseUp = () => {
      setIsSidebarResizing(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      sidebarResizeRef.current = null;
    };

    sidebarResizeRef.current = { onMouseMove, onMouseUp };
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  };

  useEffect(() => {
    return () => {
      if (sidebarResizeRef.current) {
        document.removeEventListener('mousemove', sidebarResizeRef.current.onMouseMove);
        document.removeEventListener('mouseup', sidebarResizeRef.current.onMouseUp);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
      }
      if (listResizeRef.current) {
        document.removeEventListener('mousemove', listResizeRef.current.onMouseMove);
        document.removeEventListener('mouseup', listResizeRef.current.onMouseUp);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
      }
      if (rightSidebarResizeRef.current) {
        document.removeEventListener('mousemove', rightSidebarResizeRef.current.onMouseMove);
        document.removeEventListener('mouseup', rightSidebarResizeRef.current.onMouseUp);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
      }
    };
  }, []);

  const currentLayout = getLayout(layout);
  // List first (#596): on a desktop the list or the open message fills the content area and Back
  // returns to the list, as on a phone.
  const listFirst = !isMobile && Boolean(currentLayout.listFirst);
  const rail = !isMobile && Boolean(currentLayout.rail);
  const readerHidesSidebar = rail && Boolean(selectedMessageId);
  const singleView = isMobile || listFirst;

  // Shortcut hint (e.g. "⌘/") for the collapse/expand tooltips, derived from the
  // live shortcut map via the existing helpers — no new plumbing. '' when unbound.
  const rightSidebarToggleParsed = parseModKey(getEffectiveShortcuts(shortcuts).toggleRightSidebar);
  const rightSidebarToggleHint = rightSidebarToggleParsed ? `${modLabel(rightSidebarToggleParsed.mod)}${rightSidebarToggleParsed.bare}` : '';
  // The right sidebar renders when a plugin supplies content for the 'right-sidebar' slot. Core is
  // plugin-agnostic here — it places the seam; a plugin (currently GTD) fills it. The layout/shortcut
  // infrastructure below keys off whether any content exists, not off any specific feature.
  const rightSidebarCtx = { accounts, selectedAccountId, onCollapse: toggleRightSidebarHidden, toggleHint: rightSidebarToggleHint };
  const rightSidebarProviders = usePluginSlot('right-sidebar', rightSidebarCtx);
  const rightSidebarContent = rightSidebarProviders.length ? rightSidebarProviders[0].render(rightSidebarCtx) : null;
  const rightSidebarApplicable = !isMobile && currentLayout.direction === 'row' && rightSidebarContent != null;

  const handleListResizeMouseDown = (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--list-width')) || currentLayout.listWidth || 360;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMouseMove = (mv) => {
      const dx = mv.clientX - startX;
      const clamped = Math.max(180, Math.min(700, startWidth + dx));
      document.documentElement.style.setProperty('--list-width', clamped + 'px');
    };

    const onMouseUp = () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      listResizeRef.current = null;
      const finalWidth = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--list-width'));
      if (finalWidth) localStorage.setItem('mailflow_list_width', String(finalWidth));
    };

    listResizeRef.current = { onMouseMove, onMouseUp };
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  };

  // Right-sidebar resize — its own width var + handle, independent of --list-width.
  // The handle sits to its left, so dragging left widens the sidebar.
  const handleRightSidebarResizeMouseDown = (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--right-sidebar-width')) || rightSidebarWidth || 296;
    setIsRightSidebarResizing(true);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMouseMove = (mv) => {
      const dx = mv.clientX - startX;
      const clamped = Math.max(200, Math.min(600, startWidth - dx));
      document.documentElement.style.setProperty('--right-sidebar-width', clamped + 'px');
    };

    const onMouseUp = () => {
      setIsRightSidebarResizing(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      rightSidebarResizeRef.current = null;
      const finalWidth = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--right-sidebar-width'));
      if (finalWidth) setRightSidebarWidth(finalWidth);
    };

    rightSidebarResizeRef.current = { onMouseMove, onMouseUp };
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  };

  // Push a history entry when an email is opened on mobile so that the browser's
  // native back gesture (iOS swipe, Android back button) pops an in-app state
  // instead of leaving MailFlow entirely.
  const prevMessageIdRef = useRef(selectedMessageId);
  const selectedMessageIdRef = useRef(selectedMessageId);
  useEffect(() => { selectedMessageIdRef.current = selectedMessageId; }, [selectedMessageId]);

  useEffect(() => {
    const prev = prevMessageIdRef.current;
    prevMessageIdRef.current = selectedMessageId;
    if (!singleView) return;
    if (selectedMessageId && !prev) {
      history.pushState({ mailflow: 'message' }, '', '/');
    }
  }, [singleView, selectedMessageId]);

  useEffect(() => {
    if (!singleView) return;
    // In standalone PWA mode (iOS home-screen install), push a guard entry on
    // startup so there is always at least one history entry above the baseline.
    // The handler re-pushes it after every popstate so back swipes always land
    // inside the app rather than exiting the PWA and showing a blank Safari page.
    if (window.navigator.standalone && history.state?.mailflow !== 'guard') {
      history.pushState({ mailflow: 'guard' }, '', '/');
    }
    const handler = (event) => {
      if (selectedMessageIdRef.current) setSelectedMessage(null);
      // Backing out of a message lands on the existing guard entry. Re-pushing
      // during that popstate can make iOS PWA history gestures temporarily stop
      // delivering taps, so only re-arm when the user has backed past the guard.
      if (window.navigator.standalone && event.state?.mailflow !== 'guard') {
        history.pushState({ mailflow: 'guard' }, '', '/');
      }
    };
    window.addEventListener('popstate', handler);
    return () => window.removeEventListener('popstate', handler);
  }, [singleView, setSelectedMessage]);

  // List first: Escape in an open message goes back to the list, unless a menu or dialog is open
  // (its own Escape closes it).
  useEffect(() => {
    if (!listFirst) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (composingRef.current || showAdminRef.current || paletteOpenRef.current) return;
      if (document.querySelector('[role="menu"], [role="dialog"], [role="listbox"]')) return;
      const tag = e.target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable) return;
      if (rail && useStore.getState().mobileSidebarOpen) {
        setMobileSidebarOpen(false);
      } else if (selectedMessageIdRef.current) closeOpenMessage();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [listFirst, rail, setMobileSidebarOpen]);

  // The rail drawer and the phone drawer share one flag; neither outlives the surface it opened on.
  useEffect(() => { setMobileSidebarOpen(false); }, [rail, setMobileSidebarOpen]);

  const wsRef = useWebSocket();

  // Scheduled messages (#543, design 5.3): the list and counts follow scheduled_changed, and a
  // message the sender sent, failed or paused is told in a toast, with View or Open.
  useEffect(() => scheduledFeed.start({
    onNotices: (notices) => {
      for (const notice of notices) {
        useStore.getState().addNotification(noticeToast(notice, {
          t,
          openView: openScheduledMessage,
          openSent: row => openSentMessage(useStore, { accountId: row.accountId, folder: row.result.sentFolder, messageId: row.result.messageId }),
        }));
      }
    },
  }), [t]);

  // Open a specific message by id (fetch → cache → select). Shared by the on-load
  // deep-link path and the service-worker notification-tap path so both behave
  // identically.
  const openDeepLinkMessage = useCallback((id) => {
    // resolveMessage matches the stable Message-ID header first, then the UUID — so a link
    // still opens after the email was moved to another folder (#270). Legacy/notification
    // links carry the UUID and resolve via the fallback.
    return api.resolveMessage(id)
      .then(msg => {
        // threadMessages is not cleared by setMessages(), so storing the message
        // here keeps it available to MessagePane even after the message list loads
        // a different folder's page (which would evict it from the main array).
        useStore.getState().setThreadMessages(`__dl_${msg.id}`, [msg]);
        setSelectedMessage(msg.id);
        // The deep-link opens the message directly, bypassing the list/pane
        // selectAndMarkRead — so mark it read here too. Mirrors that logic exactly,
        // including the pending-read guard that stops a concurrent sync from
        // reverting the optimistic flag. Respects the user's manual-mark preference.
        // A deep-link is an explicit open, so it marks read immediately rather than
        // honoring markReadDelay, but it still respects the manual preference.
        if (useStore.getState().markReadBehavior === 'manual') return;
        applyMarkRead(msg);
      })
      .catch(err => console.warn('Deep link message not found:', err.message));
  }, [setSelectedMessage]);

  // Consume the deep-link the SW persisted on a notification tap: read+clear it,
  // then open the message. IndexedDB is the reliable channel on iOS (postMessage can
  // be missed on a focus-with-reload, openWindow's URL is ignored on cold launch).
  const openPendingDeepLink = useCallback((url) => {
    // A scheduled message's push (#543, design 5.3) opens the Scheduled view at that message.
    const scheduledId = scheduledLinkId(url, window.location.origin);
    if (scheduledId) { openScheduledMessage(scheduledId); return; }
    try {
      const id = new URL(url, window.location.origin).searchParams.get('m');
      if (id) openDeepLinkMessage(id);
    } catch { /* ignore a malformed persisted deep-link */ }
  }, [openDeepLinkMessage]);
  const consumePendingDeepLink = useCallback(() => {
    takePendingDeepLink().then((url) => { if (url) openPendingDeepLink(url); });
  }, [openPendingDeepLink]);

  // On load: open a deep-linked message from ?m= (Chromium honors openWindow) or a
  // stored id, plus any target the SW persisted for a notification tap.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const scheduledId = scheduledLinkId(window.location.href);
    if (scheduledId) {
      history.replaceState(null, '', window.location.pathname);
      openScheduledMessage(scheduledId);
    }
    const deepLinkId = params.get('m') || sessionStorage.getItem('mailflow_deep_link_id');
    if (deepLinkId) {
      sessionStorage.removeItem('mailflow_deep_link_id');
      history.replaceState(null, '', window.location.pathname);
      openDeepLinkMessage(deepLinkId);
    }
    consumePendingDeepLink();
  }, [openDeepLinkMessage, consumePendingDeepLink]);

  // A notification tap that returns to a backgrounded app (the achievable iOS case)
  // fires visibilitychange; the SW also nudges via postMessage. Both consume the
  // persisted target — read+clear is atomic, so whichever runs first wins. iOS can bring
  // the app forward before the SW has stored the target, so coming to the front keeps
  // checking for a few seconds (watchPendingDeepLink, #589).
  useEffect(() => {
    let stopWatch = null;
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      stopWatch?.();
      stopWatch = watchPendingDeepLink({ open: openPendingDeepLink });
    };
    document.addEventListener('visibilitychange', onVisible);
    let onSwMessage;
    if ('serviceWorker' in navigator) {
      onSwMessage = (event) => {
        if (event.data && event.data.type === 'mailflow_deeplink') consumePendingDeepLink();
        if (event.data && event.data.type === 'mailflow_push') window.dispatchEvent(new CustomEvent(PUSH_RECEIVED_EVENT));
      };
      navigator.serviceWorker.addEventListener('message', onSwMessage);
    }
    return () => {
      stopWatch?.();
      document.removeEventListener('visibilitychange', onVisible);
      if (onSwMessage) navigator.serviceWorker.removeEventListener('message', onSwMessage);
    };
  }, [consumePendingDeepLink, openPendingDeepLink]);

  // PWA mailto: handler (manifest protocol_handlers → /?mailto=<encoded mailto: URL>).
  // Parse the mailto and open a pre-filled compose window. Runs once on mount; a no-op
  // for a normal launch since the param is absent.
  useEffect(() => {
    const raw = new URLSearchParams(window.location.search).get('mailto');
    if (!raw) return;
    // Strip only the mailto param first so a refresh doesn't reopen compose.
    const loc = new URL(window.location.href);
    loc.searchParams.delete('mailto');
    history.replaceState(null, '', loc.pathname + loc.search);
    try {
      const mt = new URL(raw);
      if (mt.protocol !== 'mailto:') return;
      const safeDecode = (x) => { try { return decodeURIComponent(x); } catch { return x; } };
      // pathname addresses are raw-encoded; searchParams values are already decoded.
      const splitAddrs = (s, decode) => !s ? [] : s.split(',').map(a => decode ? safeDecode(a.trim()) : a.trim()).filter(Boolean);
      const esc = (x) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      // A mailto body is plain text (RFC 6068); escape it so it renders literally in
      // the HTML editor and can't inject markup.
      const bodyText = mt.searchParams.get('body') || '';
      openCompose({
        to: [...splitAddrs(mt.pathname, true), ...splitAddrs(mt.searchParams.get('to'), false)],
        cc: splitAddrs(mt.searchParams.get('cc'), false),
        bcc: splitAddrs(mt.searchParams.get('bcc'), false),
        subject: mt.searchParams.get('subject') || '',
        body: bodyText ? esc(bodyText).replace(/\r?\n/g, '<br>') : '',
      });
    } catch (err) {
      console.warn('Invalid mailto link:', err.message);
    }
  }, [openCompose]);

  useEffect(() => {
    // Load accounts. A failed load (the server restarting, a dropped connection) used to leave
    // the app with no accounts until a reload: it is tried again, sooner at first, and on a resume.
    let accountsLoaded = false;
    let accountsRetry = null;
    let accountsAttempt = 0;
    const loadAccounts = () => {
      clearTimeout(accountsRetry);
      // The first load takes the launch's answer, asked alongside the session (bootPrefetch.js).
      return prefetchedOr('accounts', () => api.getAccounts())
        .then(accounts => {
          accountsLoaded = true;
          setAccounts(accounts); // also sets accountsReady:true in the store
        })
        .catch(err => {
          console.error(err);
          // Even on error, mark accounts as ready so MessageList doesn't hang
          useStore.setState({ accountsReady: true });
          if (err?.status === 401) return; // signed out: the session handler takes over
          const delay = ACCOUNTS_RETRY_MS[Math.min(accountsAttempt++, ACCOUNTS_RETRY_MS.length - 1)];
          accountsRetry = setTimeout(loadAccounts, delay);
        });
    };
    loadAccounts();

    // Sync Todoist connection state — localStorage alone isn't enough across devices/sessions
    api.todoist.status().then(({ connected }) => setTodoistConnected(connected)).catch(() => {});

    // Preload ComposeModal chunk so first open is instant
    import('./ComposeModal.jsx');

    // Load unread counts
    const refreshCounts = () => {
      api.getUnreadCounts()
        .then(setUnreadCounts)
        .catch(console.error);
    };
    const refreshFolders = () => {
      const state = useStore.getState();
      for (const accountId of Object.keys(state.folders)) {
        api.getFolders(accountId).then(f => useStore.getState().setFolders(accountId, f)).catch(() => {});
      }
    };
    refreshCounts();
    // Also expire stale indicators when the socket is unavailable.
    const interval = setInterval(() => { refreshCounts(); refreshFolders(); }, 60000);

    // Resynchronise the moment the tab comes back, rather than waiting for a timer that was
    // frozen while it was away. Without this the LIST can show a pre-sleep snapshot while the
    // counts, which are polled and pushed from more places, are already current — so the badge
    // says 2 and the list shows nothing unread, which reads as the unread count lying.
    //
    // This deliberately reuses mailflow:refresh, the signal the socket-down fallback already
    // dispatches and MessageList already listens for, instead of adding a second reload path.
    // What counts as a resume, and collapsing the burst of signals one resume produces, lives
    // in utils/resumeRefresh.js with its tests.
    const stopResume = installResumeRefresh({
      doc: document, win: window,
      shouldSkip: () => useStore.getState().isLocked,
      // Done once the list on screen has reloaded and the counts are in (#748): the counts alone
      // can be current while the list still shows mail from before the phone slept. Either
      // failing has installResumeRefresh run the resync again. The folder requests fail on their
      // own without saying so; when the network is not back yet, the list and counts fail too.
      onResync: () => {
        if (!accountsLoaded) loadAccounts();
        refreshFolders();
        return Promise.all([refreshListAndWait(), api.getUnreadCounts().then(setUnreadCounts)]);
      },
      // Said in the list (ResumeStatus.jsx), and back to nothing when the session ends.
      onState: state => useStore.getState().setResumeSync(state),
    });
    const retryResume = () => stopResume.retryNow();
    window.addEventListener(RESUME_RETRY_EVENT, retryResume);

    window.addEventListener('mailflow:counts_refresh', refreshCounts);
    return () => {
      clearInterval(interval);
      clearTimeout(accountsRetry);
      stopResume();
      useStore.getState().setResumeSync('idle');
      window.removeEventListener(RESUME_RETRY_EVENT, retryResume);
      window.removeEventListener('mailflow:counts_refresh', refreshCounts);
    };
  }, [setAccounts, setUnreadCounts, setTodoistConnected]);

  // WebSocket-independent periodic refresh of the open message list, at the user's chosen sync
  // interval. Only fires when the tab is visible AND the socket is not OPEN — a true fallback so
  // read state and new mail still converge if the WebSocket is down, without redundant refetching
  // while it's healthy (the socket delivers updates instantly in that case).
  useEffect(() => {
    const ms = Math.max(15, syncInterval || 60) * 1000;
    const id = setInterval(() => {
      if (document.visibilityState === 'visible' && wsRef.current?.readyState !== WebSocket.OPEN) {
        window.dispatchEvent(new CustomEvent('mailflow:refresh'));
      }
    }, ms);
    return () => clearInterval(id);
  }, [syncInterval, wsRef]);

  // Update browser tab title, favicon badge, and PWA home screen badge with unread count
  useEffect(() => {
    const total = unreadCounts.total;
    const tabCount = selectedAccountId
      ? (unreadCounts.byAccount[selectedAccountId] ?? 0)
      : total;
    document.title = 'MailFlow';
    updateFaviconBadge(showFaviconBadge ? tabCount : 0);
    // App-icon badge always reflects total unread across all accounts so that
    // selecting a zero-unread account never clears the home screen badge.
    if ('setAppBadge' in navigator) {
      if (showAppBadge && total > 0) navigator.setAppBadge(total).catch(() => {});
      else navigator.clearAppBadge().catch(() => {});
    }
    window.mailflowNative?.badges?.setUnreadCount?.(total).catch(() => {});
  }, [unreadCounts, selectedAccountId, showAppBadge, showFaviconBadge]);

  // A new-mail notification whose messages were dealt with comes down (#865): asked when the app
  // shows and whenever the unread count moves, which a read, archive or delete anywhere does.
  useEffect(() => { requestNotificationReconcile(); }, [unreadCounts.total]);
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') requestNotificationReconcile(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  // ── Global keyboard shortcut listener ──────────────────────────────────────
  // Uses refs for composing/showAdmin so the listener doesn't need to
  // re-register every time those values change — only re-registers when the
  // user's custom shortcut map changes.
  const composingRef  = useRef(composing);
  const showAdminRef  = useRef(showAdmin);
  useEffect(() => { composingRef.current  = composing;  }, [composing]);
  useEffect(() => { showAdminRef.current  = showAdmin;  }, [showAdmin]);

  const mobileSidebarOpenRef = useRef(mobileSidebarOpen);
  const showShortcutHelpRef = useRef(showShortcutHelp);
  const paletteOpenRef = useRef(paletteOpen);
  useEffect(() => { mobileSidebarOpenRef.current = mobileSidebarOpen; }, [mobileSidebarOpen]);
  useEffect(() => { showShortcutHelpRef.current = showShortcutHelp; }, [showShortcutHelp]);
  useEffect(() => { paletteOpenRef.current = paletteOpen; }, [paletteOpen]);

  useEffect(() => {
    window.__mailflowHandleAndroidBack = () => {
      if (composingRef.current) {
        useStore.getState().closeCompose();
        return true;
      }

      if (showAdminRef.current) {
        setShowAdmin(false);
        return true;
      }

      if (paletteOpenRef.current) {
        setPaletteOpen(false);
        return true;
      }

      if (showShortcutHelpRef.current) {
        setShowShortcutHelp(false);
        return true;
      }

      if (mobileSidebarOpenRef.current) {
        setMobileSidebarOpen(false);
        return true;
      }

      if (selectedMessageIdRef.current) {
        setSelectedMessage(null);
        return true;
      }

      return false;
    };

    return () => {
      if (window.__mailflowHandleAndroidBack) delete window.__mailflowHandleAndroidBack;
    };
  }, [setMobileSidebarOpen, setSelectedMessage, setShowAdmin]);

  useEffect(() => {
    if (isMobile) return;
    const keyMap    = buildKeyMap(shortcuts);
    // Keys that are prefixes of two-key sequences (e.g. 'g' for 'gi').
    // Special keys like 'Delete' have length > 1 but are single keypresses — exclude them.
    const prefixKeys = new Set(
      [...Object.keys(keyMap).filter(k => k.length > 1 && !SPECIAL_KEYS.has(k)).map(k => k[0]), 'g']
    );

    let pendingKey   = null;
    let pendingTimer = null;

    const clearPending = () => {
      pendingKey = null;
      if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
    };

    const canRun = (action) => {
      if (!canRunGlobalAction(action, { rightSidebarApplicable })) return false;
      if (!canRunSelectedAction(action, useStore.getState())) return false;
      if (action === 'toggleLeftSidebar' || /^goVisibleMailbox[1-9]$/.test(action)) {
        return canRunMailboxShortcut(action, document.querySelector('[data-mailbox-sidebar]'));
      }
      return true;
    };

    const dispatchAction = action => {
      if (!dispatchHoveredGtdShortcut(action, useStore.getState())) shortcutBus.emit(action);
    };

    const handler = (e) => {
      // Never intercept when the compose modal or admin panel is open, or an input is focused
      if (composingRef.current || showAdminRef.current || paletteOpenRef.current) return;
      const tag = e.target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable) return;
      // The registry resolves the exact modifier set, including shifted punctuation.
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) {
        const action = resolveShortcutAction(e, shortcuts);
        if (action && canRun(action)) { e.preventDefault(); dispatchAction(action); }
        return;
      }

      const key = e.key;

      // Pure modifier keys — never intercept
      if (['CapsLock', 'Control', 'Meta', 'Alt', 'Shift'].includes(key)) return;

      // Escape cancels any pending prefix sequence
      if (key === 'Escape') { clearPending(); return; }

      // Resolve two-key sequences
      let resolved = key;
      if (pendingKey !== null) {
        resolved = pendingKey + key;
        clearPending();
      }

      // Check the keymap first — bound actions take priority, including special
      // keys like Delete that would otherwise be skipped below.
      const action = resolved.length > 1 && !SPECIAL_KEYS.has(resolved)
        ? keyMap[resolved] || browserShortcutFallback(resolved) : resolveShortcutAction(e, shortcuts);
      if (action && canRun(action)) {
        e.preventDefault();
        dispatchAction(action);
        return;
      }

      // The Superhuman list adds Enter as a default when the user has not bound it.
      if (rail && resolved === 'Enter' && !action && !Object.hasOwn(shortcuts, 'openMessage') && !e.defaultPrevented) {
        const { selectedMessageId, mobileSidebarOpen } = useStore.getState();
        if (!selectedMessageId && !mobileSidebarOpen && !showShortcutHelpRef.current &&
            !e.target.closest('button, a, [role="button"]') &&
            !document.querySelector('[role="menu"], [role="dialog"], [role="listbox"]')) {
          e.preventDefault();
          dispatchAction('openMessage');
          return;
        }
      }

      // Skip non-character keys that aren't bound (arrow keys, F-keys, etc.)
      if (['Tab', 'Enter', 'Backspace', 'Delete',
           'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
           'Home', 'End', 'PageUp', 'PageDown', 'Insert',
           'F1', 'F2', 'F3', 'F4', 'F5', 'F6',
           'F7', 'F8', 'F9', 'F10', 'F11', 'F12'].includes(key)) {
        return;
      }

      // Check if this single key could start a two-key sequence
      if (prefixKeys.has(resolved) && resolved.length === 1) {
        e.preventDefault();
        pendingKey   = resolved;
        pendingTimer = setTimeout(clearPending, 1000);
        return;
      }

      // Typed key didn't match anything — clear any stale pending state
      if (pendingKey !== null) clearPending();
    };

    document.addEventListener('keydown', handler);
    return () => {
      document.removeEventListener('keydown', handler);
      clearPending();
    };
  }, [shortcuts, isMobile, rail, rightSidebarApplicable]);

  // Subscribe to global actions that MailApp owns
  useEffect(() => {
    const onCompose   = () => openCompose({});
    const onGoInbox   = () => setSelectedAccount(null, 'INBOX');
    const onShowHelp  = () => { if (!isMobile) setShowShortcutHelp(v => !v); };

    shortcutBus.on('compose',   onCompose);
    shortcutBus.on('goInbox',   onGoInbox);
    shortcutBus.on('showHelp',  onShowHelp);
    return () => {
      shortcutBus.off('compose',   onCompose);
      shortcutBus.off('goInbox',   onGoInbox);
      shortcutBus.off('showHelp',  onShowHelp);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Whole right-sidebar collapse toggle (cmd+/). Re-subscribed when applicability
  // flips so the handler never toggles a sidebar that is not rendered.
  useEffect(() => {
    const onToggleRightSidebar = () => { if (rightSidebarApplicable) toggleRightSidebarHidden(); };
    shortcutBus.on('toggleRightSidebar', onToggleRightSidebar);
    return () => shortcutBus.off('toggleRightSidebar', onToggleRightSidebar);
  }, [rightSidebarApplicable, toggleRightSidebarHidden]);

  useEffect(() => {
    const openPicker = () => {
      const message = selectedPickerMessage(useStore.getState());
      if (!message) return;
      setLabelPickerMessage(message);
      setPaletteOpen(true);
    };
    shortcutBus.on('openLabelPicker', openPicker);
    return () => shortcutBus.off('openLabelPicker', openPicker);
  }, []);

  useEffect(() => {
    const actions = ['toggleLeftSidebar', ...Array.from({ length: 9 }, (_, i) => `goVisibleMailbox${i + 1}`)];
    const handlers = actions.map(action => {
      const handler = () => {
        const state = useStore.getState();
        if (action === 'toggleLeftSidebar' && !isMobile && getLayout(state.layout).rail) state.setMobileSidebarOpen(!state.mobileSidebarOpen);
        else runMailboxShortcut(action, state, document.querySelector('[data-mailbox-sidebar]'));
      };
      shortcutBus.on(action, handler);
      return [action, handler];
    });
    return () => handlers.forEach(([action, handler]) => shortcutBus.off(action, handler));
  }, [isMobile]);

  // Close help overlay on Escape
  useEffect(() => {
    if (!showShortcutHelp) return;
    const handler = (e) => { if (e.key === 'Escape') { e.preventDefault(); setShowShortcutHelp(false); } };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [showShortcutHelp]);

  // Cmd+K / Ctrl+K opens command palette
  useEffect(() => {
    const handler = (e) => {
      if (e.defaultPrevented || composingRef.current || showAdminRef.current || labelPickerRef.current) return;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target?.tagName) || e.target?.isContentEditable) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k'
          && !resolveShortcutAction(e, useStore.getState().shortcuts)) {
        e.preventDefault();
        setPaletteOpen(v => !v);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, []);

  // Handle same-tab OAuth callback redirects (e.g. /?oauth_success=microsoft).
  // The popup case (window.opener present) is handled earlier in App.jsx before
  // auth is checked, so MailApp never mounts in that context.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const provider = params.get('oauth_success');
    const oauthError = params.get('oauth_error');
    const oidcSuccess = params.get('oidc_success');
    const oidcError = params.get('oidc_error');

    if (provider) {
      window.history.replaceState({}, '', '/');
      try { sessionStorage.removeItem(REPAIR_FLAG); } catch { /* storage unavailable */ }
      api.getAccounts()
        .then(accounts => { setAccounts(accounts); })
        .catch(console.error);
      setAdminTab('accounts');
      setShowAdmin(true);
      // How the first connection went, kept in the session by the sign-in: read it (which also
      // clears it) and say so here, since no other tab is waiting for it.
      if (params.get('oauth_result')) {
        api.oauthResult().then((result) => {
          const note = signInResultNotice(result, provider);
          if (note) addNotification({ type: note.type, title: t(note.titleKey, note.values), body: note.bodyKey ? t(note.bodyKey, note.values) : undefined });
        }).catch(() => {});
      }
    } else if (oauthError) {
      // A sign-in that ends in this tab, rather than in the one that started it, says how it went
      // instead of vanishing. The addresses in a wrong-account answer are shown only for a repair
      // this tab (or the one that opened it) started: anyone can craft such a link.
      window.history.replaceState({}, '', '/');
      let repairStarted = false;
      try { repairStarted = !!sessionStorage.getItem(REPAIR_FLAG); sessionStorage.removeItem(REPAIR_FLAG); } catch { /* storage unavailable */ }
      const details = params.get('oauth_result') ? api.oauthResult().catch(() => null) : Promise.resolve(null);
      details.then((result) => {
        const wrong = trustedWrongAccount(result || { error: oauthError }, repairStarted);
        addNotification({
          type: 'error',
          title: t('accountErrors.signInFailed'),
          body: wrong ? t('accountErrors.wrongAccount', wrong) : t('accountErrors.signInFailedBody'),
        });
      });
    } else if (oidcSuccess) {
      window.history.replaceState({}, '', '/');
      if (oidcSuccess === 'linked') {
        addNotification({ type: 'info', title: t('admin.ssoLinked.title'), body: t('admin.ssoLinked.body') });
      } else if (oidcSuccess === 'reauth') {
        // Back from confirming through single sign-on: open the Security settings that asked for it.
        addNotification({ type: 'info', title: t('admin.ssoReauth.title'), body: t('admin.ssoReauth.body') });
        setAdminTab('security');
        setShowAdmin(true);
      }
    } else if (oidcError) {
      window.history.replaceState({}, '', '/');
      addNotification({ type: 'error', title: t('admin.ssoError.title'), body: oidcError });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div style={{
      width: '100vw', height: 'var(--app-height, 100svh)',
      overflow: 'hidden', background: 'var(--bg-primary)',
    }}>
    <div data-ui-scale-root="" className={gmailDesktop ? 'gmail-shell' : undefined} data-sidebar-collapsed={sidebarCollapsed || undefined} style={{
      display: 'flex',
      // Sized in CSS from the 100dvh parent: an innerHeight read on resize is stale during
      // a rotation in an iOS home-screen app, and the sidebar's bottom fell off screen.
      width: scale !== 1 ? `calc(100% / ${scale})` : '100%',
      height: scale !== 1 ? `calc(100% / ${scale})` : '100%',
      ...(scale !== 1 && {
        transform: `scale(${scale})`,
        transformOrigin: 'top left',
        '--ui-scale': scale,
      }),
      overflow: 'hidden',
      background: 'var(--bg-primary)',
    }}>
      {gmailDesktop && <GmailHeader searchRef={setSearchTarget} />}
      {isMobile ? (
        <>
          {/* Backdrop — covers full screen including status bar area */}
          {mobileSidebarOpen && (
            <div
              onClick={() => setMobileSidebarOpen(false)}
              style={{
                position: 'fixed', inset: 0, zIndex: 900,
                background: 'var(--overlay-scrim)',
                backdropFilter: 'blur(6px)',
                WebkitBackdropFilter: 'blur(6px)',
              }}
            />
          )}
          {/* Slide-in sidebar drawer */}
          <div
            style={{
              position: 'fixed', left: 0, top: 0, bottom: 0,
              zIndex: 901, display: 'flex',
              transform: mobileSidebarOpen ? 'translateX(0)' : 'translateX(-100%)',
              transition: 'transform 0.25s cubic-bezier(0.25,0.46,0.45,0.94)',
              boxShadow: mobileSidebarOpen ? 'var(--shadow-drawer)' : 'none',
            }}
            onTouchStart={(e) => {
              sidebarDragRef.current = { startX: e.touches[0].clientX, startY: e.touches[0].clientY };
            }}
            onTouchEnd={(e) => {
              const start = sidebarDragRef.current;
              sidebarDragRef.current = null;
              if (!start) return;
              const dx = e.changedTouches[0].clientX - start.startX;
              const dy = e.changedTouches[0].clientY - start.startY;
              if (dx < -60 && Math.abs(dy) < Math.abs(dx)) setMobileSidebarOpen(false);
            }}
          >
            <Sidebar />
          </div>
          {/* Kept mounted so scroll/state survive navigation (Contacts from its first opening). */}
          <div style={{ flex: 1, overflow: 'hidden', height: '100%', display: showContacts ? 'flex' : 'none' }}>
            {contactsOpened && <Suspense fallback={lazyFallback}><ContactsPage /></Suspense>}
          </div>
          <div style={{ flex: 1, display: !showContacts && !selectedMessageId ? 'flex' : 'none', overflow: 'hidden', height: '100%' }}>
            <MessageList searchTarget={gmailDesktop ? searchTarget : null} />
          </div>
          <div style={{ flex: 1, display: !showContacts && selectedMessageId ? 'flex' : 'none', overflow: 'hidden', height: '100%' }}>
            <ReadingPane />
          </div>
        </>
      ) : (
        <>
          {rail ? (
            <div style={{ width: 60, flexShrink: 0, position: 'relative', zIndex: 901 }}>
              {mobileSidebarOpen && <div onClick={() => setMobileSidebarOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 0, background: 'var(--overlay-scrim)' }} />}
              <div style={{ position: 'absolute', top: 0, bottom: 0, left: 0, zIndex: 1, boxShadow: mobileSidebarOpen ? 'var(--shadow-drawer)' : 'none' }}><Sidebar drawer /></div>
            </div>
          ) : <Sidebar />}
          {!rail && !sidebarCollapsed && !gmailDesktop && (
            <div
              onMouseDown={handleSidebarResizeMouseDown}
              style={{
                width: 4, flexShrink: 0, cursor: 'col-resize',
                background: 'var(--border-subtle)',
                transition: 'background 0.15s',
                zIndex: 10,
              }}
              onMouseEnter={e => { e.currentTarget.style.background = 'var(--accent)'; }}
              onMouseLeave={e => { e.currentTarget.style.background = 'var(--border-subtle)'; }}
            />
          )}
          <div className="mail-workspace" style={{
            flex: 1, display: 'flex', overflow: 'hidden',
            minWidth: 0, flexDirection: currentLayout.direction,
            height: '100%',
            // A standalone PWA draws under the status bar; the sidebar header already clears it.
            paddingTop: 'var(--sat)',
          }}>
            {/* Kept mounted so scroll/state survive navigation (Contacts from its first opening). */}
            <div style={{ display: showContacts ? 'flex' : 'none', flex: 1, minWidth: 0, overflow: 'hidden', height: '100%' }}>
              {contactsOpened && <Suspense fallback={lazyFallback}><ContactsPage /></Suspense>}
            </div>
            <div style={{ display: showContacts ? 'none' : 'flex', flex: 1, minWidth: 0, overflow: 'hidden', height: '100%', flexDirection: currentLayout.direction }}>
              {listFirst ? (
                <>
                  {/* Both stay mounted, as on a phone, so the list keeps its place behind a message. */}
                  <div ref={listPaneRef} style={{ display: selectedMessageId ? 'none' : 'flex', flex: 1, minWidth: 0, overflow: 'hidden', height: '100%' }}>
                    <MessageList searchTarget={gmailDesktop ? searchTarget : null} />
                  </div>
                  <div ref={readerPaneRef} style={{ display: selectedMessageId ? 'flex' : 'none', flex: 1, minWidth: 0, overflow: 'hidden', height: '100%' }}>
                    <ReadingPane />
                  </div>
                </>
              ) : (
              <>
              <MessageList searchTarget={gmailDesktop ? searchTarget : null} />
              {currentLayout.direction === 'row' && (
                <div
                  onMouseDown={handleListResizeMouseDown}
                  style={{
                    width: 4, flexShrink: 0, cursor: 'col-resize',
                    background: 'var(--border-subtle)',
                    transition: 'background 0.15s',
                  }}
                  onMouseEnter={e => { e.currentTarget.style.background = 'var(--accent)'; }}
                  onMouseLeave={e => { e.currentTarget.style.background = 'var(--border-subtle)'; }}
                />
              )}
              <ReadingPane />
              </>
              )}
              {/* Generic right-sidebar column, populated from the content seam above. */}
              {currentLayout.direction === 'row' && rightSidebarContent != null && (
                <>
                  {/* Resize handle is omitted while the sidebar is hidden. */}
                  {!rightSidebarHidden && !readerHidesSidebar && (
                    <div
                      onMouseDown={handleRightSidebarResizeMouseDown}
                      style={{
                        width: 4, flexShrink: 0, cursor: 'col-resize',
                        background: 'var(--border-subtle)',
                        transition: 'background 0.15s',
                      }}
                      onMouseEnter={e => { e.currentTarget.style.background = 'var(--accent)'; }}
                      onMouseLeave={e => { e.currentTarget.style.background = 'var(--border-subtle)'; }}
                    />
                  )}
                  {/* Column wrapper collapses its width when hidden (message list reflows);
                      the inner block keeps its full width and slides off the right edge.
                      overflow:hidden clips the sidebar as it slides, kept mounted so both
                      directions animate. */}
                  <div style={{
                    position: 'relative', flexShrink: 0, overflow: 'hidden', height: '100%',
                    width: rightSidebarHidden || readerHidesSidebar ? 0 : 'var(--right-sidebar-width, 296px)',
                    // Disabled while dragging (mirrors Sidebar's isSidebarResizing guard):
                    // otherwise every mousemove's CSS-var write would animate toward the new
                    // width instead of tracking the cursor.
                    transition: isRightSidebarResizing ? 'none' : 'width 0.2s ease',
                  }}>
                    <div style={{
                      width: 'var(--right-sidebar-width, 296px)', height: '100%',
                      transform: rightSidebarHidden || readerHidesSidebar ? 'translateX(100%)' : 'translateX(0)',
                      transition: 'transform 0.2s ease',
                    }}>
                      {rightSidebarContent}
                    </div>
                  </div>
                  {/* Slim always-visible reopen affordance pinned to the right edge. */}
                  {rightSidebarHidden && !readerHidesSidebar && (
                    <button
                      onClick={toggleRightSidebarHidden}
                      aria-label={t('rightSidebar.show')}
                      title={rightSidebarToggleHint ? `${t('rightSidebar.show')} (${rightSidebarToggleHint})` : t('rightSidebar.show')}
                      style={{
                        width: 18, flexShrink: 0, cursor: 'pointer', padding: 0,
                        border: 'none', borderLeft: '1px solid var(--border)',
                        background: 'var(--bg-secondary)', color: 'var(--text-tertiary)',
                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                      }}
                      onMouseEnter={e => { e.currentTarget.style.color = 'var(--text-secondary)'; e.currentTarget.style.background = 'var(--bg-hover)'; }}
                      onMouseLeave={e => { e.currentTarget.style.color = 'var(--text-tertiary)'; e.currentTarget.style.background = 'var(--bg-secondary)'; }}
                    >
                      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                        <polyline points="15 18 9 12 15 6" />
                      </svg>
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </>
      )}

      <InboxReplyDraftObserver />
      <Suspense fallback={lazyFallback}>{composing && <ComposeModal key={composeSession} />}</Suspense>
      <Suspense fallback={lazyFallback}>{showAdmin && <AdminPanel />}</Suspense>
      {/* Detached message windows (#219) — desktop only. */}
      {!isMobile && <Suspense fallback={null}><WindowLayer /></Suspense>}
      <Suspense fallback={null}>{hasNativeBridge && <ElectronNotificationBridge />}</Suspense>
      <NotificationToasts />
      <BusinessNotice hidden={composing || showAdmin || (isMobile && mobileSidebarOpen)} />
      <PluginRuntime />
      <CommandPalette open={paletteOpen} labelPickerMessage={labelPickerMessage}
        onClose={() => { setPaletteOpen(false); setLabelPickerMessage(null); }} />

      {/* Keyboard shortcut help overlay — toggled by the '?' key */}
      {showShortcutHelp && (
        <ShortcutHelpOverlay
          shortcuts={shortcuts}
          onClose={() => setShowShortcutHelp(false)}
        />
      )}
    </div>
    </div>
  );
}

function ShortcutHelpOverlay({ shortcuts, onClose }) {
  const { t } = useTranslation();
  const effective = getEffectiveShortcuts(shortcuts);
  const groups    = getGroupedActions();

  const keyBadge = (key) => {
    if (!key) return <span style={{ color: 'var(--text-tertiary)', fontSize: 11 }}>—</span>;
    // Modifier combos like 'ctrl+p'
    const mod = parseModKey(key);
    if (mod) {
      return (
        <span style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          <kbd style={kbdStyle}>{modLabel(mod.mod)}</kbd>
          <span style={{ color: 'var(--text-tertiary)', margin: '0 2px', fontSize: 10 }}>+</span>
          <kbd style={kbdStyle}>{mod.bare.toUpperCase()}</kbd>
        </span>
      );
    }
    // Special key names like 'Delete', 'ArrowUp' — single keypress, render as one badge
    if (SPECIAL_KEY_LABELS[key]) {
      return <kbd style={kbdStyle}>{SPECIAL_KEY_LABELS[key]}</kbd>;
    }
    // For two-key sequences like 'gi', render each key separately
    const parts = key.length > 1
      ? [...key].map((c, i) => (
          <span key={i}>
            <kbd style={kbdStyle}>{c}</kbd>
            {i < key.length - 1 && <span style={{ color: 'var(--text-tertiary)', margin: '0 2px', fontSize: 10 }}>{t('shortcuts.then')}</span>}
          </span>
        ))
      : [<kbd key={0} style={kbdStyle}>{key}</kbd>];
    return <span style={{ display: 'flex', alignItems: 'center', gap: 2 }}>{parts}</span>;
  };

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, zIndex: 6000,
        background: 'rgba(0,0,0,0.6)',
        backdropFilter: 'blur(8px)',
        WebkitBackdropFilter: 'blur(8px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: 24,
        animation: 'backdrop-enter var(--motion-fast) var(--ease-standard) both',
      }}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{
          background: 'var(--bg-secondary)',
          border: '1px solid var(--border)',
          borderRadius: 14,
          boxShadow: 'var(--shadow-modal)',
          width: '100%', maxWidth: 680,
          maxHeight: descaleCss('80vh'), overflow: 'auto',
          padding: '24px 28px',
          animation: 'modal-enter var(--motion-normal) var(--ease-emphasized) backwards',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 20 }}>
          <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--text-primary)' }}>{t('shortcuts.title')}</div>
          <button
            onClick={onClose}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-tertiary)', padding: 4, display: 'flex' }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 32px' }}>
          {Object.entries(groups).map(([groupName, actions]) => (
            <div key={groupName} style={{ marginBottom: 20 }}>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>
                {t(groupName)}
              </div>
              {actions.map(({ action }) => (
                <div key={action} style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  padding: '5px 0', borderBottom: '1px solid var(--border-subtle)',
                }}>
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{shortcutActionText(t, action)}</span>
                  {keyBadge(effective[action])}
                </div>
              ))}
            </div>
          ))}
        </div>

        <div style={{ marginTop: 8, fontSize: 11, color: 'var(--text-tertiary)', textAlign: 'center' }}>
          {t('shortcuts.browserMailboxFallback', { defaultValue: 'In a browser: g then 1–9 opens a visible mailbox; g then l opens the label picker.' })}
        </div>
        <div style={{ marginTop: 8, fontSize: 11, color: 'var(--text-tertiary)', textAlign: 'center' }}>
          {t('shortcuts.customizeHint')} &nbsp;·&nbsp; {t('shortcuts.closeHint')}
        </div>
      </div>
    </div>
  );
}

const kbdStyle = {
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
  minWidth: 22, height: 20, padding: '0 5px',
  background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
  borderBottomWidth: 2, borderRadius: 4,
  fontSize: 11, fontFamily: 'monospace', fontWeight: 600,
  color: 'var(--text-primary)',
};
