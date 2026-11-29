import { useState, useEffect, useRef, useCallback } from 'react';
import AccountMark from './AccountMark.jsx';
import { useTranslation } from 'react-i18next';
import { useStore } from '../store/index.js';
import { totalBadge, unreadBadge } from '../utils/unreadBadge.js';
import { api } from '../utils/api.js';
import { inboxMoveDelta } from '../utils/inboxBadge.js';
import { resolveThreadMessages } from '../utils/threadActions.js';
import { keepDraftsApart } from '../utils/conversationActions.js';
import { folderDisplayName, folderDisplayNameForPath, folderRole } from '../utils/folderDisplay.js';
import {
  activateOnKey,
  buildFolderTree,
  subtreeUnread,
  collapsedTooltip,
  FOLDER_ORDER_DRAG_TYPE,
  folderDropPosition,
  hasRenderedInbox,
  existingHiddenPaths,
  moveHiddenPaths,
  normalizeFolderOrder,
  resolveFolderOrderDrop,
  splitMessageDrop,
} from '../utils/sidebar.js';
import { useMobile } from '../hooks/useMobile.js';
import LogoMark from './LogoMark.jsx';
import ProfileModal from './ProfileModal.jsx';
import { useUiScale, descale } from '../hooks/useUiScale.js';
import { SNOOZED_FOLDER } from '../utils/snoozeActions.js';
import { SCHEDULED_VIEW } from '../utils/scheduledCompose.js';
import { SendLaterIcon } from './SendLater.jsx';
import { describeAccountError, needsSignIn } from '../utils/accountErrors.js';
import { holdUndoable, releaseUndoable, UNDO_COMMIT_DELAY_MS } from '../utils/undoableAction.js';
import {
  AGGREGATE_ROLES, STARRED_VIEW, accountLabels, accountRoles, aggregateAccounts, aggregateTargets, combinedBadge, labelKeyDisplay,
  labelToken, mergedLabelTree, parseScopeToken, roleToken, targetFolders,
} from '../utils/mailboxScope.js';

const ICONS = {
  snoozed: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
      <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
    </svg>
  ),
  inbox: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
      <polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/>
      <path d="M5.45 5.11L2 12v6a2 2 0 002 2h16a2 2 0 002-2v-6l-3.45-6.89A2 2 0 0016.76 4H7.24a2 2 0 00-1.79 1.11z"/>
    </svg>
  ),
  sent: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
      <line x1="22" y1="2" x2="11" y2="13"/>
      <polygon points="22 2 15 22 11 13 2 9 22 2"/>
    </svg>
  ),
  drafts: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
      <path d="M12 20h9"/>
      <path d="M16.5 3.5a2.121 2.121 0 013 3L7 19l-4 1 1-4L16.5 3.5z"/>
    </svg>
  ),
  trash: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
      <polyline points="3 6 5 6 21 6"/>
      <path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a1 1 0 011-1h4a1 1 0 011 1v2"/>
    </svg>
  ),
  spam: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
      <path d="M12 3L4 7v5c0 5 3.5 9.3 8 10.3C16.5 21.3 20 17 20 12V7L12 3z"/>
      <line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="16" x2="12.01" y2="16"/>
    </svg>
  ),
  folder: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
      <path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/>
    </svg>
  ),
  star: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
    </svg>
  ),
  settings: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
      <circle cx="12" cy="12" r="3"/>
      <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/>
    </svg>
  ),
  compose: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
      <path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/>
      <path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/>
    </svg>
  ),
  logout: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
      <path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/>
      <polyline points="16 17 21 12 16 7"/>
      <line x1="21" y1="12" x2="9" y2="12"/>
    </svg>
  ),
  contacts: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
      <path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/>
      <circle cx="9" cy="7" r="4"/>
      <path d="M23 21v-2a4 4 0 00-3-3.87"/>
      <path d="M16 3.13a4 4 0 010 7.75"/>
    </svg>
  ),
};

function folderIcon(path, specialUse, folderMappings) {
  const p = (path || '').toLowerCase();
  const s = (specialUse || '').toLowerCase();
  if (s.includes('sent') || p.includes('sent') || folderMappings?.sent === path) return ICONS.sent;
  if (s.includes('drafts') || p.includes('draft') || folderMappings?.drafts === path) return ICONS.drafts;
  if (s.includes('trash') || p.includes('trash') || p.includes('deleted') || folderMappings?.trash === path) return ICONS.trash;
  if (s.includes('junk') || s.includes('spam') || p.includes('spam') || p.includes('junk') || folderMappings?.spam === path) return ICONS.spam;
  if (s.includes('flagged') || p.includes('starred')) return ICONS.star;
  if (p === 'inbox') return ICONS.inbox;
  return ICONS.folder;
}

// Folders that should not be renamed or deleted
function isProtectedFolder(folder, folderMappings) {
  const p = (folder.path || '').toLowerCase();
  const s = (folder.special_use || '').toLowerCase();
  if (folderMappings && Object.values(folderMappings).includes(folder.path)) return true;
  return (
    p === 'inbox' ||
    s.includes('sent') || s.includes('draft') || s.includes('trash') ||
    s.includes('junk') || s.includes('spam') || s.includes('archive') ||
    s.includes('flagged') || s.includes('all') ||
    p.includes('trash') || p.includes('deleted') ||
    p.startsWith('[gmail]/')
  );
}

// ─── Sidebar context menu (folders + accounts) ────────────────────────────────
function SidebarCtxMenu({ x, y, items, title, subtitle, onClose }) {
  const menuRef = useRef(null);
  const uiScale = useUiScale();
  const [pos, setPos] = useState({ x, y });

  useEffect(() => {
    if (!menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    setPos({
      x: x + rect.width > vw ? Math.max(0, x - rect.width) : x,
      y: y + rect.height > vh ? Math.max(0, y - rect.height) : y,
    });
  }, [x, y]);

  // Keep a ref so the listener registered once on mount always calls the latest onClose
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; }, [onClose]);

  useEffect(() => {
    const handleMouseDown = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) onCloseRef.current();
    };
    const handleKey = (e) => { if (e.key === 'Escape') onCloseRef.current(); };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKey);
    };
  }, []);

  return (
    <div
      ref={menuRef}
      style={{
        position: 'fixed', left: descale(pos.x, uiScale), top: descale(pos.y, uiScale),
        background: 'var(--bg-elevated)',
        border: '1px solid var(--border)',
        borderRadius: 10, zIndex: 4000,
        boxShadow: 'var(--shadow-modal)',
        minWidth: 210, overflow: 'hidden',
        animation: 'ctxIn 0.1s ease',
      }}
    >
      <style>{`
        @keyframes ctxIn {
          from { opacity: 0; transform: scale(0.96) translateY(-3px); }
          to   { opacity: 1; transform: scale(1) translateY(0); }
        }
      `}</style>

      {/* Header */}
      {(title || subtitle) && (
        <div style={{
          padding: '9px 13px 7px',
          borderBottom: '1px solid var(--border-subtle)',
        }}>
          {title && (
            <div style={{
              fontSize: 12, fontWeight: 600, color: 'var(--text-primary)',
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>
              {title}
            </div>
          )}
          {subtitle && (
            <div style={{
              fontSize: 11, color: 'var(--text-tertiary)', marginTop: 1,
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>
              {subtitle}
            </div>
          )}
        </div>
      )}

      <div style={{ padding: '4px 0' }}>
        {items.map((item, i) => {
          if (item.separator) {
            return <div key={i} style={{ height: 1, background: 'var(--border-subtle)', margin: '3px 0' }} />;
          }
          return (
            <CtxMenuItem
              key={i}
              icon={item.icon}
              label={item.label}
              danger={item.danger}
              disabled={item.disabled}
              onClick={() => {
                item.action();
                if (!item.keepOpen) onClose();
              }}
            />
          );
        })}
      </div>
    </div>
  );
}

function CtxMenuItem({ icon, label, onClick, danger, disabled }) {
  const [hov, setHov] = useState(false);
  return (
    <div
      onClick={disabled ? undefined : onClick}
      onMouseEnter={() => !disabled && setHov(true)}
      onMouseLeave={() => setHov(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: 9,
        padding: '6px 13px', cursor: disabled ? 'default' : 'pointer',
        background: hov ? (danger ? 'rgba(248,113,113,0.08)' : 'var(--bg-hover)') : 'transparent',
        color: disabled
          ? 'var(--text-tertiary)'
          : danger ? (hov ? 'var(--red)' : 'var(--text-secondary)') : 'var(--text-primary)',
        transition: 'background 0.08s, color 0.08s',
        fontSize: 13, opacity: disabled ? 0.5 : 1,
      }}
    >
      <span style={{
        flexShrink: 0, display: 'flex',
        color: disabled ? 'var(--text-tertiary)' : (danger && hov ? 'var(--red)' : 'var(--text-tertiary)'),
      }}>
        {icon}
      </span>
      {label}
    </div>
  );
}

// ─── Main Sidebar ─────────────────────────────────────────────────────────────
// A folder row's badge: its unread count, or for Drafts how many drafts it holds (#643), outlined
// rather than filled so it doesn't read as unread mail.
function folderBadge(folder, folderMappings, t) {
  if (!folder) return null;
  const counts = { known: folder.counts_known !== false, stale: folder.counts_stale };
  if (folderRole(folder, folderMappings) === 'drafts') {
    const b = totalBadge({ count: folder.total_count, ...counts });
    return b && { ...b, title: t('sidebar.draftsTotal', { n: folder.total_count }) };
  }
  return unreadBadge({ count: folder.unread_count, ...counts, observedAt: folder.server_counts_at });
}

function badgeStyle(badge) {
  return badge.total
    ? { fontSize: 10, color: 'var(--text-tertiary)', border: '1px solid var(--border)', padding: '0 4px', borderRadius: 8 }
    : { fontSize: 10, color: 'var(--text-tertiary)', background: 'var(--bg-elevated)', padding: '1px 5px', borderRadius: 8 };
}

export default function Sidebar() {
  const { t } = useTranslation();
  const uiScale = useUiScale();
  const {
    accounts, unreadCounts, selectedAccountId, selectedFolder,
    setSelectedAccount, setShowAdmin, setAdminTab, setAccountsIntent, openCompose,
    folders, setFolders, folderLoadErrors, setFolderLoadError, setAccounts, user, signOut, lockScreen, sidebarCollapsed: sidebarCollapsedPref, toggleSidebar,
    blockRemoteImages, setBlockRemoteImages, setMobileSidebarOpen, addNotification,
    searchAllFolders, setSearchAllFolders,
    hiddenFolders, setHiddenFolders,
    folderOrder, setFolderOrder,
    favoriteFolders, addFavoriteFolder, removeFavoriteFolder, renameFavoriteFolder, reorderFavoriteFolders,
    expandedAccounts, setExpandedAccounts,
    collapsedFolders, toggleCollapsedFolder,
    accountsReady,
    sidebarWidth,
    isSidebarResizing,
    showContacts, setShowContacts,
  } = useStore();

  const isMobile = useMobile();
  // On mobile the sidebar is always expanded (shown as an overlay drawer)
  const sidebarCollapsed = isMobile ? false : sidebarCollapsedPref;
  // Gmail's own sidebar on a desktop (#781); a phone keeps MailFlow's drawer.
  const gmailNav = useStore(s => s.layout === 'gmail') && !isMobile;
  const [gmailMenu, setGmailMenu] = useState(null);

  // Close the mobile drawer whenever the user navigates to a different folder/account
  useEffect(() => {
    if (isMobile) setMobileSidebarOpen(false);
  }, [selectedAccountId, selectedFolder]); // eslint-disable-line react-hooks/exhaustive-deps

  const [msgDragTarget, setMsgDragTarget] = useState(null);
  const [folderDrag, setFolderDrag] = useState(null);
  const [folderDropTarget, setFolderDropTarget] = useState(null);

  const clearFolderDrag = useCallback(() => {
    setFolderDrag(null);
    setFolderDropTarget(null);
  }, []);

  // Clear any stale drag state when a drag operation ends anywhere on the page.
  useEffect(() => {
    const clear = () => {
      setMsgDragTarget(null);
      clearFolderDrag();
    };
    document.addEventListener('dragend', clear);
    return () => document.removeEventListener('dragend', clear);
  }, [clearFolderDrag]);

  const handleMsgDrop = useCallback(async (e, targetAccountId, targetFolder) => {
    e.preventDefault();
    setMsgDragTarget(null);
    const raw = e.dataTransfer.getData('application/x-mailflow-message');
    if (!raw) return;
    let payload;
    try { payload = JSON.parse(raw); } catch { return; }
    const state = useStore.getState();
    const pool = [...state.messages, ...state.searchResults];
    const notifyOtherAccount = () => state.addNotification({ title: t('messageList.bulkMoved.otherAccount') });

    // `msgs` are the rows the list hides and puts back; `movedIds` are what the server is asked
    // to move. They are the same thing for ordinary rows and deliberately differ for a thread:
    // one visible row stands for messages that were never loaded, so the ids come from the
    // server while the row is the only thing there is to restore.
    let msgs;
    let movedIds;
    if (payload.threadId) {
      const row = pool.find(m => m.id === payload.messageId);
      if (!row) return;
      if (row.account_id !== targetAccountId) {
        notifyOtherAccount();
        return;
      }
      let threadMsgs;
      try {
        // The server decides what a thread contains, never the expansion-time cache — a thread
        // gains messages while you look at it, and a stale list moves some and strands the rest.
        // See utils/threadActions.js.
        threadMsgs = await resolveThreadMessages({
          message: row,
          isThreadRow: true,
          fetchThread: () => api.getThread(payload.threadId, payload.threadFolder, payload.threadUnified),
        });
      } catch (err) {
        console.error('Failed to load thread for move:', err.message);
        state.addNotification({ title: t('message.moved.failTitle'), body: t('message.moved.failBody') });
        return;
      }
      // A folder path is account-specific, and a thread can span accounts (and always includes
      // Sent copies), so scope the move to the dragged row's account exactly as the context-menu
      // move does — the server silently skips messages whose account lacks the destination.
      movedIds = [...new Set(
        keepDraftsApart(threadMsgs, row.id).filter(m => m?.account_id === row.account_id).map(m => m.id).filter(Boolean)
      )];
      if (!movedIds.length) movedIds = [row.id];
      msgs = [row];
    } else {
      const ids = payload.messageIds ?? [payload.messageId];
      const drop = splitMessageDrop(
        ids.map(id => pool.find(m => m.id === id)).filter(m => m != null),
        targetAccountId,
        targetFolder,
      );
      if (drop.otherAccount > 0) notifyOtherAccount();
      msgs = drop.moving;
      movedIds = msgs.map(m => m.id);
    }
    if (!msgs.length) return;
    // Down for unread mail leaving INBOX, up for unread mail dropped into it (inboxBadge.js).
    const moveDelta = new Map(msgs.map(msg => [msg.id, inboxMoveDelta(msg, targetFolder)]));
    msgs.forEach(msg => {
      state.removeMessage(msg.id);
      state.adjustUnread(msg.account_id, moveDelta.get(msg.id), { undoable: true });
    });
    let undone = false;
    const timer = holdUndoable(async () => {
      if (undone) return;
      try {
        const result = await api.bulkMove(movedIds, targetFolder);
        const movedSet = new Set(result.moved ?? []);
        const failedIds = movedIds.filter(id => !movedSet.has(id));
        // A thread's single row stands for every id in the move, so any failure puts that row
        // back. Ordinary rows still restore only the ones that actually failed.
        const failedMsgs = payload.threadId
          ? (failedIds.length > 0 ? msgs : [])
          : msgs.filter(m => !movedSet.has(m.id));
        const s = useStore.getState();
        if (failedMsgs.length > 0) {
          s.restoreMessages(failedMsgs);
          failedMsgs.forEach(m => s.adjustUnread(m.account_id, -moveDelta.get(m.id)));
          s.addNotification({ title: t('messageList.bulkMoved.failTitle'), body: t('messageList.bulkMoved.failBody', { count: failedIds.length }) });
        } else {
          s.recordRecentFolder({ accountId: msgs[0].account_id, path: targetFolder });
        }
      } catch {
        const s = useStore.getState();
        s.restoreMessages(msgs);
        msgs.forEach(m => s.adjustUnread(m.account_id, -moveDelta.get(m.id)));
        s.addNotification({ title: t('messageList.bulkMoved.failTitle'), body: t('messageList.bulkMoved.failBody', { count: movedIds.length }) });
      }
    }, UNDO_COMMIT_DELAY_MS);
    state.addNotification({
      title: t('messageList.bulkMoved.title', { count: msgs.length }),
      body: targetFolder,
      onUndo: () => {
        // Already sent (a flush, as the page went into the back-forward cache): nothing to undo.
        if (!releaseUndoable(timer)) return;
        undone = true;
        const s = useStore.getState();
        s.restoreMessages(msgs);
        msgs.forEach(m => s.adjustUnread(m.account_id, -moveDelta.get(m.id)));
      },
    });
  }, [t]);

  const [showProfile, setShowProfile] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [userMenuPos, setUserMenuPos] = useState({ bottom: 0, left: 0 });
  const [bottomExpanded, setBottomExpanded] = useState(false);
  const userMenuBtnRef = useRef(null);
  const userMenuPopoverRef = useRef(null);

  // Close user menu on outside click
  useEffect(() => {
    if (!userMenuOpen) return;
    const handler = (e) => {
      if (
        userMenuBtnRef.current && !userMenuBtnRef.current.contains(e.target) &&
        userMenuPopoverRef.current && !userMenuPopoverRef.current.contains(e.target)
      ) {
        setUserMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [userMenuOpen]);

  const openUserMenu = () => {
    if (!userMenuBtnRef.current) return;
    const rect = userMenuBtnRef.current.getBoundingClientRect();
    setUserMenuPos({ bottom: window.innerHeight - rect.top + 6, left: rect.left });
    setUserMenuOpen(v => !v);
  };

  // Context menus
  const [folderCtxMenu, setFolderCtxMenu] = useState(null); // {x, y, accountId, folderObj}
  const [accountCtxMenu, setAccountCtxMenu] = useState(null); // {x, y, account}

  // Inline rename (IMAP folder)
  const [renamingFolder, setRenamingFolder] = useState(null); // {accountId, path, value}
  const renameInputRef = useRef(null);

  // Inline rename (favorite alias)
  const [renamingFav, setRenamingFav] = useState(null); // {accountId, path, value}
  const renameFavInputRef = useRef(null);

  // Drag-and-drop state for favorites reorder
  const [favDragIdx, setFavDragIdx] = useState(null);
  const [favDropIdx, setFavDropIdx] = useState(null);
  const favLongPressTimer = useRef(null);
  const favTouchStart = useRef(null); // { x, y } captured at touchstart for movement threshold

  // Inline create folder
  const [creatingFolder, setCreatingFolder] = useState(null); // {accountId}
  const [createName, setCreateName] = useState('');
  const createInputRef = useRef(null);

  // Per-account toggle to reveal hidden folders
  const [showHiddenFor, setShowHiddenFor] = useState(new Set()); // Set of accountIds
  const toggleShowHidden = useCallback((accountId) => {
    setShowHiddenFor(prev => {
      const next = new Set(prev);
      if (next.has(accountId)) next.delete(accountId); else next.add(accountId);
      return next;
    });
  }, []);

  const hideFolderFn = useCallback((accountId, path) => {
    const current = hiddenFolders[accountId] || [];
    if (current.includes(path)) return;
    setHiddenFolders({ ...hiddenFolders, [accountId]: [...current, path] });
  }, [hiddenFolders, setHiddenFolders]);

  const unhideFolderFn = useCallback((accountId, path) => {
    const current = hiddenFolders[accountId] || [];
    const next = current.filter(p => p !== path);
    const updated = { ...hiddenFolders };
    if (next.length === 0) delete updated[accountId]; else updated[accountId] = next;
    setHiddenFolders(updated);
  }, [hiddenFolders, setHiddenFolders]);

  // Keep a hidden folder hidden under the name MailFlow renamed it to, and forget one MailFlow
  // deleted, so a new folder made later with the same name is not born hidden (#694).
  const moveHiddenFolder = useCallback((accountId, oldPath, newPath) => {
    const all = useStore.getState().hiddenFolders;
    const current = all[accountId] || [];
    const next = moveHiddenPaths(current, oldPath, newPath, folders[accountId]);
    if (next.length === current.length && next.every((p, i) => p === current[i])) return;
    const updated = { ...all };
    if (next.length === 0) delete updated[accountId]; else updated[accountId] = next;
    setHiddenFolders(updated);
  }, [folders, setHiddenFolders]);

  // Share pending requests across the native tree and Gmail navigation.
  const folderLoads = useRef(new Map());
  const loadFolders = useCallback((id) => {
    if (folderLoads.current.has(id)) return folderLoads.current.get(id);
    const request = api.getFolders(id).then(data => {
      setFolders(id, data);
      setFolderLoadError(id, null);
    }).catch(err => {
      console.error('Failed to load folders:', err.message);
      setFolderLoadError(id, err.message);
    }).finally(() => folderLoads.current.delete(id));
    folderLoads.current.set(id, request);
    return request;
  }, [setFolders, setFolderLoadError]);

  // Loading state for folder ops
  const [folderOpLoading, setFolderOpLoading] = useState(false);
  const [confirmDialog, setConfirmDialog] = useState(null); // { message, onConfirm }

  const toggleAccount = (id) => {
    setExpandedAccounts(prev => ({ ...prev, [id]: !prev[id] }));
    if (!expandedAccounts[id] && !folders[id]) {
      loadFolders(id);
    }
  };

  // When accounts finish loading, fetch folders for any account that was
  // persisted as expanded OR has at least one favorited folder — the latter
  // ensures folderObj is always defined when the favorites context menu opens,
  // even if the user never expands that account's folder tree.
  useEffect(() => {
    if (!accountsReady) return;
    accounts.forEach(account => {
      const needsFolders = (expandedAccounts[account.id] || favoriteFolders.some(f => f.accountId === account.id))
        && !folders[account.id];
      if (needsFolders) {
        loadFolders(account.id);
      }
    });
  }, [accountsReady]); // eslint-disable-line react-hooks/exhaustive-deps

  // Desktop Gmail needs all accounts for its switcher; a restored mobile aggregate needs
  // only the accounts it covers. The parent stays mounted on both layouts.
  useEffect(() => {
    if (!accountsReady) return;
    const token = parseScopeToken(selectedFolder);
    const needed = gmailNav ? accounts.filter(a => a.enabled)
      : token && token.kind !== 'starred' ? aggregateAccounts(accounts) : [];
    for (const account of needed) {
      if (!folders[account.id] && !folderLoadErrors[account.id]) loadFolders(account.id);
    }
  }, [accountsReady, accounts, gmailNav, selectedFolder, folders, folderLoadErrors, loadFolders]);

  // Update-available check (#261). Reads the cached server-side status; the browser
  // never contacts GitHub. Silent on any failure.
  const [updateInfo, setUpdateInfo] = useState(null);
  useEffect(() => {
    let cancelled = false;
    fetch('/api/update')
      .then(r => (r.ok ? r.json() : null))
      .then(d => { if (!cancelled && d) setUpdateInfo(d); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const isUnified = selectedAccountId === null;
  const snoozedCount = useStore(s => s.snoozedCount);
  const scheduledCount = useStore(s => s.scheduledCount);
  const scheduledAttention = useStore(s => s.scheduledAttention);
  const isScheduledView = isUnified && selectedFolder === SCHEDULED_VIEW;

  // Focus rename/create inputs when they appear
  useEffect(() => {
    if (renamingFolder && renameInputRef.current) renameInputRef.current.focus();
  }, [renamingFolder]);
  useEffect(() => {
    if (renamingFav && renameFavInputRef.current) renameFavInputRef.current.focus();
  }, [renamingFav]);
  useEffect(() => {
    if (creatingFolder && createInputRef.current) createInputRef.current.focus();
  }, [creatingFolder]);

  // ── Folder context menu items ──────────────────────────────────────────────
  const openFolderCtxMenu = useCallback((e, accountId, folderObj) => {
    e.preventDefault();
    e.stopPropagation();
    setFolderCtxMenu({ x: e.clientX, y: e.clientY, accountId, folderObj });
    setAccountCtxMenu(null);
  }, []);

  const openAccountCtxMenu = useCallback((e, account) => {
    e.preventDefault();
    e.stopPropagation();
    setAccountCtxMenu({ x: e.clientX, y: e.clientY, account });
    setFolderCtxMenu(null);
  }, []);

  // ── Handlers ──────────────────────────────────────────────────────────────
  const handleMarkAllRead = async (accountId, folder) => {
    try {
      await api.markAllRead(accountId, folder);
      window.dispatchEvent(new CustomEvent('mailflow:refresh'));
      api.getUnreadCounts().then(counts => {
        useStore.getState().setUnreadCounts(counts);
      }).catch(() => {});
      api.getFolders(accountId).then(f => setFolders(accountId, f)).catch(() => {});
    } catch (err) { console.error('markAllRead failed:', err.message); }
  };

  const handleSyncFolder = (accountId, folder) => {
    api.syncFolder(accountId, folder).catch(err => console.error('syncFolder failed:', err.message));
  };

  const handleStartRename = (accountId, folderObj) => {
    setRenamingFolder({ accountId, path: folderObj.path, value: folderObj.name, originalName: folderObj.name });
  };

  const handleRenameSubmit = async () => {
    if (!renamingFolder || !renamingFolder.value.trim()) {
      setRenamingFolder(null);
      return;
    }
    if (renamingFolder.value.trim() === renamingFolder.originalName) {
      setRenamingFolder(null);
      return;
    }
    setFolderOpLoading(true);
    try {
      const { newPath } = await api.renameFolder(renamingFolder.accountId, renamingFolder.path, renamingFolder.value.trim());
      if (newPath) moveHiddenFolder(renamingFolder.accountId, renamingFolder.path, newPath);
      const updated = await api.getFolders(renamingFolder.accountId);
      setFolders(renamingFolder.accountId, updated);
      // If we were viewing the renamed folder, navigate to it
      if (selectedAccountId === renamingFolder.accountId && selectedFolder === renamingFolder.path) {
        setSelectedAccount(renamingFolder.accountId, newPath || 'INBOX');
      }
      setRenamingFolder(null);
    } catch (err) {
      addNotification({ title: t('sidebar.renameFailed'), body: err.message });
    } finally {
      setFolderOpLoading(false);
    }
  };

  const handleDeleteFolder = (accountId, folderPath) => {
    const account = accounts.find(a => a.id === accountId);
    const name = folderDisplayNameForPath(folderPath, t, account?.folder_mappings, folders[accountId]);
    const accountLabel = account?.name || account?.email_address || '';
    setConfirmDialog({
      message: t('sidebar.confirmDelete', { name }),
      account: accountLabel,
      onConfirm: async () => {
        try {
          await api.deleteFolder(accountId, folderPath);
          moveHiddenFolder(accountId, folderPath, null);
          const updated = await api.getFolders(accountId);
          setFolders(accountId, updated);
          if (selectedAccountId === accountId && selectedFolder === folderPath) {
            setSelectedAccount(accountId, 'INBOX');
          }
        } catch (err) {
          addNotification({ title: t('sidebar.deleteFailed'), body: err.message });
        }
      },
    });
  };

  const handleEmptyFolder = (accountId, folderPath) => {
    const account = accounts.find(a => a.id === accountId);
    // The name the folder has in the sidebar, so emptying the "Deleted Items" it labels Trash
    // asks about and reports Trash (#623).
    const name = folderDisplayNameForPath(folderPath, t, account?.folder_mappings, folders[accountId]);
    const accountLabel = account?.name || account?.email_address || '';
    setConfirmDialog({
      message: t('sidebar.confirmEmpty', { name }),
      account: accountLabel,
      onConfirm: async () => {
        try {
          // The server empties in the background now (202) and broadcasts folder_emptied when
          // done, so the UI never blocks on a large folder. Show progress; the WebSocket handler
          // refreshes the view and counts on completion (or reports failure).
          await api.emptyFolder(accountId, folderPath);
          addNotification({ title: t('sidebar.emptying', { name }) });
        } catch (err) {
          addNotification({ title: t('sidebar.emptyFailed'), body: err.message });
        }
      },
    });
  };

  const handleStartCreateFolder = (accountId) => {
    setCreatingFolder({ accountId });
    setCreateName('');
    if (!expandedAccounts[accountId]) {
      setExpandedAccounts(prev => ({ ...prev, [accountId]: true }));
      if (!folders[accountId]) {
        api.getFolders(accountId).then(f => setFolders(accountId, f)).catch(console.error);
      }
    }
  };

  const handleCreateFolderSubmit = async () => {
    if (!creatingFolder || !createName.trim()) {
      setCreatingFolder(null);
      setCreateName('');
      return;
    }
    try {
      await api.createFolder(creatingFolder.accountId, createName.trim(), creatingFolder.parentPath);
      const updated = await api.getFolders(creatingFolder.accountId);
      setFolders(creatingFolder.accountId, updated);
      setCreatingFolder(null);
      setCreateName('');
    } catch (err) {
      addNotification({ title: t('sidebar.createFailed'), body: err.message });
    }
  };

  const handleMoveAccount = useCallback(async (account, direction) => {
    const idx = accounts.findIndex(a => a.id === account.id);
    if (idx === -1) return;
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= accounts.length) return;
    const newOrder = [...accounts];
    newOrder[idx] = accounts[targetIdx];
    newOrder[targetIdx] = accounts[idx];
    setAccounts(newOrder);
    try {
      // The whole order, not the two swapped: accounts can share a position, and then the others
      // reshuffled on the next load (#695).
      await api.reorderAccounts(newOrder.map(a => a.id));
    } catch (err) {
      setAccounts(accounts);
      addNotification({ title: t('sidebar.accountMenu.moveFailed'), body: err.message });
    }
  }, [accounts, setAccounts, addNotification, t]);

  // ── Folder context menu items ──────────────────────────────────────────────
  const buildFolderMenuItems = (accountId, folderObj) => {
    // A favorite whose folder no longer exists: removing it is the one thing left to do (#784).
    if (folderObj.missing) {
      return [{
        label: t('sidebar.folderMenu.unfavorite', 'Remove from Favorites'),
        icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="var(--amber)" stroke="var(--amber)" strokeWidth="1.75"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>,
        action: () => removeFavoriteFolder({ accountId, path: folderObj.path }),
      }];
    }
    const accountForFolder = accounts.find(a => a.id === accountId);
    const isProtected = isProtectedFolder(folderObj, accountForFolder?.folder_mappings);
    const isHidden = (hiddenFolders[accountId] || []).includes(folderObj.path);
    const isFavorite = favoriteFolders.some(f => f.accountId === accountId && f.path === folderObj.path);
    return [
      {
        label: t('sidebar.folderMenu.markAllRead'),
        icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>,
        action: () => handleMarkAllRead(accountId, folderObj.path),
      },
      {
        label: t('sidebar.folderMenu.syncFolder'),
        icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg>,
        action: () => handleSyncFolder(accountId, folderObj.path),
      },
      { separator: true },
      {
        label: isFavorite ? t('sidebar.folderMenu.unfavorite', 'Remove from Favorites') : t('sidebar.folderMenu.favorite', 'Add to Favorites'),
        icon: <svg width="14" height="14" viewBox="0 0 24 24" fill={isFavorite ? 'var(--amber)' : 'none'} stroke={isFavorite ? 'var(--amber)' : 'currentColor'} strokeWidth="1.75"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>,
        action: () => isFavorite
          ? removeFavoriteFolder({ accountId, path: folderObj.path })
          : addFavoriteFolder({ accountId, path: folderObj.path }),
      },
      ...(isFavorite ? [{
        label: t('sidebar.folderMenu.renameFavorite', 'Rename favorite'),
        icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M8 12h8"/><path d="M8 8h5"/></svg>,
        action: () => {
          const fav = favoriteFolders.find(f => f.accountId === accountId && f.path === folderObj.path);
          setRenamingFav({ accountId, path: folderObj.path, value: fav?.label || folderObj.name || folderObj.path.split('/').pop() || folderObj.path });
        },
      }] : []),
      { separator: true },
      {
        label: t('sidebar.folderMenu.rename'),
        icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 013 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>,
        action: () => handleStartRename(accountId, folderObj),
        disabled: isProtected,
      },
      {
        label: t('sidebar.folderMenu.createSubfolder'),
        icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="9" y1="14" x2="15" y2="14"/></svg>,
        action: () => {
          setCreatingFolder({ accountId, parentPath: folderObj.path });
          setCreateName('');
          if (!expandedAccounts[accountId]) setExpandedAccounts(prev => ({ ...prev, [accountId]: true }));
          // Un-collapse the target folder so the input isn't hidden with it.
          if (collapsedFolders.includes(`${accountId}:${folderObj.path}`)) {
            toggleCollapsedFolder(accountId, folderObj.path);
          }
        },
      },
      { separator: true },
      {
        label: isHidden ? t('sidebar.folderMenu.unhide') : t('sidebar.folderMenu.hide'),
        icon: isHidden
          ? <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
          : <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19m-6.72-1.07a3 3 0 11-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>,
        action: () => isHidden ? unhideFolderFn(accountId, folderObj.path) : hideFolderFn(accountId, folderObj.path),
      },
      { separator: true },
      {
        label: t('sidebar.folderMenu.empty'),
        icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a1 1 0 011-1h4a1 1 0 011 1v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>,
        action: () => handleEmptyFolder(accountId, folderObj.path),
        danger: true,
      },
      {
        label: t('sidebar.folderMenu.delete'),
        icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a1 1 0 011-1h4a1 1 0 011 1v2"/></svg>,
        action: () => handleDeleteFolder(accountId, folderObj.path),
        danger: true,
        disabled: isProtected,
      },
    ];
  };

  // Settings > Accounts at this account's row, where its error is explained, optionally
  // starting "Sign in again" there.
  const openAccountRow = (account, action = 'focus') => {
    setAccountsIntent({ accountId: account.id, action });
    setAdminTab('accounts');
    setShowAdmin(true);
    setMobileSidebarOpen(false);
  };

  // ── Account context menu items ─────────────────────────────────────────────
  const buildAccountMenuItems = (account) => {
    const idx = accounts.findIndex(a => a.id === account.id);
    const isFirst = idx === 0;
    const isLast = idx === accounts.length - 1;
    const items = [
      {
        label: t('sidebar.accountMenu.newFolder'),
        icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="9" y1="14" x2="15" y2="14"/></svg>,
        action: () => handleStartCreateFolder(account.id),
      },
      {
        label: t('sidebar.accountMenu.markAllRead'),
        icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>,
        action: () => handleMarkAllRead(account.id, 'INBOX'),
      },
      {
        label: t('sidebar.accountMenu.syncNow'),
        icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg>,
        action: () => api.syncNow(account.id).catch(console.error),
      },
      {
        label: t('sidebar.accountMenu.syncFoldersNow'),
        icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/><path d="M14.5 10.5a3 3 0 00-5 1.2M9.5 15.5a3 3 0 005-1.2"/><polyline points="9 10.7 9.5 11.7 10.5 11.2"/><polyline points="15 15.3 14.5 14.3 13.5 14.8"/></svg>,
        action: () => api.syncFoldersNow(account.id).catch(console.error),
      },
      { separator: true },
    ];
    if (accounts.length > 1) {
      items.push(
        {
          label: t('sidebar.accountMenu.moveUp'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polyline points="18 15 12 9 6 15"/></svg>,
          action: () => handleMoveAccount(account, 'up'),
          disabled: isFirst,
        },
        {
          label: t('sidebar.accountMenu.moveDown'),
          icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polyline points="6 9 12 15 18 9"/></svg>,
          action: () => handleMoveAccount(account, 'down'),
          disabled: isLast,
        },
        { separator: true },
      );
    }
    items.push(
      {
        label: t('sidebar.accountMenu.settings'),
        icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>,
        action: () => { setAdminTab('accounts'); setShowAdmin(true); },
      },
      // An account whose sign-in stopped working is fixed by signing in, not by retrying.
      needsSignIn(account) ? {
        label: t('sidebar.accountMenu.signInAgain'),
        icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M15 3h4a2 2 0 012 2v14a2 2 0 01-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/></svg>,
        action: () => openAccountRow(account, 'signIn'),
      } : {
        label: t('sidebar.accountMenu.tryAgain'),
        icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg>,
        action: () => api.reconnectAccount(account.id).catch(console.error),
      },
    );
    return items;
  };

  // Favorites (#784): the same section in every layout.
  const favoritesSection = !sidebarCollapsed && favoriteFolders.length > 0 && (() => {
          const visibleFaves = favoriteFolders.filter(({ accountId }) => accounts.some(a => a.id === accountId && a.enabled));
          if (!visibleFaves.length) return null;
          return (
            <>
              <div style={{ fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.07em', color: 'var(--text-tertiary)', padding: '8px 10px 3px' }}>
                {t('sidebar.favorites', 'Favorites')}
              </div>
              {visibleFaves.map((fav, idx) => {
                const { accountId, path, label } = fav;
                const account = accounts.find(a => a.id === accountId);
                if (!account) return null;
                const accountFolders = folders[accountId] || [];
                const folderObj = accountFolders.find(f => f.path === path);
                // A favorite whose folder is gone (deleted, renamed elsewhere) still gets a menu, with
                // Remove from Favorites alone: without one it could not be removed at all (#784).
                // Only once the account's folders are loaded, or every favorite is "gone" at start.
                const menuFolder = folderObj
                  || (Array.isArray(folders[accountId]) ? { path, name: label || path, missing: true } : null);
                const isActive = selectedAccountId === accountId && selectedFolder === path;
                const favBadge = folderBadge(folderObj, account.folder_mappings, t);
                const isRenamingThis = renamingFav?.accountId === accountId && renamingFav?.path === path;
                const isDragging = favDragIdx === idx;
                const isDropTarget = favDropIdx === idx && favDragIdx !== null && favDragIdx !== idx;
                const canDrag = visibleFaves.length >= 2;
                return (
                  <div
                    key={`${accountId}:${path}`}
                    data-mailbox-row=""
                    className="no-callout"
                    onDragOver={e => {
                      e.preventDefault();
                      if (e.dataTransfer.types.includes('application/x-mailflow-message')) {
                        e.dataTransfer.dropEffect = 'move';
                        setMsgDragTarget(`${accountId}:${path}`);
                      } else if (canDrag) {
                        setFavDropIdx(idx);
                      }
                    }}
                    onDragLeave={e => {
                      if (!e.currentTarget.contains(e.relatedTarget)) setMsgDragTarget(null);
                    }}
                    onDrop={e => {
                      if (e.dataTransfer.types.includes('application/x-mailflow-message')) {
                        handleMsgDrop(e, accountId, path);
                        return;
                      }
                      e.preventDefault();
                      if (canDrag && favDragIdx !== null && favDragIdx !== idx) {
                        const fullArr = [...favoriteFolders];
                        const fromItem = visibleFaves[favDragIdx];
                        const toItem = visibleFaves[idx];
                        const fromFullIdx = fullArr.findIndex(f => f.accountId === fromItem.accountId && f.path === fromItem.path);
                        const toFullIdx = fullArr.findIndex(f => f.accountId === toItem.accountId && f.path === toItem.path);
                        if (fromFullIdx !== -1 && toFullIdx !== -1) {
                          const [moved] = fullArr.splice(fromFullIdx, 1);
                          fullArr.splice(toFullIdx, 0, moved);
                          reorderFavoriteFolders(fullArr);
                        }
                      }
                      setFavDragIdx(null);
                      setFavDropIdx(null);
                    }}
                    onDragEnd={canDrag ? () => { setFavDragIdx(null); setFavDropIdx(null); } : undefined}
                    onClick={() => { if (!isRenamingThis) setSelectedAccount(accountId, path); }}
                    onTouchStart={e => {
                      if (isRenamingThis) return;
                      // Prevent iOS from processing this touch natively (drag mode,
                      // text selection, "Copy | Look Up | Translate" callout).
                      // touch-action: pan-y on the row lets the sidebar still scroll
                      // vertically despite this preventDefault call.
                      e.preventDefault();
                      const touch = e.touches[0];
                      const x = touch.clientX;
                      const y = touch.clientY;
                      favTouchStart.current = { x, y };
                      favLongPressTimer.current = setTimeout(() => {
                        favLongPressTimer.current = null;
                        favTouchStart.current = null;
                        window.getSelection()?.removeAllRanges();
                        if (menuFolder) {
                          setFolderCtxMenu({ x, y, accountId, folderObj: menuFolder });
                          setAccountCtxMenu(null);
                        }
                      }, 500);
                    }}
                    onTouchMove={e => {
                      if (!favLongPressTimer.current || !favTouchStart.current) return;
                      const touch = e.touches[0];
                      const dx = Math.abs(touch.clientX - favTouchStart.current.x);
                      const dy = Math.abs(touch.clientY - favTouchStart.current.y);
                      if (dx > 10 || dy > 10) {
                        clearTimeout(favLongPressTimer.current);
                        favLongPressTimer.current = null;
                        favTouchStart.current = null;
                      }
                    }}
                    onTouchEnd={() => {
                      if (favLongPressTimer.current) {
                        // Timer still pending → short tap, not a long-press
                        clearTimeout(favLongPressTimer.current);
                        favLongPressTimer.current = null;
                        favTouchStart.current = null;
                        if (!isRenamingThis) setSelectedAccount(accountId, path);
                      }
                    }}
                    onTouchCancel={() => {
                      clearTimeout(favLongPressTimer.current);
                      favLongPressTimer.current = null;
                      favTouchStart.current = null;
                    }}
                    onContextMenu={e => {
                      e.preventDefault();
                      e.stopPropagation();
                      // Desktop right-click only — touch is fully handled above
                      if (e.pointerType !== 'touch' && menuFolder) {
                        setFolderCtxMenu({ x: e.clientX, y: e.clientY, accountId, folderObj: menuFolder });
                        setAccountCtxMenu(null);
                      }
                    }}
                    style={{
                      display: 'flex', alignItems: 'center',
                      gap: 8, padding: '7px 10px',
                      borderRadius: 7, cursor: 'pointer',
                      touchAction: 'pan-y',
                      background: (msgDragTarget === `${accountId}:${path}`) ? 'var(--accent-dim)' : isActive ? 'var(--bg-hover)' : 'transparent',
                      color: isActive ? 'var(--text-primary)' : 'var(--text-secondary)',
                      transition: 'background 0.1s, color 0.1s',
                      opacity: isDragging ? 0.4 : 1,
                      borderTop: isDropTarget ? '2px solid var(--accent)' : '2px solid transparent',
                    }}
                    onMouseEnter={e => { if (!isActive) { e.currentTarget.style.background = 'var(--bg-tertiary)'; e.currentTarget.style.color = 'var(--text-primary)'; } }}
                    onMouseLeave={e => { if (!isActive) { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = 'var(--text-secondary)'; } }}
                  >
                    {canDrag && (
                      <span
                        draggable={!isMobile}
                        onDragStart={!isMobile ? () => { setFavDragIdx(idx); setFavDropIdx(null); } : undefined}
                        style={{ color: 'var(--text-tertiary)', flexShrink: 0, display: 'flex', opacity: 0.4, cursor: isMobile ? 'default' : 'grab' }}
                      >
                        <svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor">
                          <circle cx="2" cy="2" r="1.5"/><circle cx="8" cy="2" r="1.5"/>
                          <circle cx="2" cy="7" r="1.5"/><circle cx="8" cy="7" r="1.5"/>
                          <circle cx="2" cy="12" r="1.5"/><circle cx="8" cy="12" r="1.5"/>
                        </svg>
                      </span>
                    )}
                    <span style={{ color: 'var(--text-tertiary)', flexShrink: 0, display: 'flex' }}>
                      {folderIcon(path, folderObj?.special_use, account.folder_mappings)}
                    </span>
                    {isRenamingThis ? (
                      <input
                        ref={renameFavInputRef}
                        value={renamingFav.value}
                        onChange={e => setRenamingFav(prev => ({ ...prev, value: e.target.value }))}
                        onKeyDown={e => {
                          if (e.key === 'Enter') {
                            renameFavoriteFolder({ accountId, path, label: renamingFav.value.trim() });
                            setRenamingFav(null);
                          }
                          if (e.key === 'Escape') setRenamingFav(null);
                          e.stopPropagation();
                        }}
                        onBlur={() => setRenamingFav(null)}
                        onClick={e => e.stopPropagation()}
                        style={{
                          flex: 1, fontSize: 13, background: 'var(--bg-primary)',
                          border: '1px solid var(--accent)', borderRadius: 4,
                          color: 'var(--text-primary)', padding: '2px 6px', outline: 'none', minWidth: 0,
                        }}
                      />
                    ) : (
                      <span style={{ fontSize: 13, fontWeight: isActive ? 500 : 400, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {label || (folderObj ? folderDisplayName(folderObj, t, account.folder_mappings, accountFolders) : (path.split('/').pop() || path))}
                      </span>
                    )}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                      {favBadge && (
                        <span title={favBadge.title} style={badgeStyle(favBadge)}>
                          {favBadge.text}
                        </span>
                      )}
                      <AccountMark accountId={account.id} color={account.color} size={6} />
                    </div>
                  </div>
                );
              })}
              {favDragIdx !== null && (
                <div
                  onDragOver={e => { e.preventDefault(); setFavDropIdx(visibleFaves.length); }}
                  onDrop={e => {
                    e.preventDefault();
                    if (favDragIdx !== null && favDragIdx !== visibleFaves.length - 1) {
                      const fullArr = [...favoriteFolders];
                      const fromItem = visibleFaves[favDragIdx];
                      const fromFullIdx = fullArr.findIndex(f => f.accountId === fromItem.accountId && f.path === fromItem.path);
                      if (fromFullIdx !== -1) {
                        const [moved] = fullArr.splice(fromFullIdx, 1);
                        fullArr.push(moved);
                        reorderFavoriteFolders(fullArr);
                      }
                    }
                    setFavDragIdx(null);
                    setFavDropIdx(null);
                  }}
                  style={{ height: 6, borderTop: favDropIdx === visibleFaves.length ? '2px solid var(--accent)' : '2px solid transparent' }}
                />
              )}
              <div style={{ height: 1, background: 'var(--border-subtle)', margin: '4px 4px 4px' }} />
            </>
          );
        })();

  const renameInput = () => (
    <input
      ref={renameInputRef}
      value={renamingFolder.value}
      onChange={e => setRenamingFolder(prev => ({ ...prev, value: e.target.value }))}
      onKeyDown={e => {
        if (e.key === 'Enter') handleRenameSubmit();
        if (e.key === 'Escape') setRenamingFolder(null);
        e.stopPropagation();
      }}
      onClick={e => e.stopPropagation()}
      style={{
        flex: 1, fontSize: 12, background: 'var(--bg-primary)',
        border: '1px solid var(--accent)', borderRadius: 4,
        color: 'var(--text-primary)', padding: '2px 6px', outline: 'none', minWidth: 0,
      }}
    />
  );

  // The Gmail layout's desktop navigation (GmailNav) uses the tree's own create, menu and drop.
  const gmailNative = {
    loadFolders, folderLoadErrors,
    creatingFolder, setCreatingFolder, createName, setCreateName, createInputRef,
    handleStartCreateFolder, handleCreateFolderSubmit, openFolderCtxMenu, handleMsgDrop, openAccountRow,
    msgDragTarget, setMsgDragTarget, renamingFolder, renameInput,
    openMenu: (menu) => { setFolderCtxMenu(null); setAccountCtxMenu(null); setGmailMenu(menu); },
  };

  return (
    <div className={gmailNav ? `mail-sidebar gmail-sidebar${sidebarCollapsed ? ' gmail-sidebar-collapsed' : ''}` : 'mail-sidebar'} style={{
      width: sidebarCollapsed ? 60 : sidebarWidth,
      minWidth: sidebarCollapsed ? 60 : sidebarWidth,
      height: isMobile ? '100%' : '100%',
      background: 'var(--bg-secondary)',
      borderRight: '1px solid var(--border-subtle)',
      display: 'flex',
      flexDirection: 'column',
      transition: isSidebarResizing ? 'none' : 'width 0.2s ease, min-width 0.2s ease',
      overflow: 'hidden',
    }}>
      {/* Header (the Gmail layout has its own across the top, GmailHeader) */}
      {!gmailNav && <div style={{
        paddingTop: 'calc(var(--sat) + 16px)',
        paddingBottom: 'calc(16px - var(--sat-trim))', paddingLeft: 12, paddingRight: 12,
        display: 'flex', alignItems: 'center',
        justifyContent: 'space-between', borderBottom: '1px solid var(--border-subtle)',
        minHeight: 56, flexShrink: 0,
      }}>
        {!sidebarCollapsed && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
            <LogoMark size={24} />
            <span style={{ display: 'flex', alignItems: 'baseline', gap: 0 }}>
              <span style={{
                fontFamily: "'Syne', sans-serif",
                fontSize: 17, fontWeight: 700,
                color: 'var(--text-primary)',
                letterSpacing: '-0.02em', whiteSpace: 'nowrap',
              }}>
                Mail
              </span>
              <span style={{
                fontFamily: "'Syne', sans-serif",
                fontSize: 17, fontWeight: 600,
                color: 'var(--accent)',
                letterSpacing: '-0.02em', whiteSpace: 'nowrap',
              }}>
                Flow
              </span>
            </span>
          </div>
        )}
        <button
          onClick={isMobile ? () => setMobileSidebarOpen(false) : toggleSidebar}
          title={t('sidebar.toggleSidebar')}
          className="btn-press"
          style={{
            background: 'transparent', border: '1px solid transparent', color: 'var(--text-secondary)',
            cursor: 'pointer', padding: 6, borderRadius: 6, transition: 'all 0.1s',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            marginLeft: sidebarCollapsed ? 'auto' : 0,
          }}
          onMouseEnter={e => { e.currentTarget.style.background = 'var(--bg-tertiary)'; e.currentTarget.style.borderColor = 'var(--border)'; }}
          onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.borderColor = 'transparent'; }}
        >
          {isMobile ? (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          ) : (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
              <line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="18" x2="21" y2="18"/>
            </svg>
          )}
        </button>
      </div>}

      {gmailNav ? (
        <GmailNav collapsed={sidebarCollapsed} native={gmailNative}>{favoritesSection}</GmailNav>
      ) : (<>
      {/* Compose button */}
      <div style={{ padding: '12px 10px' }}>
        <button
          onClick={() => openCompose({})}
          className="btn-press"
          style={{
            width: '100%', padding: sidebarCollapsed ? '10px' : '10px 14px',
            background: 'var(--accent)', border: 'none', borderRadius: 8,
            color: 'var(--accent-text)', fontSize: 13, fontWeight: 500,
            cursor: 'pointer', display: 'flex', alignItems: 'center',
            justifyContent: sidebarCollapsed ? 'center' : 'flex-start',
            gap: 8, transition: 'opacity 0.15s',
          }}
          onMouseEnter={e => e.currentTarget.style.opacity = '0.85'}
          onMouseLeave={e => e.currentTarget.style.opacity = '1'}
        >
          {ICONS.compose}
          {!sidebarCollapsed && t('sidebar.compose')}
        </button>
      </div>

      {/* Nav */}
      <nav data-mailbox-sidebar="" style={{ flex: 1, overflow: 'hidden auto', padding: '4px 8px' }}>
        {/* Unified Inbox — only shown with 2+ enabled accounts */}
        {accounts.filter(a => a.enabled).length >= 2 && (
          <NavItem
            mailboxRow
            icon={ICONS.inbox}
            label={t('sidebar.allInboxes')}
            active={isUnified && selectedFolder !== SNOOZED_FOLDER && !isScheduledView && !showContacts}
            collapsed={sidebarCollapsed}
            badge={unreadCounts.total}
            badgeStale={!unreadCounts.complete}
            onClick={() => setSelectedAccount(null, 'INBOX')}
          />
        )}

        {/* Snoozed (#269): every account's snoozed mail in one place, soonest back first. Shown
            while something is snoozed, and while it is open, so unsnoozing the last message does
            not pull it away from under the reader. */}
        {(snoozedCount > 0 || (isUnified && selectedFolder === SNOOZED_FOLDER)) && (
          <NavItem
            mailboxRow
            icon={ICONS.snoozed}
            label={t('sidebar.snoozed')}
            active={isUnified && selectedFolder === SNOOZED_FOLDER && !showContacts}
            collapsed={sidebarCollapsed}
            onClick={() => setSelectedAccount(null, SNOOZED_FOLDER)}
          />
        )}

        {/* Scheduled (#543, design 5.2): every account's scheduled messages. Shown, like Snoozed,
            while there is any (pending or needing attention) and while it is open. The badge is the
            pending count; a red dot and the tooltip say how many need attention. */}
        {(scheduledCount > 0 || scheduledAttention > 0 || isScheduledView) && (
          <NavItem
            mailboxRow
            icon={<SendLaterIcon size={16} />}
            label={t('sidebar.scheduled')}
            active={isScheduledView && !showContacts}
            collapsed={sidebarCollapsed}
            badge={scheduledCount}
            badgeTitle={t('sidebar.scheduledPending', { n: scheduledCount })}
            alert={scheduledAttention > 0 ? t('sidebar.scheduledAttention', { n: scheduledAttention }) : null}
            onClick={() => setSelectedAccount(null, SCHEDULED_VIEW)}
          />
        )}

        {favoritesSection}

        {/* Per-account */}
        {accounts.filter(account => account.enabled).map(account => {
          const countSnapshot = unreadCounts.snapshots?.[account.id];
          const accountBadge = unreadBadge({ count: unreadCounts.byAccount[account.id],
            known: Number.isFinite(unreadCounts.byAccount[account.id]) && countSnapshot?.known !== false,
            stale: countSnapshot?.stale, observedAt: countSnapshot?.observedAt, max: 999 });
          const expanded = expandedAccounts[account.id];
          const isSelected = selectedAccountId === account.id;
          const accountFolders = folders[account.id] || [];
          // Only hidden folders that still exist: a deleted one must not keep the toggle (#694).
          const accountHiddenPaths = existingHiddenPaths(hiddenFolders[account.id], accountFolders);
          const showingHidden = showHiddenFor.has(account.id);

          const selectInbox = () => setSelectedAccount(account.id, 'INBOX');
          const rowLabel = collapsedTooltip(account.email_address, sidebarCollapsed);
          const hasInbox = hasRenderedInbox(accountFolders, {
            expanded,
            sidebarCollapsed,
            hiddenPaths: accountHiddenPaths,
            showingHidden,
          });
          const isAccountActive = isSelected && selectedFolder === 'INBOX' && !hasInbox;

          return (
            <div key={account.id}>
              {/* Only the collapsed row may carry a button role: expanded, it holds
                  the expand toggle, and a button cannot nest inside a button. */}
              <div
                data-mailbox-row=""
                style={{
                  display: 'flex', alignItems: 'center', gap: 8,
                  padding: sidebarCollapsed ? '8px' : '7px 10px',
                  borderRadius: 7, cursor: 'pointer',
                  background: isAccountActive ? 'var(--bg-hover)' : 'transparent',
                  transition: 'background 0.1s',
                  justifyContent: sidebarCollapsed ? 'center' : 'flex-start',
                  margin: '1px 0',
                }}
                onMouseEnter={e => {
                  if (!isAccountActive)
                    e.currentTarget.style.background = 'var(--bg-tertiary)';
                }}
                onMouseLeave={e => {
                  if (!isAccountActive)
                    e.currentTarget.style.background = 'transparent';
                }}
                onClick={selectInbox}
                onContextMenu={!sidebarCollapsed ? (e) => openAccountCtxMenu(e, account) : undefined}
                title={rowLabel}
                aria-label={rowLabel}
                role={sidebarCollapsed ? 'button' : undefined}
                tabIndex={sidebarCollapsed ? 0 : undefined}
                onKeyDown={sidebarCollapsed ? activateOnKey(selectInbox) : undefined}
              >
                {/* Account indicator */}
                {sidebarCollapsed ? (
                  <div style={{
                    width: 28, height: 28, borderRadius: 7,
                    background: account.color + '22',
                    border: `1px solid ${account.color}66`,
                    flexShrink: 0,
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    fontSize: 12, fontWeight: 600, color: account.color,
                    outline: account.sync_error ? '2px solid rgba(248,113,113,0.5)' : 'none',
                    userSelect: 'none',
                  }}>
                    {(account.name || account.email_address || '?').charAt(0).toUpperCase()}
                  </div>
                ) : (
                  <AccountMark accountId={account.id} color={account.color} size={8} style={{
                    boxShadow: account.sync_error ? '0 0 0 2px rgba(248,113,113,0.4)' : 'none',
                  }} />
                )}

                {!sidebarCollapsed && (
                  <>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{
                        fontSize: 13, color: 'var(--text-primary)',
                        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                        fontWeight: accountBadge ? 500 : 400,
                      }}>
                        {account.name}
                      </div>
                      {!account.sync_error && (
                        <div style={{
                          fontSize: 11, color: 'var(--text-tertiary)',
                          whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                        }}>
                          {account.email_address}
                        </div>
                      )}
                      {account.sync_error && (
                        <button
                          type="button"
                          onClick={e => { e.stopPropagation(); openAccountRow(account); }}
                          title={t('accountErrors.label.openRow')}
                          style={{
                            display: 'block', padding: 0, border: 'none', background: 'none', cursor: 'pointer',
                            fontSize: 11, color: 'var(--red)', textAlign: 'left', textDecoration: 'underline',
                            textDecorationStyle: 'dotted', textUnderlineOffset: 2,
                          }}
                        >
                          {t(describeAccountError(account).labelKey)}
                        </button>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                      {accountBadge && (
                        <span title={accountBadge.title} style={{
                          fontSize: 11, fontWeight: 600, color: 'white',
                          background: account.color, padding: '1px 6px',
                          borderRadius: 10, minWidth: 20, textAlign: 'center',
                        }}>
                          {accountBadge.text}
                        </span>
                      )}
                      {/* Expand toggle */}
                      <button
                        onClick={e => { e.stopPropagation(); toggleAccount(account.id); }}
                        style={{
                          background: 'none', border: 'none', padding: 2,
                          color: 'var(--text-tertiary)', cursor: 'pointer',
                          display: 'flex', alignItems: 'center',
                          transform: expanded ? 'rotate(90deg)' : 'none',
                          transition: 'transform 0.15s',
                        }}
                      >
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <polyline points="9 18 15 12 9 6"/>
                        </svg>
                      </button>
                    </div>
                  </>
                )}
              </div>

              {/* Folder tree */}
              {expanded && !sidebarCollapsed && (() => {
                const BASE_INDENT = 26;
                const DEPTH_INDENT = 14;

                const createFolderInput = (indent) => (
                  <div style={{
                    pointerEvents: 'auto',
                    display: 'flex', alignItems: 'center', gap: 8,
                    padding: `6px 10px 6px ${indent}px`, borderRadius: 7,
                    margin: '1px 0',
                  }}>
                    {/* No folder icon here: at deep indents its footprint squeezes
                        the input to a sliver, and the indent alone already places
                        the row among its future siblings. */}
                    <input
                      ref={createInputRef}
                      value={createName}
                      onChange={e => setCreateName(e.target.value)}
                      placeholder={creatingFolder?.parentPath ? t('sidebar.subfolderPh') : t('sidebar.folderPh')}
                      onKeyDown={e => {
                        if (e.key === 'Enter') handleCreateFolderSubmit();
                        if (e.key === 'Escape') { setCreatingFolder(null); setCreateName(''); }
                        e.stopPropagation();
                      }}
                      style={{
                        flex: 1, fontSize: 12, background: 'var(--bg-primary)',
                        border: '1px solid var(--accent)', borderRadius: 4,
                        color: 'var(--text-primary)', padding: '2px 6px', outline: 'none', minWidth: 0,
                      }}
                    />
                    <div style={{ display: 'flex', gap: 2, flexShrink: 0 }}>
                      <button onClick={handleCreateFolderSubmit} style={{ background: 'var(--accent)', border: 'none', borderRadius: 4, color: 'var(--accent-text)', padding: '2px 6px', cursor: 'pointer', fontSize: 11 }}>✓</button>
                      <button onClick={() => { setCreatingFolder(null); setCreateName(''); }} style={{ background: 'var(--bg-tertiary)', border: 'none', borderRadius: 4, color: 'var(--text-secondary)', padding: '2px 6px', cursor: 'pointer', fontSize: 11 }}>✕</button>
                    </div>
                  </div>
                );

                const handleFolderOrderDragStart = (event, path) => {
                  event.stopPropagation();
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData(
                    FOLDER_ORDER_DRAG_TYPE,
                    JSON.stringify({ accountId: account.id, path }),
                  );
                  setMsgDragTarget(null);
                  setFolderDrag({ accountId: account.id, path });
                  setFolderDropTarget(null);
                };

                const handleFolderOrderDragOver = (event, path, siblings) => {
                  if (!event.dataTransfer.types.includes(FOLDER_ORDER_DRAG_TYPE)) return false;
                  event.preventDefault();
                  event.stopPropagation();
                  const validTarget = (
                    folderDrag?.accountId === account.id
                    && folderDrag.path !== path
                    && siblings.some(sibling => sibling.path === folderDrag.path)
                  );
                  event.dataTransfer.dropEffect = validTarget ? 'move' : 'none';
                  if (!validTarget) {
                    setFolderDropTarget(null);
                    return true;
                  }
                  setFolderDropTarget({
                    accountId: account.id,
                    path,
                    position: folderDropPosition(
                      event.clientY,
                      event.currentTarget.getBoundingClientRect(),
                    ),
                  });
                  return true;
                };

                const handleFolderOrderDrop = (event, path) => {
                  if (!event.dataTransfer.types.includes(FOLDER_ORDER_DRAG_TYPE)) return false;
                  event.preventDefault();
                  event.stopPropagation();
                  const next = resolveFolderOrderDrop(
                    accountFolders,
                    folderOrder[account.id],
                    event.dataTransfer,
                    account.id,
                    path,
                    event.clientY,
                    event.currentTarget.getBoundingClientRect(),
                  );
                  if (next) setFolderOrder(account.id, next);
                  clearFolderDrag();
                  return true;
                };

                const renderNode = (node, depth, siblings) => {
                  const { children, ...folder } = node;
                  const isHidden = accountHiddenPaths.includes(folder.path);
                  if (isHidden && !showingHidden) return null;

                  const isRenaming = renamingFolder?.accountId === account.id && renamingFolder?.path === folder.path;
                  const isFolderSelected = selectedAccountId === account.id && selectedFolder === folder.path;
                  const visibleChildren = showingHidden ? children : children.filter(c => !accountHiddenPaths.includes(c.path));
                  const hasChildren = visibleChildren.length > 0;
                  const collapseKey = `${account.id}:${folder.path}`;
                  const isExpanded = !collapsedFolders.includes(collapseKey);
                  const indent = BASE_INDENT + depth * DEPTH_INDENT;
                  const canReorder = !isMobile && siblings.length >= 2;
                  const dropPosition = (
                    folderDropTarget?.accountId === account.id
                    && folderDropTarget.path === folder.path
                  ) ? folderDropTarget.position : null;

                  return (
                    // The wrapper takes no pointer events of its own. Under fractional display
                    // scaling (a 175% Windows desktop) row boundaries land on fractional pixels,
                    // and at that seam this element, which has no drag handling, won the hit
                    // test: a one-frame "cannot drop" while dragging past. Its interactive
                    // descendants opt back in.
                    <div key={folder.path} style={{ pointerEvents: 'none', ...(isHidden ? { opacity: 0.45 } : null) }}>
                      <div
                        data-mailbox-row={folder.no_select || isHidden ? undefined : ''}
                        data-mailbox-available={folder.no_select || isHidden ? 'false' : 'true'}
                        style={{
                          pointerEvents: 'auto',
                          display: 'flex', alignItems: 'center', gap: 6,
                          padding: `6px 10px 6px ${indent}px`, borderRadius: 7,
                          margin: '1px 0',
                          cursor: isRenaming ? 'default' : 'pointer',
                          background: (msgDragTarget === `${account.id}:${folder.path}`) ? 'var(--accent-dim)' : isFolderSelected ? 'var(--bg-hover)' : 'transparent',
                          transition: 'background 0.1s',
                          boxShadow: dropPosition === 'before'
                            ? 'inset 0 2px var(--accent)'
                            : dropPosition === 'after'
                              ? 'inset 0 -2px var(--accent)'
                              : 'none',
                        }}
                        onMouseEnter={e => { if (!isFolderSelected && !isRenaming) e.currentTarget.style.background = 'var(--bg-tertiary)'; }}
                        onMouseLeave={e => { if (!isFolderSelected) e.currentTarget.style.background = 'transparent'; }}
                        onClick={() => !isRenaming && setSelectedAccount(account.id, folder.path)}
                        onContextMenu={e => openFolderCtxMenu(e, account.id, folder)}
                        onDragOver={event => {
                          if (handleFolderOrderDragOver(event, folder.path, siblings)) return;
                          event.preventDefault();
                          event.dataTransfer.dropEffect = 'move';
                          setMsgDragTarget(`${account.id}:${folder.path}`);
                        }}
                        onDragLeave={event => {
                          if (event.currentTarget.contains(event.relatedTarget)) return;
                          setMsgDragTarget(null);
                          if (
                            folderDropTarget?.accountId === account.id
                            && folderDropTarget.path === folder.path
                          ) setFolderDropTarget(null);
                        }}
                        onDrop={event => {
                          if (handleFolderOrderDrop(event, folder.path)) return;
                          handleMsgDrop(event, account.id, folder.path);
                        }}
                      >
                        {canReorder ? (
                          <span
                            draggable
                            onDragStart={event => handleFolderOrderDragStart(event, folder.path)}
                            onDragEnd={clearFolderDrag}
                            title={t('sidebar.reorderFolder', 'Drag to reorder folder')}
                            style={{
                              color: 'var(--text-tertiary)', flexShrink: 0,
                              display: 'flex', opacity: 0.4, cursor: 'grab',
                            }}
                          >
                            <svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor">
                              <circle cx="2" cy="2" r="1.5"/><circle cx="8" cy="2" r="1.5"/>
                              <circle cx="2" cy="7" r="1.5"/><circle cx="8" cy="7" r="1.5"/>
                              <circle cx="2" cy="12" r="1.5"/><circle cx="8" cy="12" r="1.5"/>
                            </svg>
                          </span>
                        ) : !isMobile && (
                          // Keep single-child rows aligned with siblings that have a
                          // drag handle — without this spacer the missing handle
                          // visually cancels the depth indent.
                          <span style={{ width: 10, flexShrink: 0 }} />
                        )}
                        {/* Chevron toggle for parent folders; invisible spacer for leaf folders to align icons */}
                        {hasChildren ? (
                          <button
                            onClick={e => { e.stopPropagation(); toggleCollapsedFolder(account.id, folder.path); }}
                            style={{
                              background: 'none', border: 'none', padding: 2, margin: 0, flexShrink: 0,
                              color: 'var(--text-tertiary)', cursor: 'pointer',
                              display: 'flex', alignItems: 'center',
                              transform: isExpanded ? 'rotate(90deg)' : 'none',
                              transition: 'transform 0.15s',
                            }}
                          >
                            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                              <polyline points="9 18 15 12 9 6"/>
                            </svg>
                          </button>
                        ) : (
                          <span style={{ width: 14, flexShrink: 0 }} />
                        )}

                        <span style={{ color: 'var(--text-tertiary)', flexShrink: 0, display: 'flex' }}>
                          {folderIcon(folder.path, folder.special_use, account.folder_mappings)}
                        </span>

                        {isRenaming ? (
                          renameInput()
                        ) : (
                          <span style={{
                            fontSize: 12, color: 'var(--text-secondary)',
                            flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                          }}>
                            {folderDisplayName(folder, t, account.folder_mappings, accountFolders)}
                          </span>
                        )}

                        {isRenaming ? (
                          <div style={{ display: 'flex', gap: 2, flexShrink: 0 }} onClick={e => e.stopPropagation()}>
                            <button onClick={handleRenameSubmit} disabled={folderOpLoading} style={{ background: 'var(--accent)', border: 'none', borderRadius: 4, color: 'var(--accent-text)', padding: '2px 6px', cursor: 'pointer', fontSize: 11 }}>
                              {folderOpLoading ? '…' : '✓'}
                            </button>
                            <button onClick={() => setRenamingFolder(null)} style={{ background: 'var(--bg-tertiary)', border: 'none', borderRadius: 4, color: 'var(--text-secondary)', padding: '2px 6px', cursor: 'pointer', fontSize: 11 }}>✕</button>
                          </div>
                        ) : (
                          (() => {
                            // Collapsed with subfolders: the total including them (#536).
                            const rolledUp = hasChildren && !isExpanded;
                            if (folder.no_select && !rolledUp) return null;
                            const b = rolledUp
                              ? unreadBadge(subtreeUnread(node, path => accountHiddenPaths.includes(path)))
                              : folderBadge(folder, account.folder_mappings, t);
                            return b && (
                              <span title={rolledUp ? `${b.title}, including subfolders` : b.title} style={{ ...badgeStyle(b), flexShrink: 0 }}>
                                {b.text}
                              </span>
                            );
                          })()
                        )}
                      </div>

                      {/* Children — shown when expanded */}
                      {hasChildren && isExpanded && (
                        visibleChildren.map(child => renderNode(child, depth + 1, visibleChildren))
                      )}
                      {/* Subfolder-create input — outside the children block so it
                          also renders on leaf folders (gated inside it, "New
                          subfolder" on a childless folder silently did nothing). */}
                      {creatingFolder?.accountId === account.id && creatingFolder?.parentPath === folder.path &&
                        createFolderInput(BASE_INDENT + (depth + 1) * DEPTH_INDENT)}
                    </div>
                  );
                };

                const tree = buildFolderTree(accountFolders, folderOrder[account.id]);
                const visibleTree = showingHidden
                  ? tree
                  : tree.filter(node => !accountHiddenPaths.includes(node.path));
                return (
                  <div style={{ marginTop: 2 }}>
                    {visibleTree.map(node => renderNode(node, 0, visibleTree))}
                    {/* Show/hide hidden folders toggle */}
                    {accountHiddenPaths.length > 0 && (
                      <button
                        onClick={() => toggleShowHidden(account.id)}
                        style={{
                          display: 'flex', alignItems: 'center', gap: 6,
                          padding: '4px 10px 4px 26px', borderRadius: 7,
                          margin: '1px 0',
                          background: 'none', border: 'none', cursor: 'pointer',
                          color: showingHidden ? 'var(--accent)' : 'var(--text-tertiary)',
                          fontSize: 11, width: '100%', transition: 'color 0.1s',
                        }}
                        onMouseEnter={e => e.currentTarget.style.color = showingHidden ? 'var(--accent)' : 'var(--text-secondary)'}
                        onMouseLeave={e => e.currentTarget.style.color = showingHidden ? 'var(--accent)' : 'var(--text-tertiary)'}
                      >
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          {showingHidden
                            ? <><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></>
                            : <><path d="M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19m-6.72-1.07a3 3 0 11-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></>
                          }
                        </svg>
                        {showingHidden ? t('sidebar.hideHidden') : t('sidebar.hiddenFolders', { count: accountHiddenPaths.length })}
                      </button>
                    )}
                    {/* Root-level create or "New folder" button */}
                    {creatingFolder?.accountId === account.id && !creatingFolder?.parentPath
                      ? createFolderInput(BASE_INDENT)
                      : (
                        <button
                          onClick={() => handleStartCreateFolder(account.id)}
                          style={{
                            display: 'flex', alignItems: 'center', gap: 8,
                            padding: '5px 10px 5px 26px', borderRadius: 7,
                            margin: '1px 0',
                            background: 'none', border: 'none', cursor: 'pointer',
                            color: 'var(--text-tertiary)', fontSize: 11, width: '100%',
                            transition: 'color 0.1s',
                          }}
                          onMouseEnter={e => e.currentTarget.style.color = 'var(--text-secondary)'}
                          onMouseLeave={e => e.currentTarget.style.color = 'var(--text-tertiary)'}
                        >
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                            <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
                          </svg>
                          {t('sidebar.newFolder')}
                        </button>
                      )
                    }
                  </div>
                );
              })()}
            </div>
          );
        })}
      </nav>
      </>)}

      {/* Bottom — mobile: inline user section; desktop: user menu button */}
      {isMobile ? (
        <div style={{ borderTop: '1px solid var(--border-subtle)', flexShrink: 0 }}>
          {/* User identity — tap to expand/collapse actions */}
          <div
            onClick={() => setBottomExpanded(prev => !prev)}
            style={{
              display: 'flex', alignItems: 'center', gap: 10,
              paddingTop: 12, paddingLeft: 14, paddingRight: 14,
              paddingBottom: bottomExpanded ? 10 : 'calc(var(--sab) + 10px)',
              cursor: 'pointer', WebkitTapHighlightColor: 'transparent',
            }}
            onTouchStart={e => e.currentTarget.style.background = 'var(--bg-tertiary)'}
            onTouchEnd={e => e.currentTarget.style.background = ''}
            onTouchCancel={e => e.currentTarget.style.background = ''}
          >
            {user?.avatar ? (
              <img src={user.avatar} alt="" style={{ width: 34, height: 34, borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }} />
            ) : (
              <div style={{
                width: 34, height: 34, borderRadius: '50%', flexShrink: 0,
                background: 'var(--accent)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontSize: 14, fontWeight: 700, color: 'var(--accent-text)',
              }}>
                {((user?.displayName || user?.username || '?')[0]).toUpperCase()}
              </div>
            )}
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{
                fontSize: 14, fontWeight: 600, color: 'var(--text-primary)',
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>
                {user?.displayName || user?.username || 'Account'}
              </div>
              {user?.email && (
                <div style={{
                  fontSize: 12, color: 'var(--text-tertiary)', marginTop: 1,
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}>
                  {user.email}
                </div>
              )}
            </div>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
              style={{ flexShrink: 0, color: 'var(--text-tertiary)', transform: bottomExpanded ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s' }}>
              <polyline points="6 9 12 15 18 9"/>
            </svg>
          </div>

          {bottomExpanded && (
          <>
          {/* Block remote images */}
          <div style={{
            display: 'flex', alignItems: 'center', gap: 10,
            padding: '8px 14px', cursor: 'default',
          }}>
            <span style={{ color: 'var(--text-tertiary)', display: 'flex', flexShrink: 0 }}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
              </svg>
            </span>
            <span style={{ flex: 1, fontSize: 13, color: 'var(--text-primary)' }}>{t('sidebar.blockImages')}</span>
            <button
              onClick={async () => {
                try { await setBlockRemoteImages(!blockRemoteImages); }
                catch { addNotification({ title: t('message.whitelistFail.title') }); }
              }}
              style={{
                width: 36, height: 20, borderRadius: 10, border: 'none', cursor: 'pointer',
                background: blockRemoteImages ? 'var(--accent)' : 'var(--bg-tertiary)',
                position: 'relative', transition: 'background 0.2s', flexShrink: 0, padding: 0,
                WebkitTapHighlightColor: 'transparent',
              }}
            >
              <span style={{
                position: 'absolute', top: 2, width: 16, height: 16, borderRadius: '50%',
                background: 'white', transition: 'left 0.2s',
                left: blockRemoteImages ? 18 : 2,
              }} />
            </button>
          </div>

          {/* Search all folders */}
          <div style={{
            display: 'flex', alignItems: 'center', gap: 10,
            padding: '8px 14px', cursor: 'default',
          }}>
            <span style={{ color: 'var(--text-tertiary)', display: 'flex', flexShrink: 0 }}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                <path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/>
                <circle cx="11.5" cy="13.5" r="2.5"/><line x1="15" y1="17" x2="13.3" y2="15.3"/>
              </svg>
            </span>
            <span style={{ flex: 1, fontSize: 13, color: 'var(--text-primary)' }}>{t('sidebar.searchAllFolders')}</span>
            <button
              onClick={() => setSearchAllFolders(!searchAllFolders)}
              style={{
                width: 36, height: 20, borderRadius: 10, border: 'none', cursor: 'pointer',
                background: searchAllFolders ? 'var(--accent)' : 'var(--bg-tertiary)',
                position: 'relative', transition: 'background 0.2s', flexShrink: 0, padding: 0,
                WebkitTapHighlightColor: 'transparent',
              }}
            >
              <span style={{
                position: 'absolute', top: 2, width: 16, height: 16, borderRadius: '50%',
                background: 'white', transition: 'left 0.2s',
                left: searchAllFolders ? 18 : 2,
              }} />
            </button>
          </div>

          {/* Edit Profile */}
          <div
            onClick={() => { setShowProfile(true); setMobileSidebarOpen(false); }}
            style={{
              display: 'flex', alignItems: 'center', gap: 10,
              padding: '8px 14px', cursor: 'pointer',
              WebkitTapHighlightColor: 'transparent',
            }}
            onTouchStart={e => e.currentTarget.style.background = 'var(--bg-tertiary)'}
            onTouchEnd={e => e.currentTarget.style.background = ''}
            onTouchCancel={e => e.currentTarget.style.background = ''}
          >
            <span style={{ color: 'var(--text-tertiary)', display: 'flex', flexShrink: 0 }}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                <path d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2"/><circle cx="12" cy="7" r="4"/>
              </svg>
            </span>
            <span style={{ flex: 1, fontSize: 13, color: 'var(--text-primary)' }}>{t('profile.editProfile')}</span>
          </div>

          {/* Settings */}
          <div
            onClick={() => { setAdminTab('accounts'); setShowAdmin(true); setMobileSidebarOpen(false); }}
            style={{
              display: 'flex', alignItems: 'center', gap: 10,
              padding: '8px 14px', cursor: 'pointer',
              WebkitTapHighlightColor: 'transparent',
            }}
            onTouchStart={e => e.currentTarget.style.background = 'var(--bg-tertiary)'}
            onTouchEnd={e => e.currentTarget.style.background = ''}
            onTouchCancel={e => e.currentTarget.style.background = ''}
          >
            <span style={{ color: 'var(--text-tertiary)', display: 'flex', flexShrink: 0 }}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                <circle cx="12" cy="12" r="3"/>
                <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/>
              </svg>
            </span>
            <span style={{ flex: 1, fontSize: 13, color: 'var(--text-primary)' }}>{t('sidebar.settings')}</span>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="2" style={{ flexShrink: 0 }}>
              <polyline points="9 18 15 12 9 6"/>
            </svg>
          </div>

          {/* Update available (#261) */}
          {updateInfo?.updateAvailable && (
            <div
              onClick={() => { setMobileSidebarOpen(false); window.open(updateInfo.url, '_blank', 'noopener'); }}
              style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 14px', cursor: 'pointer', WebkitTapHighlightColor: 'transparent' }}
              onTouchStart={e => e.currentTarget.style.background = 'var(--bg-tertiary)'}
              onTouchEnd={e => e.currentTarget.style.background = ''}
              onTouchCancel={e => e.currentTarget.style.background = ''}
            >
              <span style={{ color: 'var(--accent)', display: 'flex', flexShrink: 0 }}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
              </span>
              <span style={{ flex: 1, fontSize: 13, color: 'var(--accent)' }}>{t('sidebar.updateAvailable', { version: updateInfo.latest })}</span>
            </div>
          )}

          {/* Lock */}
          {user?.hasLockPin && (
            <div
              onClick={() => { setMobileSidebarOpen(false); lockScreen(); }}
              style={{
                display: 'flex', alignItems: 'center', gap: 10,
                padding: '8px 14px', cursor: 'pointer',
                WebkitTapHighlightColor: 'transparent',
              }}
              onTouchStart={e => e.currentTarget.style.background = 'var(--bg-tertiary)'}
              onTouchEnd={e => e.currentTarget.style.background = ''}
              onTouchCancel={e => e.currentTarget.style.background = ''}
            >
              <span style={{ color: 'var(--text-tertiary)', display: 'flex', flexShrink: 0 }}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                  <rect x="3" y="11" width="18" height="11" rx="2"/>
                  <path d="M7 11V7a5 5 0 0110 0v4"/>
                </svg>
              </span>
              <span style={{ flex: 1, fontSize: 13, color: 'var(--text-primary)' }}>{t('sidebar.lock')}</span>
            </div>
          )}

          {/* Sign out */}
          <div
            onClick={() => signOut()}
            style={{
              display: 'flex', alignItems: 'center', gap: 10,
              paddingTop: 8, paddingLeft: 14, paddingRight: 14,
              paddingBottom: 'calc(var(--sab) + 12px)', cursor: 'pointer',
              WebkitTapHighlightColor: 'transparent',
            }}
            onTouchStart={e => e.currentTarget.style.background = 'var(--bg-tertiary)'}
            onTouchEnd={e => e.currentTarget.style.background = ''}
            onTouchCancel={e => e.currentTarget.style.background = ''}
          >
            <span style={{ color: 'var(--red, #f87171)', display: 'flex', flexShrink: 0 }}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                <path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/>
                <polyline points="16 17 21 12 16 7"/>
                <line x1="21" y1="12" x2="9" y2="12"/>
              </svg>
            </span>
            <span style={{ flex: 1, fontSize: 13, color: 'var(--red, #f87171)' }}>{t('sidebar.signOut')}</span>
          </div>
          </>
          )}
        </div>
      ) : (
        <>
          <div className="mail-sidebar-footer" style={{ padding: '4px 8px', display: 'flex', justifyContent: sidebarCollapsed ? 'center' : 'flex-start' }}>
            <button
              onClick={() => { setShowContacts(!showContacts); if (isMobile) setMobileSidebarOpen(false); }}
              title={t('contacts.title')}
              style={{
                width: 28, height: 28, borderRadius: 7,
                border: 'none', cursor: 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                background: showContacts ? 'var(--bg-hover)' : 'transparent',
                color: showContacts ? 'var(--accent)' : 'var(--text-tertiary)',
                transition: 'background 0.1s, color 0.1s',
              }}
              onMouseEnter={e => { if (!showContacts) { e.currentTarget.style.background = 'var(--bg-tertiary)'; e.currentTarget.style.color = 'var(--text-secondary)'; } }}
              onMouseLeave={e => { if (!showContacts) { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = 'var(--text-tertiary)'; } }}
            >
              {ICONS.contacts}
            </button>
          </div>
          <div className="mail-sidebar-footer" style={{ padding: '8px', borderTop: '1px solid var(--border-subtle)' }}>
          <div
            ref={userMenuBtnRef}
            onClick={openUserMenu}
            style={{
              display: 'flex', alignItems: 'center',
              gap: 8, padding: sidebarCollapsed ? '7px' : '7px 10px',
              borderRadius: 8, cursor: 'pointer',
              background: userMenuOpen ? 'var(--bg-hover)' : 'transparent',
              transition: 'background 0.1s',
              justifyContent: sidebarCollapsed ? 'center' : 'flex-start',
            }}
            onMouseEnter={e => { if (!userMenuOpen) e.currentTarget.style.background = 'var(--bg-tertiary)'; }}
            onMouseLeave={e => { if (!userMenuOpen) e.currentTarget.style.background = 'transparent'; }}
          >
            {user?.avatar ? (
              <img src={user.avatar} alt="" style={{ width: 26, height: 26, borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }} />
            ) : (
              <div style={{
                width: 26, height: 26, borderRadius: '50%', flexShrink: 0,
                background: 'var(--accent)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontSize: 12, fontWeight: 700, color: 'var(--accent-text)',
              }}>
                {((user?.displayName || user?.username || '?')[0]).toUpperCase()}
              </div>
            )}
            {!sidebarCollapsed && (
              <>
                <span style={{
                  flex: 1, fontSize: 13, fontWeight: 500,
                  color: 'var(--text-primary)',
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}>
                  {user?.displayName || user?.username || 'Account'}
                </span>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none"
                  stroke="var(--text-tertiary)" strokeWidth="2" style={{ flexShrink: 0 }}>
                  <polyline points="6 9 12 15 18 9"/>
                </svg>
              </>
            )}
          </div>
        </div>
        </>
      )}

      {/* User menu — desktop popover */}
      {userMenuOpen && !isMobile && (
        <div
          ref={userMenuPopoverRef}
          style={{
            position: 'fixed',
            bottom: descale(userMenuPos.bottom, uiScale),
            left: descale(userMenuPos.left, uiScale),
            width: 230,
            background: 'var(--bg-secondary)',
            border: '1px solid var(--border)',
            borderRadius: 10,
            zIndex: 4000,
            boxShadow: 'var(--shadow-modal)',
            overflow: 'hidden',
            animation: 'popover-in var(--motion-fast) var(--ease-emphasized) both',
          }}
        >
          <div style={{ padding: '10px 13px 9px', borderBottom: '1px solid var(--border-subtle)' }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>
              {user?.displayName || user?.username || 'Account'}
            </div>
            {user?.email && (
              <div style={{
                fontSize: 11, color: 'var(--text-tertiary)', marginTop: 2,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>
                {user.email}
              </div>
            )}
          </div>
          <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            padding: '8px 13px', gap: 10,
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
              <span style={{ color: 'var(--text-tertiary)', display: 'flex' }}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                  <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
                </svg>
              </span>
              <span style={{ fontSize: 13, color: 'var(--text-primary)' }}>{t('sidebar.blockImages')}</span>
            </div>
            <button
              onClick={async () => {
                try { await setBlockRemoteImages(!blockRemoteImages); }
                catch { addNotification({ title: t('message.whitelistFail.title') }); }
              }}
              style={{
                width: 36, height: 20, borderRadius: 10, border: 'none', cursor: 'pointer',
                background: blockRemoteImages ? 'var(--accent)' : 'var(--bg-tertiary)',
                position: 'relative', transition: 'background 0.2s', flexShrink: 0, padding: 0,
              }}
            >
              <span style={{
                position: 'absolute', top: 2, width: 16, height: 16, borderRadius: '50%',
                background: 'white', transition: 'left 0.2s',
                left: blockRemoteImages ? 18 : 2,
              }} />
            </button>
          </div>
          <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            padding: '8px 13px', gap: 10,
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
              <span style={{ color: 'var(--text-tertiary)', display: 'flex' }}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                  <path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/>
                  <circle cx="11.5" cy="13.5" r="2.5"/><line x1="15" y1="17" x2="13.3" y2="15.3"/>
                </svg>
              </span>
              <span style={{ fontSize: 13, color: 'var(--text-primary)' }}>{t('sidebar.searchAllFolders')}</span>
            </div>
            <button
              onClick={() => setSearchAllFolders(!searchAllFolders)}
              style={{
                width: 36, height: 20, borderRadius: 10, border: 'none', cursor: 'pointer',
                background: searchAllFolders ? 'var(--accent)' : 'var(--bg-tertiary)',
                position: 'relative', transition: 'background 0.2s', flexShrink: 0, padding: 0,
              }}
            >
              <span style={{
                position: 'absolute', top: 2, width: 16, height: 16, borderRadius: '50%',
                background: 'white', transition: 'left 0.2s',
                left: searchAllFolders ? 18 : 2,
              }} />
            </button>
          </div>
          <div style={{ height: 1, background: 'var(--border-subtle)', margin: '2px 0' }} />
          {updateInfo?.updateAvailable && (
            <>
              <CtxMenuItem
                icon={<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>}
                label={t('sidebar.updateAvailable', { version: updateInfo.latest })}
                onClick={() => { setUserMenuOpen(false); window.open(updateInfo.url, '_blank', 'noopener'); }}
              />
              <div style={{ height: 1, background: 'var(--border-subtle)', margin: '2px 0' }} />
            </>
          )}
          <CtxMenuItem icon={<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>} label={t('profile.editProfile')}
            onClick={() => { setUserMenuOpen(false); setShowProfile(true); }} />
          <CtxMenuItem icon={ICONS.settings} label={t('sidebar.settings')}
            onClick={() => { setAdminTab('accounts'); setShowAdmin(true); setUserMenuOpen(false); }} />
          {user?.hasLockPin && (
            <CtxMenuItem
              icon={<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg>}
              label={t('sidebar.lock')}
              onClick={() => { setUserMenuOpen(false); lockScreen(); }}
            />
          )}
          <CtxMenuItem icon={ICONS.logout} label={t('sidebar.signOut')} danger
            onClick={() => { setUserMenuOpen(false); signOut(); }} />
        </div>
      )}


      {/* Context menus */}
      {folderCtxMenu && (
        <SidebarCtxMenu
          x={folderCtxMenu.x}
          y={folderCtxMenu.y}
          title={folderCtxMenu.folderObj.name}
          subtitle={folderCtxMenu.folderObj.path}
          items={buildFolderMenuItems(folderCtxMenu.accountId, folderCtxMenu.folderObj)}
          onClose={() => setFolderCtxMenu(null)}
        />
      )}
      {accountCtxMenu && (
        <SidebarCtxMenu
          x={accountCtxMenu.x}
          y={accountCtxMenu.y}
          title={accountCtxMenu.account.name}
          subtitle={accountCtxMenu.account.email_address}
          items={buildAccountMenuItems(accountCtxMenu.account)}
          onClose={() => setAccountCtxMenu(null)}
        />
      )}
      {gmailMenu && (
        <SidebarCtxMenu
          x={gmailMenu.x}
          y={gmailMenu.y}
          title={gmailMenu.title}
          items={gmailMenu.items}
          onClose={() => setGmailMenu(null)}
        />
      )}
      {showProfile && <ProfileModal onClose={() => setShowProfile(false)} />}

      {confirmDialog && (
        <div style={{
          position: 'fixed', inset: 0, zIndex: 9000,
          background: 'rgba(0,0,0,0.55)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          padding: 24,
        }} onClick={() => setConfirmDialog(null)}>
          <div style={{
            background: 'var(--bg-secondary)', border: '1px solid var(--border-subtle)',
            borderRadius: 12, padding: '24px 24px 20px', maxWidth: 360, width: '100%',
            boxShadow: 'var(--shadow-modal)',
          }} onClick={e => e.stopPropagation()}>
            {confirmDialog.account && (
              <p style={{ margin: '0 0 6px', fontSize: 12, color: 'var(--text-secondary)' }}>
                {confirmDialog.account}
              </p>
            )}
            <p style={{ margin: '0 0 20px', fontSize: 14, color: 'var(--text-primary)', lineHeight: 1.5 }}>
              {confirmDialog.message}
            </p>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button onClick={() => setConfirmDialog(null)} className="btn-press" style={{
                padding: '7px 16px', borderRadius: 7, border: '1px solid var(--border-subtle)',
                background: 'transparent', color: 'var(--text-secondary)', cursor: 'pointer', fontSize: 13,
              }}>{t('common.cancel')}</button>
              <button onClick={() => { const fn = confirmDialog.onConfirm; setConfirmDialog(null); fn(); }} className="btn-press" style={{
                padding: '7px 16px', borderRadius: 7, border: 'none',
                background: 'var(--red)', color: 'white', cursor: 'pointer', fontSize: 13, fontWeight: 500,
              }}>{t('common.delete')}</button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}

// `alert` (the Scheduled entry's "2 need attention") adds a red dot and is said with the label.
const GMAIL_ICONS = {
  archive: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
      <rect x="2" y="4" width="20" height="5" rx="1"/><path d="M4 9v10a1 1 0 001 1h14a1 1 0 001-1V9"/><line x1="10" y1="13" x2="14" y2="13"/>
    </svg>
  ),
  label: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
      <path d="M3 6a2 2 0 012-2h10.6a2 2 0 011.5.7L21 12l-3.9 7.3a2 2 0 01-1.5.7H5a2 2 0 01-2-2z"/>
    </svg>
  ),
  labelFilled: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="none">
      <path d="M3 6a2 2 0 012-2h10.6a2 2 0 011.5.7L21 12l-3.9 7.3a2 2 0 01-1.5.7H5a2 2 0 01-2-2z"/>
    </svg>
  ),
  caret: (
    <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><path d="M8 5l9 7-9 7z"/></svg>
  ),
  chevron: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
  ),
  plus: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
  ),
  more: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>
  ),
};

// Inbox's Categories in the Gmail sidebar: every category but Primary, which is Inbox itself.
const GMAIL_CATEGORIES = ['social', 'promotion', 'newsletter', 'automated'];

// The Gmail layout's desktop navigation (#781), arranged as mail-view's Gmail sidebar: Compose,
// then (with several enabled accounts) an account switcher, Inbox, Starred, Snoozed, Sent,
// Drafts, Categories, More, and Labels. With one account picked every row is that account's own
// folder, so the rest of the app sees ordinary navigation; with All accounts a row is a token
// (utils/mailboxScope.js) that lists and counts every All Inboxes account's folder of that kind.
// Rows, counts, create, rename, delete and drop are MailFlow's own, reached through `native`.
const accountOptionLabel = (account) => (account.name ? `${account.name} (${account.email_address})` : account.email_address);

function GmailNav({ collapsed, native, children }) {
  const { t } = useTranslation();
  const {
    accounts, folders, selectedAccountId, selectedFolder, setSelectedAccount,
    unreadCounts, snoozedCount, scheduledCount, scheduledAttention, showContacts,
    categorizationEnabled, categoryCounts, activeCategory, setActiveCategory,
    hiddenFolders, folderOrder, collapsedFolders, toggleCollapsedFolder, openCompose,
  } = useStore();
  const [more, setMore] = useState(false);
  const [categoriesOpen, setCategoriesOpen] = useState(false);
  const [moreLabels, setMoreLabels] = useState(false);
  const {
    loadFolders, folderLoadErrors,
    creatingFolder, setCreatingFolder, createName, setCreateName, createInputRef,
    handleStartCreateFolder, handleCreateFolderSubmit, openFolderCtxMenu, openMenu,
    handleMsgDrop, msgDragTarget, setMsgDragTarget, renamingFolder, renameInput, openAccountRow,
  } = native;

  const enabled = accounts.filter(a => a.enabled);
  // One enabled account is the whole install: its rows are its own, with no switcher.
  const scopeAccount = selectedAccountId
    ? enabled.find(a => a.id === selectedAccountId) || null
    : (enabled.length === 1 ? enabled[0] : null);
  const allMode = !scopeAccount;
  const covered = allMode ? aggregateAccounts(accounts) : [scopeAccount];

  const onView = (accountId, folder) => !showContacts && selectedAccountId === accountId && selectedFolder === folder;
  const scopeId = scopeAccount && selectedAccountId ? scopeAccount.id : null;
  // A single-account install may sit on All Inboxes (no account selected): that is its Inbox.
  const isAt = (folder) => onView(scopeId, folder) || (scopeAccount && onView(null, folder) && folder === 'INBOX');

  const go = (folder) => setSelectedAccount(allMode ? null : scopeAccount.id, folder);
  const selectedRoles = scopeAccount ? accountRoles(scopeAccount, folders[scopeAccount.id]) : null;
  const roleRow = (role) => {
    if (allMode) {
      const pairs = aggregateTargets(roleToken(role), accounts, folders);
      return pairs.length ? { folder: roleToken(role), folders: targetFolders(pairs, folders) } : null;
    }
    const folder = selectedRoles[role];
    return folder ? { folder: folder.path, folders: [folder] } : null;
  };

  // ── Rows ────────────────────────────────────────────────────────────────────
  const row = ({ id, label, icon, active, onClick, badge = null, dropPath = null }) => (
    <button
      key={id}
      type="button"
      data-nav-id={id}
      data-mailbox-row=""
      className={`gmail-nav-item${active ? ' gmail-nav-item-active' : ''}${badge && !badge.total ? ' gmail-nav-item-unread' : ''}${dropClass(dropPath)}`}
      aria-current={active ? 'page' : undefined}
      title={collapsed ? label : undefined}
      aria-label={collapsed ? label : undefined}
      onClick={onClick}
      {...dropProps(dropPath)}
    >
      <span className="gmail-nav-icon">{icon}</span>
      <span className="gmail-nav-text">{label}</span>
      {badge && <span className="gmail-nav-count" title={badge.title}>{badge.text}</span>}
    </button>
  );

  // A folder row of the picked account takes dropped mail, as its tree row does.
  const dropKey = (path) => (!allMode && path ? `${scopeAccount.id}:${path}` : null);
  const dropClass = (path) => (dropKey(path) && msgDragTarget === dropKey(path) ? ' gmail-nav-item-drop' : '');
  const dropProps = (path) => (dropKey(path) ? {
    onDragOver: (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setMsgDragTarget(dropKey(path)); },
    onDragLeave: (e) => { if (!e.currentTarget.contains(e.relatedTarget)) setMsgDragTarget(null); },
    onDrop: (e) => handleMsgDrop(e, scopeAccount.id, path),
  } : {});

  const inboxBadge = (() => {
    if (allMode) return unreadBadge({ count: unreadCounts.total, stale: !unreadCounts.complete, max: 9999 });
    const snapshot = unreadCounts.snapshots?.[scopeAccount.id];
    const count = unreadCounts.byAccount[scopeAccount.id];
    return unreadBadge({ count, known: Number.isFinite(count) && snapshot?.known !== false, stale: snapshot?.stale, observedAt: snapshot?.observedAt, max: 9999 });
  })();
  const categoriesOn = categorizationEnabled || (!allMode && scopeAccount.categorization_enabled);
  const inInbox = isAt('INBOX');

  const sent = roleRow('sent');
  const drafts = roleRow('drafts');
  const spam = roleRow('spam');
  const trash = roleRow('trash');
  const archive = roleRow('archive');
  const snoozedVisible = snoozedCount > 0 || isAt(SNOOZED_FOLDER);
  const scheduledVisible = scheduledCount > 0 || scheduledAttention > 0 || onView(null, SCHEDULED_VIEW);

  // ── Labels ──────────────────────────────────────────────────────────────────
  const hiddenPaths = (accountId) => existingHiddenPaths(hiddenFolders[accountId], folders[accountId]);
  const isHidden = (accountId, path) => hiddenPaths(accountId).includes(path);
  const rank = allMode ? null : new Map(normalizeFolderOrder(folders[scopeAccount.id] || [], folderOrder[scopeAccount.id]).map((path, i) => [path, i]));
  const tree = mergedLabelTree(covered, folders, { isHidden, rank });
  const anyHidden = (nodes) => nodes.some(node => node.hidden || anyHidden(node.children));
  const collapseOwner = allMode ? 'all' : scopeAccount.id;

  const createInput = (depth) => (
    <div className="gmail-label-create" style={{ paddingLeft: 16 + depth * 12 }}>
      {allMode && creatingFolder && (
        <AccountMark accountId={creatingFolder.accountId} color={accounts.find(a => a.id === creatingFolder.accountId)?.color} size={6} />
      )}
      <input
        ref={createInputRef}
        value={createName}
        aria-label={creatingFolder?.parentPath ? t('sidebar.subfolderPh') : t('sidebar.gmail.labelName')}
        placeholder={creatingFolder?.parentPath ? t('sidebar.subfolderPh') : t('sidebar.gmail.labelName')}
        onChange={e => setCreateName(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') handleCreateFolderSubmit();
          if (e.key === 'Escape') { setCreatingFolder(null); setCreateName(''); }
          e.stopPropagation();
        }}
      />
      <button type="button" aria-label={t('common.save')} onClick={handleCreateFolderSubmit}>✓</button>
      <button type="button" aria-label={t('common.cancel')} onClick={() => { setCreatingFolder(null); setCreateName(''); }}>✕</button>
    </div>
  );

  const labelRows = (node, depth) => {
    const visibleChildren = node.children.filter(child => moreLabels || !child.hidden);
    const collapseKey = `${collapseOwner}:${allMode ? node.key : (node.members[0]?.path ?? node.key)}`;
    const open = !collapsedFolders.includes(collapseKey);
    const member = node.members[0];
    // A real \Noselect container has no mail to open but keeps the folder menu and subfolder create.
    const owner = member || node.containers[0];
    const selectable = node.members.some(m => !m.folder.no_select);
    const folderPath = allMode ? labelToken(node.key) : member?.path;
    const active = selectable && (allMode ? onView(null, folderPath) : isAt(folderPath));
    // The badge counts only what the row opens: the node's own folders (members are already the
    // selectable ones). Folded children keep their own rows, so counting them here would overstate.
    const badge = combinedBadge(node.members.map(member => member.folder), { max: 9999 });
    const fullName = labelKeyDisplay(node.key);
    return (
      <div className="gmail-label-branch" key={node.key}>
        <div
          className={`gmail-label-row${active ? ' gmail-nav-item-active' : ''}${node.hidden ? ' gmail-label-hidden' : ''}${dropClass(member?.path)}`}
          style={{ '--gmail-label-depth': depth }}
          onContextMenu={!allMode && owner ? (e) => openFolderCtxMenu(e, scopeAccount.id, owner.folder) : undefined}
          {...dropProps(member?.path)}
        >
          {visibleChildren.length > 0 && !collapsed && (
            <button type="button" className="gmail-label-caret" tabIndex={-1}
              aria-expanded={open}
              aria-label={t(open ? 'sidebar.gmail.collapseLabel' : 'sidebar.gmail.expandLabel', { name: node.name })}
              onClick={() => toggleCollapsedFolder(collapseOwner, collapseKey.slice(collapseOwner.length + 1))}>
              <span style={{ display: 'flex', transform: open ? 'rotate(90deg)' : 'none' }}>{GMAIL_ICONS.caret}</span>
            </button>
          )}
          {!allMode && owner && renamingFolder?.accountId === scopeAccount.id && renamingFolder?.path === owner.path ? renameInput() : <button
            type="button"
            className="gmail-label-link"
            data-nav-id={`label:${node.key}`}
            title={fullName}
            aria-current={active ? 'page' : undefined}
            disabled={!selectable}
            onClick={() => selectable && go(folderPath)}
          >
            <span className="gmail-label-icon">{GMAIL_ICONS.labelFilled}</span>
            <span className="gmail-nav-text">{node.name}</span>
            {badge && <span className="gmail-nav-count" title={badge.title}>{badge.text}</span>}
          </button>}
          {!collapsed && !allMode && owner && (
            <button type="button" className="gmail-label-more" tabIndex={-1}
              aria-label={t('sidebar.gmail.labelOptions', { name: node.name })}
              title={t('sidebar.gmail.labelOptions', { name: node.name })}
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                openFolderCtxMenu({ preventDefault() {}, stopPropagation() {}, clientX: rect.left, clientY: rect.bottom }, scopeAccount.id, owner.folder);
              }}>
              {GMAIL_ICONS.more}
            </button>
          )}
        </div>
        {open && !collapsed && visibleChildren.map(child => labelRows(child, depth + 1))}
        {!allMode && owner && creatingFolder?.accountId === scopeAccount.id && creatingFolder?.parentPath === owner.path && createInput(depth + 1)}
      </div>
    );
  };

  const startCreate = (e) => {
    if (!allMode) { handleStartCreateFolder(scopeAccount.id); return; }
    const candidates = enabled;
    if (candidates.length === 1) { handleStartCreateFolder(candidates[0].id); return; }
    const rect = e.currentTarget.getBoundingClientRect();
    openMenu({
      x: rect.left, y: rect.bottom,
      title: t('sidebar.gmail.createLabelIn'),
      items: candidates.map(account => ({
        label: account.name || account.email_address,
        icon: <AccountMark accountId={account.id} color={account.color} size={8} />,
        action: () => handleStartCreateFolder(account.id),
      })),
    });
  };

  // ── Account switcher ────────────────────────────────────────────────────────
  // Keeps the kind of mailbox on show: Sent in one account is Sent in the next, or All accounts.
  const switchAccount = (nextId) => {
    let target = null;
    if (selectedFolder === 'INBOX' || selectedFolder === SNOOZED_FOLDER || parseScopeToken(selectedFolder)) target = selectedFolder;
    else if (scopeAccount) {
      const role = ['inbox', ...AGGREGATE_ROLES].find(role => selectedRoles[role]?.path === selectedFolder);
      const label = accountLabels(scopeAccount, folders[scopeAccount.id] || []).find(l => l.folder.path === selectedFolder);
      target = role === 'inbox' ? 'INBOX' : role ? roleToken(role) : label ? labelToken(label.key) : null;
    }
    // A role or label resolves to the next account's own folder; Inbox, Snoozed and Starred stay.
    const path = nextId && target !== STARRED_VIEW && parseScopeToken(target)
      ? aggregateTargets(target, accounts.filter(a => a.id === nextId), folders, { includeAll: true })[0]?.[1]
      : target;
    setSelectedAccount(nextId, path || 'INBOX');
  };

  return (
    <>
      <div className="gmail-compose-wrap">
        <button type="button" className="gmail-compose-button" onClick={() => openCompose({})}
          title={collapsed ? t('sidebar.compose') : undefined} aria-label={collapsed ? t('sidebar.compose') : undefined}>
          <span className="gmail-compose-icon">{ICONS.compose}</span>
          <span className="gmail-compose-text">{t('sidebar.compose')}</span>
        </button>
      </div>
      {enabled.length >= 2 && (
        <label className="gmail-account-switcher">
          <span className="gmail-account-switcher-mark">
            {scopeAccount ? <AccountMark accountId={scopeAccount.id} color={scopeAccount.color} size={8} /> : ICONS.contacts}
          </span>
          {/* A long name cuts the address off; the title shows the whole of it. Collapsed, the mark
              is the whole control and the select fills it, so the switcher stays reachable there. */}
          <select aria-label={t('sidebar.gmail.account')} title={scopeAccount ? accountOptionLabel(scopeAccount) : t('sidebar.gmail.allAccounts')}
            value={scopeAccount?.id || ''} onChange={e => switchAccount(e.target.value || null)}>
            <option value="">{t('sidebar.gmail.allAccounts')}</option>
            {enabled.map(account => (
              <option key={account.id} value={account.id}>{accountOptionLabel(account)}</option>
            ))}
          </select>
          {GMAIL_ICONS.chevron}
        </label>
      )}
      <div className="gmail-sidebar-scroll">
        {enabled.filter(account => folderLoadErrors[account.id]).map(account => (
          <div key={account.id} role="alert" style={{ padding: 8 }}>
            {account.name || account.email_address}: {folderLoadErrors[account.id]}{' '}
            <button type="button" onClick={() => loadFolders(account.id)}>{t('common.retry')}</button>
          </div>
        ))}
        {enabled.filter(account => account.sync_error).map(account => (
          <div key={account.id} data-account-recovery={account.id} style={{ padding: 8 }}>
            <AccountMark accountId={account.id} color={account.color} size={8} style={{ boxShadow: '0 0 0 2px rgba(248,113,113,0.4)' }} />{' '}
            {account.name || account.email_address}{' '}
            <button type="button" title={t('accountErrors.label.openRow')} onClick={() => openAccountRow(account)}
              style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--red)', textDecoration: 'underline dotted' }}>
              {t(describeAccountError(account).labelKey)}
            </button>
          </div>
        ))}
        <nav className="gmail-navigation" aria-label={t('sidebar.gmail.folders')}>
          {row({
            id: 'inbox', label: t('folders.inbox'), icon: ICONS.inbox,
            active: inInbox && (activeCategory || 'primary') === 'primary',
            badge: inboxBadge,
            onClick: () => go('INBOX'),
            dropPath: 'INBOX',
          })}
          {row({ id: 'starred', label: t('sidebar.gmail.starred'), icon: ICONS.star, active: isAt(STARRED_VIEW), onClick: () => go(STARRED_VIEW) })}
          {snoozedVisible && row({ id: 'snoozed', label: t('sidebar.snoozed'), icon: ICONS.snoozed, active: isAt(SNOOZED_FOLDER), onClick: () => go(SNOOZED_FOLDER) })}
          {sent && row({ id: 'sent', label: t('folders.sent'), icon: ICONS.sent, active: isAt(sent.folder), onClick: () => go(sent.folder), dropPath: sent.folder })}
          {drafts && row({ id: 'drafts', label: t('folders.drafts'), icon: ICONS.drafts, active: isAt(drafts.folder), onClick: () => go(drafts.folder),
            badge: (() => { const b = combinedBadge(drafts.folders, { kind: 'total' }); return b && { ...b, title: t('sidebar.gmail.draftsTitle') }; })() })}
          {categoriesOn && (
            <>
              <button type="button" className="gmail-nav-item gmail-category-toggle" data-nav-id="categories"
                aria-expanded={categoriesOpen} onClick={() => setCategoriesOpen(v => !v)}
                title={collapsed ? t('sidebar.gmail.categories') : undefined} aria-label={collapsed ? t('sidebar.gmail.categories') : undefined}>
                <span className="gmail-category-caret" style={{ transform: categoriesOpen ? 'rotate(90deg)' : 'none' }}>{GMAIL_ICONS.caret}</span>
                <span className="gmail-nav-icon">{GMAIL_ICONS.label}</span>
                <span className="gmail-nav-text">{t('sidebar.gmail.categories')}</span>
              </button>
              {categoriesOpen && (
                <div className="gmail-category-items">
                  {GMAIL_CATEGORIES.map(cat => row({
                    id: `category:${cat}`, label: t(`messageList.categories.${cat}`), icon: GMAIL_ICONS.label,
                    active: inInbox && activeCategory === cat,
                    badge: unreadBadge({ count: categoryCounts[cat], known: Number.isFinite(categoryCounts[cat]), max: 9999 }),
                    onClick: () => { go('INBOX'); setActiveCategory(cat); },
                  }))}
                </div>
              )}
            </>
          )}
          {more && (
            <>
              {scheduledVisible && row({
                id: 'scheduled', label: t('sidebar.scheduled'), icon: <SendLaterIcon size={16} />,
                active: onView(null, SCHEDULED_VIEW), onClick: () => setSelectedAccount(null, SCHEDULED_VIEW),
                badge: unreadBadge({ count: scheduledCount }),
              })}
              {spam && row({ id: 'spam', label: t('folders.spam'), icon: ICONS.spam, active: isAt(spam.folder), onClick: () => go(spam.folder),
                badge: combinedBadge(spam.folders, { max: 9999 }), dropPath: spam.folder })}
              {trash && row({ id: 'trash', label: t('folders.trash'), icon: ICONS.trash, active: isAt(trash.folder), onClick: () => go(trash.folder), dropPath: trash.folder })}
              {archive && row({ id: 'archive', label: t('folders.archive'), icon: GMAIL_ICONS.archive, active: isAt(archive.folder), onClick: () => go(archive.folder), dropPath: archive.folder })}
            </>
          )}
          <button type="button" className="gmail-nav-item" data-nav-id="more" aria-expanded={more} onClick={() => setMore(v => !v)}
            title={collapsed ? t(more ? 'sidebar.gmail.less' : 'sidebar.gmail.more') : undefined}
            aria-label={collapsed ? t(more ? 'sidebar.gmail.less' : 'sidebar.gmail.more') : undefined}>
            <span className={`gmail-nav-icon${more ? ' gmail-chevron-up' : ''}`}>{GMAIL_ICONS.chevron}</span>
            <span className="gmail-nav-text">{t(more ? 'sidebar.gmail.less' : 'sidebar.gmail.more')}</span>
          </button>
        </nav>
        <section className="gmail-labels" aria-label={t('sidebar.gmail.labels')}>
          <div className="gmail-labels-heading">
            <h2>{t('sidebar.gmail.labels')}</h2>
            <button type="button" className="gmail-create-label" aria-label={t('sidebar.gmail.createLabel')} title={t('sidebar.gmail.createLabel')}
              onClick={startCreate}>
              {GMAIL_ICONS.plus}
            </button>
          </div>
          {creatingFolder && !creatingFolder.parentPath && (allMode || creatingFolder.accountId === scopeAccount.id) && createInput(0)}
          {tree.filter(node => moreLabels || !node.hidden).map(node => labelRows(node, 0))}
          {anyHidden(tree) && (
            <button type="button" className="gmail-nav-item gmail-labels-more" data-nav-id="more-labels" aria-expanded={moreLabels}
              onClick={() => setMoreLabels(v => !v)}
              title={collapsed ? t(moreLabels ? 'sidebar.gmail.less' : 'sidebar.gmail.more') : undefined}>
              <span className={`gmail-nav-icon${moreLabels ? ' gmail-chevron-up' : ''}`}>{GMAIL_ICONS.chevron}</span>
              <span className="gmail-nav-text">{t(moreLabels ? 'sidebar.gmail.less' : 'sidebar.gmail.more')}</span>
            </button>
          )}
        </section>
        {children && <div className="gmail-favorites">{children}</div>}
      </div>
    </>
  );
}

function NavItem({ icon, label, active, collapsed, badge, badgeStale = false, badgeTitle, alert = null, onClick, mailboxRow = false }) {
  const navBadge = unreadBadge({ count: badge, stale: badgeStale, max: 999 });
  // The name says what the badge and the dot show: "Scheduled, Waiting to be sent: 1, Need
  // attention: 3". Only an entry with its own badge title (Scheduled) names its count.
  const parts = [label, badgeTitle && navBadge ? badgeTitle : null, alert].filter(Boolean);
  const name = parts.length > 1 ? parts.join(', ') : null;
  return (
    <div
      data-mailbox-row={mailboxRow ? '' : undefined}
      className={active ? 'nav-item nav-item-active' : 'nav-item'}
      onClick={onClick}
      onKeyDown={activateOnKey(onClick)}
      role="button"
      tabIndex={0}
      title={name || collapsedTooltip(label, collapsed)}
      aria-label={name || collapsedTooltip(label, collapsed)}
      style={{
        display: 'flex', alignItems: 'center',
        gap: 8, padding: collapsed ? '9px' : '8px 10px',
        borderRadius: 7, cursor: 'pointer',
        background: active ? 'var(--bg-hover)' : 'transparent',
        color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
        transition: 'background 0.1s, color 0.1s',
        justifyContent: collapsed ? 'center' : 'flex-start',
        position: 'relative',
      }}
      onMouseEnter={e => {
        if (!active) { e.currentTarget.style.background = 'var(--bg-tertiary)'; e.currentTarget.style.color = 'var(--text-primary)'; }
      }}
      onMouseLeave={e => {
        if (!active) { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = 'var(--text-secondary)'; }
      }}
    >
      <span style={{ flexShrink: 0 }}>{icon}</span>
      {!collapsed && (
        <>
          <span style={{ fontSize: 13, fontWeight: active ? 500 : 400, flex: 1 }}>{label}</span>
          {alert && (
            <span data-nav-alert="" aria-hidden="true" style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--red)', flexShrink: 0 }} />
          )}
          {navBadge && (
            <span title={badgeTitle || navBadge.title} style={{
              fontSize: 11, fontWeight: 600, color: 'var(--accent-text)',
              background: 'var(--accent)', padding: '1px 7px',
              borderRadius: 10, minWidth: 20, textAlign: 'center',
            }}>
              {navBadge.text}
            </span>
          )}
        </>
      )}
      {collapsed && (navBadge || alert) && (
        <div style={{
          position: 'absolute', top: 6, right: 6,
          width: 7, height: 7, borderRadius: '50%',
          background: alert ? 'var(--red)' : 'var(--accent)',
        }} />
      )}
    </div>
  );
}
