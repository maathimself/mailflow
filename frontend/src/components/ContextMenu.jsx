import { Fragment, useState, useEffect, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { copyToClipboard } from '../utils/clipboard.js';
import { useStore } from '../store/index.js';
import { useAccountFolders } from '../hooks/useAccountFolders.js';
import { api } from '../utils/api.js';
import { isStarredRow } from '../utils/listSort.js';
import { getContextMenuPolicy, resolveContextMenuMessage } from '../utils/contextMenuPolicy.js';
import { downloadEml } from '../utils/downloadEml.js';
import { isSnoozed } from '../utils/snoozeActions.js';
import { SNOOZE_DEFAULT_TIME, snoozeCustomUntil, snoozeDefaultDate, snoozeMaxDate, snoozeMinDate, snoozeTooFar, nextWeekStart, firstDayOfWeek, browserLocale } from '../utils/snoozeTimes.js';
import { usePluginCollected } from '../plugins/PluginSlot.jsx';
import TagMenu from '../tags/TagMenu.jsx';
import MessageHeaderModal from './MessageHeaderModal.jsx';
import FolderPathLabel from './FolderPathLabel.jsx';
import { buildMovePickerSections, movePickerSectionHeading, movePickerFoldersEmpty, runMovePickerAction } from '../utils/folderDisplay.js';
import { useUiScale } from '../hooks/useUiScale.js';
import { descaleCss } from '../utils/uiScaleCss.js';
import { useMobile } from '../hooks/useMobile.js';
import { spamFolderPaths as spamFolderPathsFor } from '../utils/spamFolders.js';
import { pickerKeyDown } from '../utils/pickerKeys.js';

// Module-level regex — spam-name heuristic shared with MessagePane.jsx so
// it isn't recompiled on every render. Mirrors resolveAllSpamPaths on the
// backend; keep these three in sync when adding a new locale.

// ─── Context Menu ─────────────────────────────────────────────────────────────
const CATEGORIES = ['primary', 'newsletter', 'promotion', 'automated', 'social'];
const quoteSearchValue = value => `"${String(value).replace(/[\\"]/g, '\\$&')}"`;

export default function ContextMenu({ x, y, message, onClose, onAction, defaultMoveView = false, defaultSnoozeView = false, variant = 'inbox', selectedText = '', allowShowConversation = false }) {
  const { t } = useTranslation();
  const uiScale = useUiScale();
  const isMobile = useMobile();
  // Variants share one menu; the policy removes actions that depend on the center
  // list or conflict with GTD's Done contract while preserving ordinary mail actions.
  const menuPolicy = getContextMenuPolicy(variant);
  const recentFolders = useStore(s => s.recentFolders);
  const favoriteFolders = useStore(s => s.favoriteFolders);
  // Pull the current account so we can render the spam/ham visibility based on
  // folder_mappings.spam + special_use heuristics instead of a fragile name match.
  const account = useStore(s => s.accounts.find(a => a.id === message.account_id));
  // Loaded when missing: without it an account whose list the sidebar has not loaded shows no
  // Mark as spam.
  const accountFolders = useAccountFolders(message.account_id);
  const categorizationEnabled = useStore(s => s.categorizationEnabled);
  const categorizationActive = categorizationEnabled || !!account?.categorization_enabled;
  const menuRef = useRef(null);
  const [headerMessage, setHeaderMessage] = useState(null);
  // A plugin submenu (render fn) takes over the menu content area, like categorizeView/moveView.
  // Set via the openSubmenu capability handed to context-menu-item contributions; null = item list.
  const [pluginSubmenu, setPluginSubmenu] = useState(null);
  const movePickerRef = useRef(null);
  const [moveView, setMoveView] = useState(defaultMoveView);
  const [moveFolders, setMoveFolders] = useState(null);
  const [moveFoldersLoading, setMoveFoldersLoading] = useState(defaultMoveView);
  const [snoozeView, setSnoozeView] = useState(defaultSnoozeView);
  // The snooze picker snoozes, or for a message already snoozed changes when it comes back (#269).
  const snoozeAction = isSnoozed(message) ? 'changeSnooze' : 'snooze';
  const [customSnoozeView, setCustomSnoozeView] = useState(false);
  const [customDate, setCustomDate] = useState('');
  const [customTime, setCustomTime] = useState(SNOOZE_DEFAULT_TIME);
  const customUntil = customDate && customTime ? snoozeCustomUntil(customDate, customTime) : null;
  const customUntilOk = Boolean(customUntil) && !snoozeTooFar(customUntil);
  const [findAllByView, setFindAllByView] = useState(false);
  // false, or which category list is open: 'message' (this message), 'sender' or 'domain' (#490).
  const [categorizeView, setCategorizeView] = useState(false);
  const [folderSearch, setFolderSearch] = useState('');
  const unreadCount = Number.parseInt(message.unread_count, 10);
  const hasUnread = Number.isFinite(unreadCount) ? unreadCount > 0 : !message.is_read;
  const isMessagePane = variant === 'messagePane';
  const hasSelectedText = Boolean(String(selectedText || '').trim());

  // Spam-like folders: the user's mapping, \Junk special-use, or a name match (spamFolders.js).
  const spamFolderPaths = spamFolderPathsFor(account, accountFolders);
  const inSpamFolder = spamFolderPaths.has(message.folder);

  // Adjust position to stay within viewport. The menu's height changes after
  // mount (folders load async, subviews like Move/Snooze swap in), so re-clamp
  // on every size change — measuring only at open time lets a menu that grows
  // near the bottom edge overflow off-screen.
  // `pos` is in the menu's layout space. Inside the font-size wrapper (transform: scale)
  // that is the visual position divided by the scale; portaled to <body> (the GTD lists)
  // it is the visual position itself, so check which one this menu is in.
  const [pos, setPos] = useState(() => ({ x: x / uiScale, y: y / uiScale }));
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    // Mobile renders a fixed, vertically-centered slide-out panel (see the
    // container style below), so the tap-point clamp is desktop-only.
    if (isMobile) return;
    const clamp = () => {
      const scale = menu.closest('[data-ui-scale-root]') ? uiScale : 1;
      // Layout size times the scale, not getBoundingClientRect(): the open animation
      // starts at scale(0.95), which the rect would include.
      const rect = { width: menu.offsetWidth * scale, height: menu.offsetHeight * scale };
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      // Open toward the room there is, then keep every edge on screen (#777): a menu
      // taller than the space above the pointer used to be pinned to the top with its
      // bottom rows past the window edge.
      const fx = x + rect.width  > vw ? x - rect.width  : x;
      const fy = y + rect.height > vh ? y - rect.height : y;
      const nx = Math.max(0, Math.min(fx, vw - rect.width)) / scale;
      const ny = Math.max(0, Math.min(fy, vh - rect.height)) / scale;
      setPos(prev => (prev.x === nx && prev.y === ny ? prev : { x: nx, y: ny }));
    };
    clamp();
    const observer = new ResizeObserver(clamp);
    observer.observe(menu);
    return () => observer.disconnect();
  }, [x, y, isMobile, uiScale]);

  // Auto-load folders when opened directly in move mode (e.g. from row folder icon)
  useEffect(() => {
    if (!defaultMoveView) return;
    api.getFolders(message.account_id)
      .then(data => setMoveFolders(Array.isArray(data) ? data : (data.folders || [])))
      .catch(() => setMoveFolders([]))
      .finally(() => setMoveFoldersLoading(false));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleMoveClick = async () => {
    setMoveView(true);
    if (moveFolders) return; // already loaded
    setMoveFoldersLoading(true);
    try {
      const data = await api.getFolders(message.account_id);
      setMoveFolders(Array.isArray(data) ? data : (data.folders || []));
    } catch {
      setMoveFolders([]);
    } finally {
      setMoveFoldersLoading(false);
    }
  };

  const handleFindAllBy = field => {
    const value = String((field === 'from' ? message.from_email : message.subject) || '').trim();
    if (!message.account_id || !value) return;
    const state = useStore.getState();
    if (state.selectedAccountId !== message.account_id) state.setSelectedAccount(message.account_id);
    state.setSearchQuery(`in:all ${field}:${quoteSearchValue(value)}`);
    onClose();
  };

  // Close on Escape. Outside-click/tap dismissal is handled by the transparent full-screen
  // scrim rendered behind the menu (see the return below), which is strictly more robust than
  // a document click listener: it catches taps inside the email <iframe> (pointer/click events
  // never cross the frame boundary to reach `document`) and it can't be defeated by a row
  // calling stopPropagation() on its click.
  useEffect(() => {
    const handleKey = e => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [onClose]);

  // Plugin-contributed action items (currently GTD's submenu + sidebar "Done"), spliced into the
  // Actions group at the seam below. Core stays plugin-agnostic; openSubmenu lets an item take over
  // the content area with its own submenu render.
  const pluginActionItems = usePluginCollected('context-menu-actions', {
    message, account, variant, onAction, onClose,
    openSubmenu: (render) => setPluginSubmenu(() => render),
    t,
  });

  const movePluginSections = usePluginCollected('move-picker-sections', {
    account, messages: [message], currentFolder: message.folder, onClose, t,
  });

  const items = [
    ...(isMessagePane ? [
      {
        group: 'Reading',
        actions: [
          {
            label: t('common.copy'),
            icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg>,
            action: () => onAction('copySelection'),
            disabled: !hasSelectedText,
          },
          {
            label: t('messageList.selectAll'),
            icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M7 7h10v10H7z"/></svg>,
            action: () => onAction('selectAllContent'),
          },
          {
            label: t('contextMenu.find'),
            icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="21" y2="21"/></svg>,
            action: () => onAction('findInContent'),
          },
        ],
      },
      {
        group: 'Print',
        actions: [
          {
            label: t('message.print'),
            icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 01-2-2v-5a2 2 0 012-2h16a2 2 0 012 2v5a2 2 0 01-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>,
            action: () => onAction('print'),
          },
        ],
      },
    ] : []),
    {
      group: 'Message',
      actions: [
        ...(isMessagePane ? [] : [{
          label: t('contextMenu.open'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>,
          action: () => onAction('open'),
        }]),
        ...(!allowShowConversation ? [] : [{
          label: t('contextMenu.showConversation'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/><line x1="7" y1="8" x2="17" y2="8"/><line x1="7" y1="12" x2="14" y2="12"/></svg>,
          action: () => onAction('showConversation'),
        }]),
        // Detached windows don't exist on mobile — handleOpenInWindow no-ops
        // there — so hide this rather than show a dead item.
        ...(isMessagePane || isMobile ? [] : [{
          label: t('contextMenu.openInNewWindow'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/></svg>,
          action: () => onAction('openWindow'),
        }]),
        {
          label: hasUnread ? t('contextMenu.markRead') : t('contextMenu.markUnread'),
          icon: hasUnread
            ? <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path style={{strokeLinecap: 'round'}} d="M22,9v9c0,1.1-.9,2-2,2H4c-1.1,0-2-.9-2-2v-9"/><polyline points="22 9 12 16 2 9"/><polyline points="2 9 12 2 22 9"/></svg>
            : <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path style={{strokeLinecap: 'round'}} d="M22,10.91v7.09c0,1.1-.9,2-2,2H4c-1.1,0-2-.9-2-2V6c0-1.1.9-2,2-2h11"/><polyline style={{strokeLinecap: 'round'}} points="16.36 9.95 12 13 2 6"/><circle style={{strokeMiterlimit: 10, fill: 'currentColor'}} cx="19.96" cy="6" r="3"/></svg>,
          action: () => onAction(hasUnread ? 'markRead' : 'markUnread'),
        },
        {
          label: isStarredRow(message) ? t('contextMenu.unstar') : t('contextMenu.star'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24"
            fill={isStarredRow(message) ? 'var(--amber)' : 'none'}
            stroke={isStarredRow(message) ? 'var(--amber)' : 'currentColor'} strokeWidth="1.75">
            <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
          </svg>,
          action: () => onAction('toggleStar'),
        },
        ...(!menuPolicy.select ? [] : [{
          label: t('contextMenu.select'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><rect x="3" y="3" width="18" height="18" rx="3"/><polyline points="9 12 11 14 15 10"/></svg>,
          action: () => onAction('bulkSelect'),
        }]),
      ]
    },
    ...(!isMessagePane && message.account_id ? [{
      group: 'Find',
      actions: [{
        label: t('contextMenu.findAllBy'),
        icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="21" y2="21"/></svg>,
        action: () => setFindAllByView(true),
        keepOpen: true,
        hasSubmenu: true,
      }],
    }] : []),
    {
      group: 'Actions',
      actions: [
        ...(!menuPolicy.compose ? [] : [{
          label: t('contextMenu.reply'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 00-4-4H4"/></svg>,
          action: () => onAction('reply'),
        },
        {
          label: t('contextMenu.replyAll'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polyline points="7 17 2 12 7 7"/><polyline points="12 17 7 12 12 7"/><path d="M22 18v-2a4 4 0 00-4-4H7"/></svg>,
          action: () => onAction('replyAll'),
        },
        {
          label: t('contextMenu.forward'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polyline points="15 17 20 12 15 7"/><path d="M4 18v-2a4 4 0 014-4h12"/></svg>,
          action: () => onAction('forward'),
        },
        {
          // The original as an .eml with all its headers, e.g. for SpamCop (#466).
          label: t('contextMenu.forwardAsAttachment'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/></svg>,
          action: () => onAction('forwardAsAttachment'),
        }]),
        {
          label: t('contextMenu.moveToFolder'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg>,
          action: handleMoveClick,
          keepOpen: true,
          hasSubmenu: true,
        },
        ...(!menuPolicy.archive ? [] : [{
          label: t('contextMenu.archive'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><rect x="2" y="3" width="20" height="5" rx="1"/><path d="M4 8v11a1 1 0 001 1h14a1 1 0 001-1V8"/><polyline points="9 13 12 16 15 13"/><line x1="12" y1="11" x2="12" y2="16"/></svg>,
          action: () => onAction('archive'),
        }]),
        ...(!isSnoozed(message) && menuPolicy.snooze ? [{
          label: t('contextMenu.snooze.label'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>,
          action: () => setSnoozeView(true),
          keepOpen: true,
          hasSubmenu: true,
        }] : []),
        // A snoozed message (#269): change when it comes back, with the same picker, or bring it back now.
        ...(isSnoozed(message) && menuPolicy.snooze ? [{
          label: t('contextMenu.snooze.change'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>,
          action: () => setSnoozeView(true),
          keepOpen: true,
          hasSubmenu: true,
        }, {
          label: t('contextMenu.snooze.unsnooze'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 102.13-9.36L1 10"/></svg>,
          action: () => onAction('unsnooze'),
        }] : []),
        ...(categorizationActive && menuPolicy.categorize ? [{
          label: t('contextMenu.categorize'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M20.59 13.41l-7.17 7.17a2 2 0 01-2.83 0L2 12V2h10l8.59 8.59a2 2 0 010 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>,
          action: () => setCategorizeView('message'),
          keepOpen: true,
          hasSubmenu: true,
        }] : []),
        ...(menuPolicy.tags ? [{
          label: t('tags.title'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M20.59 13.41l-7.17 7.17a2 2 0 01-2.83 0L2 12V2h10l8.59 8.59a2 2 0 010 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>,
          action: () => setPluginSubmenu(() => (onBack) => <TagMenu messageId={message.id} onBack={onBack} />),
          keepOpen: true,
          hasSubmenu: true,
        }] : []),
        // Plugin-contributed items (GTD's submenu + sidebar "Done") slot in here, exactly where the
        // GTD entries used to sit — after "Categorize", before "Create rule".
        ...pluginActionItems,
        ...(!menuPolicy.rules ? [] : [{
          label: t('contextMenu.createRule'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg>,
          action: () => onAction('createRuleFromMessage'),
        },
        {
          label: t('contextMenu.addToBlockList'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></svg>,
          action: () => onAction('addToBlockList'),
        }]),
        // Spam / ham are only shown when there's a real destination for the
        // action: "Mark as Spam" when the message isn't already in a spam-like
        // folder, "Mark as Not Spam" when it is. They live next to "Move to
        // folder" so the antispam workflow stays discoverable.
        ...(spamFolderPaths.size > 0 && !inSpamFolder && menuPolicy.spam ? [{
          label: t('contextMenu.markAsSpam'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M12 3L4 7v5c0 5 3.5 9.3 8 10.3C16.5 21.3 20 17 20 12V7L12 3z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>,
          action: () => onAction('markSpam'),
        }] : []),
        ...(inSpamFolder && menuPolicy.spam ? [{
          label: t('contextMenu.markAsHam'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M12 3L4 7v5c0 5 3.5 9.3 8 10.3C16.5 21.3 20 17 20 12V7L12 3z"/><polyline points="9 12 11 14 15 10"/></svg>,
          action: () => onAction('markHam'),
        }] : []),
      ]
    },
    ...(!(menuPolicy.copy || menuPolicy.viewHeaders) ? [] : [{
      group: 'Copy',
      actions: [
        {
          label: t('contextMenu.copySubject'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg>,
          action: () => { copyToClipboard(message.subject || ''); onAction('copy'); },
        },
        {
          label: t('contextMenu.copySender'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg>,
          action: () => { copyToClipboard(message.from_email || ''); onAction('copy'); },
        },
        {
          // Durable permalink to this email: keyed on the stable Message-ID header (falls back to
          // the volatile row UUID only when absent) so it survives the message moving folders /
          // being re-synced. Resolved by /?m= on load — see MailApp deep-link handling (#270, #375).
          label: t('contextMenu.copyLink'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>,
          action: () => {
            const ref = message.message_id || message.id;
            if (ref) copyToClipboard(`${window.location.origin}/?m=${encodeURIComponent(ref)}`);
            onAction('copy');
          },
        },
      ]
    },
    {
      group: 'View',
      actions: [
        {
          label: t('contextMenu.viewHeaders'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>,
          action: async () => {
            try {
              setHeaderMessage(await resolveContextMenuMessage(message, variant, api.resolveMessage));
            } catch (err) {
              console.error('Message header resolution failed:', err.message);
            }
          },
          keepOpen: true,
        },
        {
          // Raw RFC 822 source as an .eml file (#381). Resolved like View headers, so GTD rows
          // download the current copy of the message rather than a stale row.
          label: t('message.downloadEml'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>,
          action: async () => {
            try {
              const resolved = await resolveContextMenuMessage(message, variant, api.resolveMessage);
              downloadEml(resolved?.id);
            } catch (err) {
              console.error('Message resolution for .eml download failed:', err.message);
            }
          },
        },
      ]
    }]),
    {
      group: 'Danger',
      actions: [
        {
          label: t('contextMenu.delete'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a1 1 0 011-1h4a1 1 0 011 1v2"/></svg>,
          action: () => onAction('delete'),
          danger: true,
        },
      ]
    },
  ];

  return (
    <>
      <div onClick={onClose} aria-hidden style={{ position: 'fixed', inset: 0, zIndex: 3999 }} />
      <div
        ref={menuRef}
        onClick={e => e.stopPropagation()}
        style={{
          background: 'var(--bg-elevated)',
          border: '1px solid var(--border)',
          borderRadius: 10, zIndex: 4000,
          boxShadow: 'var(--shadow-modal)',
          overflowX: 'hidden', overflowY: 'auto',
          // Mobile: a left-anchored, vertically-centered slide-out panel so the
          // (often long) menu clears the notch/Dynamic Island top and bottom.
          // Desktop: positioned at the clamped tap point.
          ...(isMobile ? {
            position: 'fixed',
            left: 'calc(env(safe-area-inset-left, 0px) + 12px)',
            // Center within the SAFE area, not the raw viewport: with
            // viewport-fit=cover the island (top inset) is taller than the home
            // indicator (bottom inset), so a plain 50% sits visibly too high.
            top: 'calc(50% + (var(--sat) - var(--sab)) / 2)',
            transform: 'translateY(-50%)',
            // Viewport units are not scaled by the font-size wrapper, so they are
            // divided by its scale (#777).
            width: `min(340px, ${descaleCss('100vw - 24px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)')})`,
            maxHeight: descaleCss('min(80vh, 100vh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 24px)'),
            animation: 'contextMenuSlideIn 0.18s ease',
          } : {
            position: 'fixed', left: pos.x, top: pos.y,
            width: 320, maxHeight: descaleCss('100vh - 8px'),
            animation: 'contextMenuIn 0.12s ease',
          }),
        }}
      >
        <style>{`
          @keyframes contextMenuIn {
            from { opacity: 0; transform: scale(0.95) translateY(-4px); }
            to   { opacity: 1; transform: scale(1) translateY(0); }
          }
          @keyframes contextMenuSlideIn {
            from { opacity: 0; transform: translate(-16px, -50%); }
            to   { opacity: 1; transform: translate(0, -50%); }
          }
        `}</style>

        {!isMessagePane && (
          <div style={{
            padding: '10px 14px 8px',
            borderBottom: '1px solid var(--border-subtle)',
          }}>
            <div style={{
              fontSize: 12, fontWeight: 500, color: 'var(--text-primary)',
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>
              {message.subject || t('common.noSubject')}
            </div>
            <div style={{
              fontSize: 11, color: 'var(--text-tertiary)', marginTop: 2,
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>
              {message.from_name
                ? `${message.from_name} <${message.from_email}>`
                : message.from_email}
            </div>
          </div>
        )}

        {pluginSubmenu ? (
          // A plugin item opened its own submenu (e.g. GTD's classify/remove list). It renders its
          // own back row; onBack returns to the item list.
          pluginSubmenu(() => setPluginSubmenu(null))
        ) : findAllByView ? (
          <>
            <div
              onClick={() => setFindAllByView(false)}
              style={{
                display: 'flex', alignItems: 'center', gap: 8,
                padding: '8px 14px', cursor: 'pointer',
                borderBottom: '1px solid var(--border-subtle)',
                color: 'var(--text-secondary)', fontSize: 12,
              }}
              onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-hover)'}
              onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <polyline points="15 18 9 12 15 6"/>
              </svg>
              {t('contextMenu.findAllBy')}
            </div>
            <MenuItem
              label={t('messageList.sortSender')}
              disabled={!message.account_id || !String(message.from_email || '').trim()}
              onClick={() => handleFindAllBy('from')}
            />
            <MenuItem
              label={t('messageList.sortSubject')}
              disabled={!message.account_id || !String(message.subject || '').trim()}
              onClick={() => handleFindAllBy('subject')}
            />
          </>
        ) : categorizeView ? ((() => {
          // "Always for this sender/domain" needs an address to match on (#490).
          const sender = String(message.from_email || '').trim().toLowerCase();
          const at = sender.lastIndexOf('@');
          const domain = at > 0 && at < sender.length - 1 ? sender.slice(at) : '';
          const scoped = categorizeView === 'sender' || categorizeView === 'domain';
          const backRow = (label, onClick) => (
            <div
              onClick={onClick}
              style={{
                display: 'flex', alignItems: 'center', gap: 8,
                padding: '8px 14px', cursor: 'pointer',
                borderBottom: '1px solid var(--border-subtle)',
                color: 'var(--text-secondary)', fontSize: 12,
                overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis',
              }}
              onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-hover)'}
              onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" style={{ flexShrink: 0 }}>
                <polyline points="15 18 9 12 15 6"/>
              </svg>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</span>
            </div>
          );
          const row = (key, label, onClick, { current = false, submenu = false } = {}) => (
            <div
              key={key}
              onClick={current ? undefined : onClick}
              style={{
                display: 'flex', alignItems: 'center', gap: 10,
                padding: '7px 14px', cursor: current ? 'default' : 'pointer',
                fontSize: 13, color: current ? 'var(--text-tertiary)' : 'var(--text-primary)',
              }}
              onMouseEnter={e => { if (!current) e.currentTarget.style.background = 'var(--bg-hover)'; }}
              onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
            >
              <span style={{ flex: 1 }}>{label}</span>
              {current && (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="2.5">
                  <polyline points="20 6 9 17 4 12"/>
                </svg>
              )}
              {submenu && (
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="2.5">
                  <polyline points="9 18 15 12 9 6"/>
                </svg>
              )}
            </div>
          );
          if (scoped) {
            const value = categorizeView === 'sender' ? sender : domain;
            return (
              <>
                {backRow(t('contextMenu.categoryAlwaysFor', { value }), () => setCategorizeView('message'))}
                {CATEGORIES.map(cat => row(cat, t(`messageList.categories.${cat}`), () => {
                  onAction('setCategoryAlways', { scope: categorizeView, category: cat });
                  onClose();
                }))}
              </>
            );
          }
          return (
            <>
              {backRow(t('contextMenu.categorize'), () => setCategorizeView(false))}
              {CATEGORIES.map(cat => row(cat, t(`messageList.categories.${cat}`), () => {
                onAction('setCategory', cat);
                onClose();
              }, { current: (message.category || 'primary') === cat }))}
              {sender && domain && (
                <>
                  <div style={{ height: 1, background: 'var(--border-subtle)', margin: '3px 0' }} />
                  {row('always-sender', t('contextMenu.categoryAlwaysSender'), () => setCategorizeView('sender'), { submenu: true })}
                  {row('always-domain', t('contextMenu.categoryAlwaysDomain'), () => setCategorizeView('domain'), { submenu: true })}
                </>
              )}
            </>
          );
        })()
        ) : snoozeView ? (
          customSnoozeView ? (
            /* Custom date/time picker */
            <>
              <div
                onClick={() => setCustomSnoozeView(false)}
                style={{
                  display: 'flex', alignItems: 'center', gap: 8,
                  padding: '8px 14px', cursor: 'pointer',
                  borderBottom: '1px solid var(--border-subtle)',
                  color: 'var(--text-secondary)', fontSize: 12,
                }}
                onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-hover)'}
                onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <polyline points="15 18 9 12 15 6"/>
                </svg>
                {t('contextMenu.snooze.label')}
              </div>
              <div style={{ padding: '10px 14px 12px' }}>
                <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                  <input
                    type="date"
                    value={customDate}
                    min={snoozeMinDate()}
                    max={snoozeMaxDate()}
                    onChange={e => setCustomDate(e.target.value)}
                    style={{
                      flex: 1, background: 'var(--bg-hover)', border: '1px solid var(--border)',
                      borderRadius: 6, color: 'var(--text-primary)', fontSize: 12,
                      padding: '5px 6px', outline: 'none', colorScheme: 'dark light',
                    }}
                  />
                  <input
                    type="time"
                    value={customTime}
                    onChange={e => setCustomTime(e.target.value)}
                    style={{
                      width: 80, background: 'var(--bg-hover)', border: '1px solid var(--border)',
                      borderRadius: 6, color: 'var(--text-primary)', fontSize: 12,
                      padding: '5px 6px', outline: 'none', colorScheme: 'dark light',
                    }}
                  />
                </div>
                <button
                  disabled={!customUntilOk}
                  onClick={() => {
                    const d = snoozeCustomUntil(customDate, customTime);
                    if (!d || snoozeTooFar(d)) return;
                    onAction(snoozeAction, d.toISOString());
                    onClose();
                  }}
                  style={{
                    width: '100%', background: 'var(--accent)', color: 'var(--accent-text)',
                    border: 'none', borderRadius: 6, padding: '7px 0',
                    fontSize: 13, fontWeight: 500, cursor: 'pointer',
                    opacity: customUntilOk ? 1 : 0.5,
                  }}
                >
                  {t('contextMenu.snooze.label')}
                </button>
              </div>
            </>
          ) : (
            /* Snooze preset picker */
            <>
              <div
                onClick={() => setSnoozeView(false)}
                style={{
                  display: 'flex', alignItems: 'center', gap: 8,
                  padding: '8px 14px', cursor: 'pointer',
                  borderBottom: '1px solid var(--border-subtle)',
                  color: 'var(--text-secondary)', fontSize: 12,
                }}
                onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-hover)'}
                onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <polyline points="15 18 9 12 15 6"/>
                </svg>
                {t(snoozeAction === 'changeSnooze' ? 'contextMenu.snooze.change' : 'contextMenu.snooze.label')}
              </div>
              {[
                {
                  label: t('contextMenu.snooze.threeHours'),
                  getDate: () => { const d = new Date(); d.setHours(d.getHours() + 3); return d; },
                },
                {
                  label: t('contextMenu.snooze.tomorrowMorning'),
                  getDate: () => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d; },
                },
                {
                  label: t('contextMenu.snooze.nextWeek'),
                  getDate: () => nextWeekStart(new Date(), firstDayOfWeek(browserLocale())),
                },
              ].map(({ label, getDate }) => (
                <div
                  key={label}
                  onClick={() => { onAction(snoozeAction, getDate().toISOString()); onClose(); }}
                  style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 14px', cursor: 'pointer', fontSize: 13, color: 'var(--text-primary)' }}
                  onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-hover)'}
                  onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                  {label}
                </div>
              ))}
              <div
                onClick={() => {
                  setCustomDate(snoozeDefaultDate());
                  setCustomTime(SNOOZE_DEFAULT_TIME);
                  setCustomSnoozeView(true);
                }}
                style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 14px', cursor: 'pointer', fontSize: 13, color: 'var(--text-primary)' }}
                onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-hover)'}
                onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
                {t('contextMenu.snooze.custom')}
              </div>
            </>
          )
        ) : moveView ? (
          /* Folder picker view: the arrow keys and Enter work it too (#849) */
          <div ref={movePickerRef} onKeyDown={e => pickerKeyDown(e, movePickerRef.current, { onType: ch => setFolderSearch(q => q + ch) })}>
            {defaultMoveView ? (
              <div style={{
                padding: '8px 14px',
                borderBottom: '1px solid var(--border-subtle)',
                fontSize: 11, fontWeight: 600,
                color: 'var(--text-tertiary)',
                textTransform: 'uppercase',
                letterSpacing: '0.06em',
              }}>
                {t('contextMenu.folders.back')}
              </div>
            ) : (
              <div
                onClick={() => setMoveView(false)}
                style={{
                  display: 'flex', alignItems: 'center', gap: 8,
                  padding: '8px 14px', cursor: 'pointer',
                  borderBottom: '1px solid var(--border-subtle)',
                  color: 'var(--text-secondary)', fontSize: 12,
                }}
                onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-hover)'}
                onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <polyline points="15 18 9 12 15 6"/>
                </svg>
                {t('contextMenu.folders.back')}
              </div>
            )}
            <div style={{ padding: '6px 8px', borderBottom: '1px solid var(--border-subtle)' }}>
              <input
                autoFocus={!isMobile}
                value={folderSearch}
                onChange={e => setFolderSearch(e.target.value)}
                placeholder={t('contextMenu.folders.search')}
                style={{
                  width: '100%', boxSizing: 'border-box',
                  padding: '5px 8px', fontSize: 12,
                  background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
                  borderRadius: 5, color: 'var(--text-primary)',
                  outline: 'none',
                }}
              />
            </div>
            <div style={{ maxHeight: 240, overflow: 'auto' }}>
              {moveFoldersLoading ? (
                <div style={{ padding: '12px 14px', color: 'var(--text-tertiary)', fontSize: 12 }}>
                  {t('contextMenu.folders.loading')}
                </div>
              ) : (() => {
                const sections = buildMovePickerSections({
                  folders: moveFolders || [], recents: recentFolders, favorites: favoriteFolders,
                  pluginSections: movePluginSections, accountId: message.account_id,
                  currentFolder: message.folder, query: folderSearch,
                });
                const foldersEmpty = movePickerFoldersEmpty(sections, moveFolders);
                const rendered = sections.map((section, i) => {
                  const heading = movePickerSectionHeading(section, t);
                  return (
                    <Fragment key={section.key}>
                      {heading && (
                        <div style={{ padding: '5px 14px 3px', color: 'var(--text-tertiary)', fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                          {heading}
                        </div>
                      )}
                      {section.rows.map(row => row.kind === 'action' ? (
                        <FolderMenuItem
                          kind="action"
                          key={`action-${row.item.key}`}
                          icon={row.item.renderIcon(13)}
                          label={row.item.label}
                          onClick={() => runMovePickerAction(row.item, onClose)}
                        />
                      ) : (
                        <FolderMenuItem
                          kind="folder"
                          key={row.folder.path}
                          folder={row.folder}
                          onClick={() => { onAction('moveTo', row.folder.path); onClose(); }}
                        />
                      ))}
                      {(i < sections.length - 1 || foldersEmpty) && <div style={{ height: 1, background: 'var(--border-subtle)', margin: '3px 0' }} />}
                    </Fragment>
                  );
                });
                return (
                  <>
                    {rendered}
                    {foldersEmpty && (
                      <div style={{ padding: '12px 14px', color: 'var(--text-tertiary)', fontSize: 12 }}>
                        {t('contextMenu.folders.empty')}
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
          </div>
        ) : (
          /* Normal groups */
          <>
            {items.map((group, gi) => (
              <div key={gi}>
                {gi > 0 && <div style={{ height: 1, background: 'var(--border-subtle)', margin: '3px 0' }} />}
                {group.actions.map((item, ai) => (
                  <MenuItem
                    key={ai}
                    icon={item.icon}
                    label={item.label}
                    danger={item.danger}
                    disabled={item.disabled}
                    hasSubmenu={item.hasSubmenu}
                    onClick={() => {
                      if (item.disabled) return;
                      item.action();
                      if (!item.keepOpen) onClose();
                    }}
                  />
                ))}
              </div>
            ))}
            <div style={{ height: 4 }} />
          </>
        )}
      </div>

      {headerMessage && (
        <MessageHeaderModal
          messageId={headerMessage.id}
          subject={headerMessage.subject}
          onClose={() => { setHeaderMessage(null); onClose(); }}
        />
      )}
    </>
  );
}

function MenuItem({ icon, label, onClick, danger, hasSubmenu, disabled }) {
  const [hov, setHov] = useState(false);
  return (
    <div
      onClick={onClick}
      onMouseEnter={() => setHov(true)}
      onMouseLeave={() => setHov(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: 10,
        padding: '7px 14px', cursor: disabled ? 'default' : 'pointer',
        background: hov && !disabled ? (danger ? 'rgba(248,113,113,0.08)' : 'var(--bg-hover)') : 'transparent',
        color: disabled ? 'var(--text-tertiary)' : danger ? (hov ? 'var(--red)' : 'var(--text-secondary)') : 'var(--text-primary)',
        transition: 'background 0.08s, color 0.08s',
        fontSize: 13,
        opacity: disabled ? 0.55 : 1,
      }}
    >
      <span style={{ flexShrink: 0, color: danger && hov ? 'var(--red)' : 'var(--text-tertiary)', display: 'flex' }}>
        {icon}
      </span>
      <span style={{ flex: 1 }}>{label}</span>
      {hasSubmenu && (
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="2.5">
          <polyline points="9 18 15 12 9 6"/>
        </svg>
      )}
    </div>
  );
}

function FolderMenuItem({ folder, icon: iconOverride, label, onClick, kind }) {
  const [hov, setHov] = useState(false);
  const su = (folder?.special_use || '').toLowerCase();
  const icon = iconOverride ? iconOverride
    : su.includes('sent')
    ? <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
    : su.includes('trash')
    ? <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a1 1 0 011-1h4a1 1 0 011 1v2"/></svg>
    : su.includes('draft')
    ? <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 013 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
    : su.includes('spam') || su.includes('junk')
    ? <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
    : <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg>;

  return (
    <div
      onClick={onClick}
      data-picker-row={kind}
      tabIndex={kind ? -1 : undefined}
      onMouseEnter={() => setHov(true)}
      onMouseLeave={() => setHov(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: 10,
        padding: '7px 14px', cursor: 'pointer',
        background: hov ? 'var(--bg-hover)' : 'transparent',
        color: 'var(--text-primary)',
        transition: 'background 0.08s',
        fontSize: 13,
      }}
    >
      <span style={{ flexShrink: 0, color: 'var(--text-tertiary)', display: 'flex' }}>{icon}</span>
      {folder ? <FolderPathLabel folder={folder} label={folder.favoriteLabel} /> : <FolderPathLabel label={label} />}
    </div>
  );
}
