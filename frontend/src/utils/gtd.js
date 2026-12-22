import { gtdRowSession, gtdRowChanged } from './gtdRowEvents.js';
// Pure helpers for GTD display surfaces. Kept free of React/DOM so they can be
// unit-tested under `node --test` at their pure seams.

// A commitment older than this many days is shown with a red-tinted aging chip.
// Module constant (no "N stale" header aggregate — per-row only).
export const STALE_DAYS = 14;

// GTD state display colors (contrast-validated set). Inline-style values, not
// theme vars — five distinct per-state hues (plus the neutral someday grey)
// don't map onto the four accent/green/red/amber tokens the theme exposes.
export const GTD_COLORS = {
  todo: '#4A9EDD',
  watch: '#D9B430',
  delegated: '#E08B3D',
  someday: 'var(--text-tertiary)',
  reference: '#7157d9',
  done: '#2FBD85',
};

// Same-hue ~15% alpha backgrounds for count chips / kind chips (color recipe:
// saturated glyph/text + same-hue low-alpha chip + always a text label).
export const GTD_CHIP_BG = {
  todo: 'rgba(74,158,221,0.16)',
  watch: 'rgba(217,180,48,0.15)',
  delegated: 'rgba(224,139,61,0.15)',
  someday: 'rgba(139,139,155,0.16)',
  reference: 'rgba(113,87,217,0.16)',
  done: 'rgba(47,189,133,0.14)',
};

// GTD section display order (Waiting merges watch + delegated): Todo → Waiting →
// Reference → Someday — actionable items first, then delegated/waiting-on items,
// then reference material, then someday/maybe deferred to last.
export const GTD_DISPLAY_SECTION_ORDER = ['todo', 'waiting', 'reference', 'someday'];

// The five GTD states and their default state→folder map (mirrors the backend
// gtdConfig defaults). Classify actions COPY into the resolved folder.
export const GTD_STATES = ['todo', 'watch', 'delegated', 'someday', 'reference'];
export const DEFAULT_GTD_FOLDERS = {
  todo: 'Todo', watch: 'Watch', delegated: 'Delegated', someday: 'Someday', reference: 'Reference',
};

// Merge an account's stored gtd_folders overrides over the defaults (same shape
// the backend getGtdConfig produces).
export function resolveAccountGtdFolders(account) {
  const stored = account?.gtd_folders && typeof account.gtd_folders === 'object' && !Array.isArray(account.gtd_folders)
    ? account.gtd_folders : {};
  return { ...DEFAULT_GTD_FOLDERS, ...stored };
}

// Reduce a settings-form folder map to only the entries that differ from the
// defaults, trimmed. Stored as the account's gtd_folders so an untouched mapping
// persists as {} ("all defaults") and a later default change still propagates. A
// blank field falls back to its default (dropped here).
export function diffGtdFolders(folders) {
  const out = {};
  for (const state of GTD_STATES) {
    const v = (folders?.[state] ?? '').trim();
    if (v && v !== DEFAULT_GTD_FOLDERS[state]) out[state] = v;
  }
  return out;
}

// Detect GTD states whose resolved folder path collides with another state's.
// Mirrors the backend guard so the settings form can block a save before it hits
// the API: a blank field falls back to its default (and both sides are trimmed)
// before comparison, so two states pointing at the same folder — by override or by
// a typo onto another state's default name — are caught. Returns collision groups
// [{ folder, states }], empty when all five are distinct.
export function findGtdFolderCollisions(folders) {
  const byFolder = {};
  for (const state of GTD_STATES) {
    const path = (folders?.[state] ?? '').trim() || DEFAULT_GTD_FOLDERS[state];
    (byFolder[path] ||= []).push(state);
  }
  return Object.entries(byFolder)
    .filter(([, states]) => states.length > 1)
    .map(([folder, states]) => ({ folder, states }));
}

// Which GTD states a message's thread is currently labelled with, given the
// thread's folder paths and the account's resolved state→folder map. Drives the
// "Remove from <state>" context-menu options (only shown for labels present).
export function gtdStatesInFolders(folders, resolvedMap) {
  const set = new Set(Array.isArray(folders) ? folders : []);
  return GTD_STATES.filter(state => set.has(resolvedMap?.[state]));
}

// Whole days between a thread head's date and now. null when there is no
// parseable date. Future dates clamp to 0 (a freshly-synced head can carry a
// clock-skewed date slightly ahead of the client).
export function agingDays(dateStr, now = Date.now()) {
  if (!dateStr) return null;
  const t = new Date(dateStr).getTime();
  if (!Number.isFinite(t)) return null;
  const days = Math.floor((now - t) / (24 * 60 * 60 * 1000));
  return days < 0 ? 0 : days;
}

export function isStale(days) {
  return days != null && days > STALE_DAYS;
}

export function agingLabel(days) {
  if (days == null) return '';
  return `⏱ ${days}d`;
}

// Derive a GTD entry's display fields from its thread + section key. A merged-Waiting
// row carries gtdKinds (watch and/or delegated); everything else uses the section's own
// state for its left border and aging-pill color. The primary kind (kinds[0], watch-first)
// drives both — so a merged W+D row reads as watch (yellow), matching the Waiting section
// color. Age comes from the conservative (older) waiting date on a merged row; agingDate
// falls back to the row's own date for a single-kind row. Shared by the GTD display surfaces.
export function resolveRowDisplay(thread, sectionKey) {
  const isWaiting = sectionKey === 'waiting';
  const kinds = isWaiting ? (thread.gtdKinds?.length ? thread.gtdKinds : [thread.gtdKind || 'watch']) : [];
  const rowState = isWaiting ? (kinds[0] || 'watch') : sectionKey;
  const unread = !thread.is_read;
  const days = agingDays(thread.agingDate ?? thread.date);
  const stale = isStale(days);
  const sender = thread.from_name || thread.from_email || '';
  return { kinds, rowState, unread, days, stale, sender };
}

// Whether GTD display surfaces apply to the current context.
// Gated first on the user having the GTD plugin activated (deactivating hides every GTD surface,
// independent of per-account config), then: unified (no account selected) → any account with GTD
// on; single account → that account's flag only. gtdActivated defaults true so callers that don't
// yet thread activation (and the unit tests) keep the pre-plugin behavior.
export function gtdActiveForContext(accounts, selectedAccountId, gtdActivated = true) {
  if (!gtdActivated) return false;
  if (!Array.isArray(accounts) || accounts.length === 0) return false;
  if (selectedAccountId == null) {
    return accounts.some(a => a?.gtd_enabled && a?.include_in_unified_inbox !== false);
  }
  const acct = accounts.find(a => a?.id === selectedAccountId);
  return !!acct?.gtd_enabled;
}

const EMPTY_SECTION = { total: 0, unread: 0, threads: [] };

function normSection(section) {
  if (!section) return EMPTY_SECTION;
  return {
    total: Number(section.total) || 0,
    unread: Number(section.unread) || 0,
    threads: Array.isArray(section.threads) ? section.threads : [],
  };
}

// Thread identity for deduping the merged Waiting view. The same thread labelled
// BOTH Watch and Delegated yields two heads (one per state) that must collapse to a
// single row. message_id is preferred (stable across accounts, matching the
// backend's cross-account dedupe), then the row id — no thread_key step, to match
// the backend's analogous dedupe (gtdSections.js: message_id || id).
function waitingIdentity(t) {
  return t.message_id || t.id;
}

const WAITING_KIND_ORDER = ['watch', 'delegated'];

// Merge the watch + delegated sections into one WAITING view. Heads are interleaved
// newest-first and deduped by thread identity: a thread in both folders becomes ONE
// row that carries both kinds (gtdKinds, ordered W then D), displays the newer head's
// date, and ages from the OLDER of its two waiting dates (agingDate — conservative,
// so the aging chip reflects the longest time actually waiting). Each surviving row
// also keeps a single gtdKind (its primary/first kind) for the left-border colour and
// snippet fallback.
//
// Counts: prefer the server's `waiting` rollup, which dedupes a both-labelled thread
// across the FULL watch ∪ delegated set — correct even when the overlap sits past the
// per-section head window this client holds. Only when that rollup is absent (a stale
// payload) do we fall back to deducing the dedupe from the visible heads: sum the two
// totals and subtract the collapses we can actually see, which drifts high once an
// overlap escapes the window.
export function mergeWaiting(watch, delegated, waiting) {
  const w = normSection(watch);
  const d = normSection(delegated);
  const tagged = [
    ...w.threads.map(t => ({ ...t, gtdKind: 'watch' })),
    ...d.threads.map(t => ({ ...t, gtdKind: 'delegated' })),
  ].sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));

  const byId = new Map();
  const order = [];
  let dupCount = 0;        // rows collapsed onto an existing thread
  let dupUnread = 0;       // of those, how many double-counted an unread thread (both copies unread)
  for (const row of tagged) {
    const key = waitingIdentity(row);
    const existing = byId.get(key);
    if (!existing) {
      // First-seen head is the newer one (tagged is newest-first): it owns display.
      byId.set(key, { ...row, gtdKinds: [row.gtdKind], agingDate: row.date });
      order.push(key);
      continue;
    }
    dupCount += 1;
    // The per-folder unread sums count each unread copy once, so a both-labelled thread is
    // over-counted only when BOTH its copies are unread — subtract exactly then. Any single
    // unread copy already yields the correct 1 (undoing this only for the older copy dropped
    // a newer-read + older-unread thread to 0).
    if (!row.is_read && !existing.is_read) dupUnread += 1;
    if (!existing.gtdKinds.includes(row.gtdKind)) existing.gtdKinds.push(row.gtdKind);
    // Age from the earlier of the two dates.
    if (row.date && (!existing.agingDate || new Date(row.date) < new Date(existing.agingDate))) {
      existing.agingDate = row.date;
    }
  }

  const threads = order.map(key => {
    const row = byId.get(key);
    row.gtdKinds.sort((a, b) => WAITING_KIND_ORDER.indexOf(a) - WAITING_KIND_ORDER.indexOf(b));
    row.gtdKind = row.gtdKinds[0];
    return row;
  });

  const rollup = waiting && typeof waiting === 'object' ? waiting : null;
  return {
    total: rollup ? Math.max(0, Number(rollup.total) || 0) : Math.max(0, w.total + d.total - dupCount),
    unread: rollup ? Math.max(0, Number(rollup.unread) || 0) : Math.max(0, w.unread + d.unread - dupUnread),
    threads,
  };
}

// Ordered GTD display sections with Waiting merged. Each entry:
// { key, total, unread, threads }.
export function buildGtdDisplaySections(sections) {
  const s = sections || {};
  const waiting = mergeWaiting(s.watch, s.delegated, s.waiting);
  const byKey = {
    todo: normSection(s.todo),
    waiting,
    reference: normSection(s.reference),
    someday: normSection(s.someday),
  };
  return GTD_DISPLAY_SECTION_ORDER.map(key => ({ key, ...byKey[key] }));
}

// Optimistically drop a thread's head from the given GTD state sections (after a
// done/delete/move so the GTD entry vanishes instantly; the gtd refetch reconciles the
// authoritative counts). identity is message_id||id; states are the backend section keys
// whose labels were removed (todo/watch/delegated/…). Also keeps the deduped Waiting
// rollup in step: a thread removed from watch and/or delegated adjusts sections.waiting
// ONCE (total -1; unread -1 if any removed waiting copy was unread) — because a thread in
// both folders is a single Waiting row — so the Waiting badge is correct instantly instead
// of only after the refetch. Returns the same sections reference when nothing changed, a
// new object otherwise; never mutates the input.
export function removeGtdThreadFromSections(sections, identity, states) {
  if (!sections || identity == null) return sections;
  const next = { ...sections };
  let changed = false;
  let waitingRemoved = false;   // present in watch and/or delegated → adjust rollup once
  let waitingUnread = false;    // any removed waiting copy was unread
  for (const key of states || []) {
    const sec = sections[key];
    if (!sec || !Array.isArray(sec.threads)) continue;
    let removed = 0, removedUnread = 0;
    const threads = sec.threads.filter(th => {
      if ((th.message_id || th.id) !== identity) return true;
      removed += 1;
      if (!th.is_read) removedUnread += 1;
      return false;
    });
    if (!removed) continue;
    changed = true;
    if (key === 'watch' || key === 'delegated') {
      waitingRemoved = true;
      if (removedUnread) waitingUnread = true;
    }
    next[key] = {
      total: Math.max(0, (Number(sec.total) || 0) - removed),
      unread: Math.max(0, (Number(sec.unread) || 0) - removedUnread),
      threads,
    };
  }
  if (waitingRemoved && sections.waiting && typeof sections.waiting === 'object') {
    next.waiting = {
      ...sections.waiting,
      total: Math.max(0, (Number(sections.waiting.total) || 0) - 1),
      unread: Math.max(0, (Number(sections.waiting.unread) || 0) - (waitingUnread ? 1 : 0)),
    };
  }
  return changed ? next : sections;
}

export function snapshotGtdThreadRemoval(sections, identity, states) {
  if (!sections || identity == null) return null;
  const removedByState = {};
  for (const key of [...new Set(states || [])]) {
    const sec = sections[key];
    if (!sec || !Array.isArray(sec.threads)) continue;
    const rows = [];
    sec.threads.forEach((thread, index) => {
      if ((thread.message_id || thread.id) === identity) rows.push({ index, thread });
    });
    if (rows.length) removedByState[key] = rows;
  }
  return Object.keys(removedByState).length ? { identity, removedByState } : null;
}

export function restoreGtdThreadRemoval(sections, snapshot) {
  if (!sections || !snapshot) return sections;
  const next = { ...sections };
  let changed = false;
  let restoredWaiting = false;
  let restoredWaitingUnread = false;

  for (const [key, rows] of Object.entries(snapshot.removedByState)) {
    const sec = sections[key];
    if (!sec || !Array.isArray(sec.threads)) continue;
    const threads = [...sec.threads];
    let restored = 0;
    let restoredUnread = 0;
    for (const row of rows) {
      if (threads.some(thread => (thread.message_id || thread.id) === snapshot.identity)) continue;
      threads.splice(Math.min(row.index, threads.length), 0, row.thread);
      restored += 1;
      if (!row.thread.is_read) restoredUnread += 1;
    }
    if (!restored) continue;
    changed = true;
    if (key === 'watch' || key === 'delegated') {
      restoredWaiting = true;
      if (restoredUnread) restoredWaitingUnread = true;
    }
    next[key] = {
      ...sec,
      total: (Number(sec.total) || 0) + restored,
      unread: (Number(sec.unread) || 0) + restoredUnread,
      threads,
    };
  }

  if (restoredWaiting && sections.waiting && typeof sections.waiting === 'object') {
    next.waiting = {
      ...sections.waiting,
      total: (Number(sections.waiting.total) || 0) + 1,
      unread: (Number(sections.waiting.unread) || 0) + (restoredWaitingUnread ? 1 : 0),
    };
  }
  return changed ? next : sections;
}

// Optimistically flip a section thread's read flag across every state it is labelled with
// (a merged Waiting row lives in both watch and delegated), so a GTD entry's bold/normal
// styling updates instantly on a mark-read/unread; the gtd refetch reconciles. Also nudges
// the deduped Waiting rollup's unread ONCE (a row in both watch and delegated flips the
// merged unread by one, not two); the rollup total is unaffected — the thread stays in
// Waiting, only its read styling changes. Returns the same sections reference when nothing
// changed, a new object otherwise; never mutates the input.
export function setGtdThreadReadInSections(sections, identity, isRead) {
  if (!sections || identity == null) return sections;
  const next = { ...sections };
  let changed = false;
  let waitingTouched = false;
  for (const [key, sec] of Object.entries(sections)) {
    if (!sec || !Array.isArray(sec.threads)) continue;
    let unreadDelta = 0, touched = false;
    const threads = sec.threads.map(th => {
      if ((th.message_id || th.id) !== identity || !!th.is_read === isRead) return th;
      touched = true;
      unreadDelta += isRead ? -1 : 1;
      return { ...th, is_read: isRead };
    });
    if (!touched) continue;
    changed = true;
    if (key === 'watch' || key === 'delegated') waitingTouched = true;
    next[key] = { ...sec, threads, unread: Math.max(0, (Number(sec.unread) || 0) + unreadDelta) };
  }
  if (waitingTouched && sections.waiting && typeof sections.waiting === 'object') {
    next.waiting = {
      ...sections.waiting,
      unread: Math.max(0, (Number(sections.waiting.unread) || 0) + (isRead ? -1 : 1)),
    };
  }
  return changed ? next : sections;
}

// Which message rows a GTD entry's read-toggle should act on. Section rows carry THREAD-LEVEL
// unread (a thread is unread while ANY copy is unread), which makes the two directions
// asymmetric:
//   - mark READ must reach every message in the thread: the head alone (plus the
//     server's same-message_id fan-out) misses a sibling reply that exists only in
//     INBOX, so the thread would stay unread and the refetch would revert the flip;
//   - mark UNREAD needs only the head copy — one unread copy already makes the thread
//     unread, and flipping every sibling would bold the whole thread in the inbox.
// getThread is injected (like openDeepLinkMessage) so the seam stays unit-testable.
// Degrades to the head id when the thread lookup fails or returns nothing: bulk-read
// still flips the head's copies and the gtd refetch re-shows any residual unread.
export async function collectThreadReadIds(thread, read, getThread) {
  if (!read || !getThread || !thread?.thread_key) return [thread.id];
  try {
    const { messages } = await getThread(thread.thread_key);
    const ids = (Array.isArray(messages) ? messages : []).map(m => m?.id).filter(Boolean);
    return ids.length ? ids : [thread.id];
  } catch {
    return [thread.id];
  }
}

export function scheduleGtdThreadAutoRead(thread, {
  markReadBehavior,
  markReadDelay,
  readThread,
  setTimer = setTimeout,
} = {}) {
  if (!thread || thread.is_read || markReadBehavior === 'manual') return null;
  if (markReadBehavior === 'delay') {
    const seconds = Math.max(1, Number(markReadDelay) || 1);
    return setTimer(() => readThread(thread, true), seconds * 1000);
  }
  readThread(thread, true);
  return null;
}

export async function openGtdThreadWithAutoRead(thread, {
  openThread,
  isCancelled,
  getPreferences,
  readThread,
  setTimer,
  publishTimer,
}) {
  const message = await openThread();
  if (!message || isCancelled()) return null;
  const { markReadBehavior, markReadDelay } = getPreferences();
  const timerHandle = scheduleGtdThreadAutoRead(thread, {
    markReadBehavior,
    markReadDelay,
    readThread,
    setTimer,
  });
  publishTimer(timerHandle);
  return timerHandle;
}

export function sectionBadge(count) {
  const n = Number(count) || 0;
  if (n <= 0) return '';
  return n > 99 ? '99+' : String(n);
}

// Whether a list row is the currently selected message. Matches across the multi-folder
// model, where one message's INBOX copy and its label-folder copy are distinct DB rows (each
// with its own id) that share an RFC message_id: so a GTD entry and the inbox row for the same
// email highlight together even though their ids differ. Prefers message_id when BOTH the row
// and the selection carry one — never matches two null/absent message_ids — and otherwise
// falls back to exact id equality, which is all a single-copy account (or a row/selection
// without a message_id) ever needs.
//
// That identity match is scoped to one account. The copies it is meant to light up together
// (an INBOX row and its label-folder row, a GTD sidebar entry and the flat list row) always
// belong to the same account. Two accounts' copies of one email, which the list now renders as
// two separate rows (#476), share a Message-ID but are separate mail, so matching on the
// Message-ID alone would highlight both when the user clicked one. When either side's account
// is unknown the match stays as it was, rather than guessing. Pure and unit-testable.
export function isSelectedRow(row, selectedId, selectedMid, selectedAccountId) {
  if (!row) return false;
  if (selectedMid != null && row.message_id != null && row.message_id === selectedMid) {
    const differentAccount = selectedAccountId != null && row.account_id != null
      && row.account_id !== selectedAccountId;
    if (!differentAccount) return true;
  }
  return row.id != null && row.id === selectedId;
}

// A stable identity for a message list row: the RFC Message-ID when present, else the (volatile)
// DB row id. The row's UUID id is regenerated whenever a message is purged and re-inserted
// (folder move / resync / UID change), so deduplicating a list by id ALONE lets a reindexed
// message linger under its old id AND reappear under the new one — two rows with the same
// Message-ID, which the message-list renders as a visible duplicate (and isSelectedRow highlights
// together). Keying on the Message-ID collapses those; rows without one keep id identity so two
// distinct id-only rows never merge. Namespaced so a Message-ID can never collide with a UUID.
// Pure. Mirrors the identity rule in isSelectedRow / pickThreadMessage.
export function messageIdentity(m) {
  if (!m) return null;
  return m.message_id ? `mid:${m.message_id}` : `id:${m.id}`;
}

// Merge a freshly-fetched page of messages into an existing list, keyed by messageIdentity:
//  - an incoming row with the SAME DB id as an existing row is dropped (the existing copy may
//    carry optimistic local-only fields a network refresh lost, e.g. unread_count);
//  - an incoming row that shares a Message-ID with an existing row but carries a NEW id (the
//    message was purged+reinserted, regenerating its id) REPLACES that stale row in place, so a
//    reindexed message never shows as a duplicate and the surviving row is the fresh, clickable one;
//  - anything genuinely new is appended, de-duplicated within the incoming batch by identity.
// Returns the original array reference unchanged when nothing was added or replaced, so callers can
// skip a no-op state update. Pure.
export function appendMessagesByIdentity(existing, incoming) {
  const items = (incoming || []).filter(Boolean);
  if (items.length === 0) return existing;

  const existingIds = new Set(existing.map(m => m.id));
  // EVERY row index per Message-ID, not just the last one. Since #476 the list can hold one
  // row per account for a single Message-ID, and a single-index map pointed at whichever
  // landed last: a reindexed row from any other account then compared itself against the
  // wrong copy, concluded the two were independent deliveries, and appended instead of
  // replacing. That is the duplicate #378 exists to stop, and only the last account in the
  // list happened to behave.
  const idxByMid = new Map();
  existing.forEach((m, i) => {
    if (!m.message_id) return;
    const seen = idxByMid.get(m.message_id);
    if (seen) seen.push(i); else idxByMid.set(m.message_id, [i]);
  });

  let messages = existing;
  let mutated = false;
  const additions = [];
  // Scoped by delivery, not bare identity: two INBOX copies of one email in two different
  // accounts are separate mail (areIndependentDeliveries) and both must survive the batch.
  // Any other same-identity pair this lets through is collapsed by the dedupeByIdentity pass
  // on `additions` below, which applies exactly the same rule.
  const deliveryKey = m => (m?.folder === 'INBOX' && m?.account_id
    ? `${messageIdentity(m)}@${m.account_id}`
    : messageIdentity(m));
  const takenKeys = new Set(); // deliveries already consumed from the incoming batch

  for (const m of items) {
    if (existingIds.has(m.id)) continue;   // exact same row already present — keep existing
    const key = deliveryKey(m);
    if (takenKeys.has(key)) continue;      // a same-delivery incoming row was already handled
    takenKeys.add(key);
    if (m.message_id && idxByMid.has(m.message_id)) {
      const candidates = idxByMid.get(m.message_id);
      // The incoming row belongs to ONE delivery, so pick the held row representing that same
      // delivery. Most specific first, because a loose match that happens to sit earlier in
      // the list would absorb the replacement and leave the row it should have replaced in
      // place, which is how a duplicate appears:
      //   1. same account AND same folder: a reindexed row replacing itself;
      //   2. same account, other folder: the account's other copy of the message;
      //   3. account unknown on either side: no better information, old behavior.
      const pick = predicate => candidates.find(i => predicate(messages[i]));
      const sameAccountAs = held => held?.account_id && m.account_id && held.account_id === m.account_id;
      let at = pick(held => sameAccountAs(held) && held.folder === m.folder)
        ?? pick(sameAccountAs)
        ?? pick(held => !held?.account_id || !m.account_id);
      if (at === undefined) {
        // No copy from this account. If every row already here is an independent delivery,
        // this is simply another one and gets its own row.
        if (candidates.every(i => areIndependentDeliveries(messages[i], m))) {
          additions.push(m);
          continue;
        }
        // Otherwise rank against a copy that is NOT independent of it: the cross-account
        // Sent twin, which still collapses (#378).
        at = candidates.find(i => !areIndependentDeliveries(messages[i], m));
      }
      const held = messages[at];
      // Two different things share a Message-ID here, and they need opposite handling.
      //
      // SAME account: the row was purged and reinserted, regenerating its id. The held row is
      // stale and unclickable, so it must be replaced no matter how it compares.
      //
      // DIFFERENT accounts, both in INBOX: two independent deliveries of one email. Neither
      // replaces the other; the incoming copy becomes its own row (#476).
      //
      // DIFFERENT accounts otherwise (the cross-account Sent twin): still one message seen from
      // both ends, so it still collapses. Replacing unconditionally would let whichever merged
      // last win, which can swap an unread copy for its already-read twin and hide mail the user
      // has not seen. Rank instead, the way dedupeByIdentity does on full loads, so the paths agree.
      if (areIndependentDeliveries(held, m)) {
        additions.push(m);
        continue;
      }
      const sameAccount = !held?.account_id || !m.account_id || held.account_id === m.account_id;
      if (sameAccount || duplicateRank(m) < duplicateRank(held)) {
        if (!mutated) { messages = existing.slice(); mutated = true; }
        messages[at] = m;
      }
    } else {
      additions.push(m);                        // genuinely new
    }
  }

  if (!mutated && additions.length === 0) return existing;
  // Same rule applied within the new rows, so a batch carrying both an INBOX copy and its Sent
  // twin still contributes one row while two accounts' INBOX copies contribute two.
  const newRows = dedupeByIdentity(additions);
  return newRows.length ? [...messages, ...newRows] : messages;
}

// Collapse a message list so no two rows show the same DELIVERY twice. One email can exist as
// several DB rows in the places the list draws from: a received copy alongside its Sent twin, an
// INBOX copy alongside its label-folder copy, or two UIDs sharing a Message-ID in one folder.
// Those are all one piece of mail to the reader, and every raw list load (setMessages) would
// otherwise render each of them. This is the render-time guard the identity-aware merges
// (appendMessagesByIdentity) don't cover.
//
// Copies delivered to DIFFERENT accounts are not collapsed: see areIndependentDeliveries, which
// is where the rule and its reasoning live (#476).
// Order-preserving; on a collision the INBOX copy wins so the list shows the received message.
// Null-safe: rows without a Message-ID key on their (unique) id, so distinct ones never merge. Pure.
// Do these two rows represent two INDEPENDENT deliveries of one email, rather than two views
// of a single delivery? One email sent to two of your connected accounts arrives in each
// account's INBOX as its own mailbox item, with its own UID and its own \Seen flag. Reading it
// in one account does not read it in the other, so collapsing the pair forces the surviving row
// to misreport one of the two read states, and the unified unread badge (a plain sum of the
// per-account server counts) then disagrees with the list. Every client whose behavior could be
// checked against source shows both rows here (#476).
//
// Two views of ONE delivery stay collapsed, because there the second row adds no mail:
//   - a received copy and its Sent twin, which is you emailing yourself from one account to
//     another and seeing both ends of a single message (#378);
//   - two UIDs sharing a Message-ID inside one folder, which providers do emit.
// A row with no account_id has unknown provenance, so it collapses as before rather than
// being guessed independent.
export function areIndependentDeliveries(a, b) {
  if (!a || !b) return false;
  if (a.folder !== 'INBOX' || b.folder !== 'INBOX') return false;
  if (!a.account_id || !b.account_id) return false;
  return a.account_id !== b.account_id;
}

// Which copy of a duplicated message should represent it in the list. Lower wins.
//
// INBOX beats every other folder, as it always has. Within a folder class an UNREAD copy beats
// a read one: copies of one message that DO still collapse (a Sent twin, a label-folder copy)
// can carry different \Seen flags, and the order they reach us is arbitrary. Keeping whichever
// landed first could discard the unread copy and render the message as already read, hiding
// genuinely unread mail from the default list while it still showed under the unread filter
// (which excludes the read copy server-side). Copies in two different accounts no longer reach
// this tie-break at all, because both of them now render (see areIndependentDeliveries).
export function duplicateRank(m) {
  const folderRank = m?.folder === 'INBOX' ? 0 : 2;
  return folderRank + (m?.is_read ? 0 : -1);
}

export function dedupeByIdentity(list) {
  const idxByKey = new Map(); // identity -> index in result
  const result = [];
  for (const m of list || []) {
    if (!m) continue;
    const key = messageIdentity(m);
    if (!idxByKey.has(key)) {
      idxByKey.set(key, result.length);
      result.push(m);
    } else {
      const i = idxByKey.get(key);
      // Independent deliveries are separate mail and both stay. idxByKey keeps pointing at the
      // first copy, so a later Sent twin still ranks against a real INBOX row rather than
      // against whichever copy happened to be appended last.
      if (areIndependentDeliveries(result[i], m)) {
        result.push(m);
        continue;
      }
      // Strict improvement only, so an exact tie keeps the earlier row and order stays stable.
      if (duplicateRank(m) < duplicateRank(result[i])) result[i] = m;
    }
  }
  return result;
}

// Filter `incoming` to the messages whose stable identity is not already present in `existing`.
// Used by restore/undo so a message the network refresh already brought back — possibly under a
// regenerated id, matched via Message-ID — is not re-added as a duplicate. Pure.
//
// Presence is judged per account. Since #476 the list can hold one row per account for a single
// Message-ID, and a bare Message-ID key made Undo a no-op: archive one account's copy, press
// Undo, and the other account's copy answered "already present". A row with no account keys on
// the Message-ID alone, as before.
export function missingByIdentity(existing, incoming) {
  const key = m => `${messageIdentity(m)}\u0000${m.account_id ?? ''}`;
  const present = new Set(existing.map(key));
  return (incoming || []).filter(m => m && !present.has(key(m)));
}

// Choose which message of a thread a deep-link should open, given the thread's rows and
// the head's RFC message_id. Prefers the row whose message_id matches — that identity is
// stable across a purge+reinsert, whereas the row PK is not — then the newest row, then
// the first. Rows without an id (nothing to open) are ignored. Pure and unit-testable.
//
// Since #476 the thread also holds other accounts' copies of the same mail, under the same
// message_ids, so with accountId the choice is made among that account's rows (its copy of the
// head, then its newest row) and among every account's only when the thread holds none of its own.
// The message opened is parked, and in one account's view the conversation pane acts for a parked
// message's own account (ReadingPane), so the account opened decides whose mail the pane acts on.
export function pickThreadMessage(messages, messageId, accountId = null) {
  const list = Array.isArray(messages) ? messages.filter(m => m && m.id) : [];
  if (list.length === 0) return null;
  const own = accountId ? list.filter(m => m.account_id === accountId) : [];
  const pool = own.length ? own : list;
  const byMid = messageId && pool.find(m => m.message_id === messageId);
  if (byMid) return byMid;
  return pool.reduce((newest, m) =>
    (new Date(m.date || 0) >= new Date(newest.date || 0) ? m : newest), pool[0]);
}

export async function unclassifyThread(id, state, { gtdUnclassify, addNotification, scheduleGtdSectionsFetch, t, message }) {
  const metadataSession = gtdRowSession();
  try {
    await gtdUnclassify(id, state);
    scheduleGtdSectionsFetch();
    addNotification({ title: t('gtd.removed'), body: t(`gtd.state.${state}`) });
  } catch (err) {
    console.error('GTD unclassify failed:', err.message);
    // 409 is a refusal: the label row named another message on the server (`changed`), or the
    // GTD folder holds the message's only copy, so removing the label would delete it.
    const refusal = err.changed ? t('gtd.labelChanged') : t('gtd.onlyCopy');
    addNotification({ title: t('gtd.removeFailed'), body: err.status === 409 ? refusal : t(`gtd.state.${state}`) });
  } finally {
    gtdRowChanged(message || id, metadataSession);
  }
}

// Monotonic click token. Each openDeepLinkMessage call claims the next value on entry
// and re-checks it before any state write; a call whose token has been superseded by a
// newer click drops its write and returns null. Because both GTD display surfaces import
// this module, the counter serialises clicks across them — the latest
// click always wins the reading pane even when a slow fetch resolves out of order.
let _deepLinkSeq = 0;

// Open an out-of-list message in the reading pane WITHOUT switching folders, using the
// deep-link stash pattern (MailApp's __dl_ threadMessages). Kept pure (deps injected) so
// the sequence is unit-testable; a naive setSelectedMessage on an out-of-list id renders a
// blank pane.
//
// The head's row id (a random PK) can go stale between the sections snapshot and the click:
// its INBOX/label copy may be archived or purged+re-inserted with a fresh id during a
// resync. A click that lands on a falsy or 404'd id must never silently do nothing — it
// warns, self-heals the snapshot via onMiss (a sections refetch), and retries once by
// resolving the row's thread and matching the stable message_id. thread/getThread/onMiss
// are optional so a bare (id, {getMessage,...}) call still degrades gracefully.
//
// singleAccountView: the row was clicked in one account's view, where a GTD row is that
// account's (the sections are fetched for it). Recovery then opens only that account's mail.
export async function openDeepLinkMessage(id, {
  getMessage, setThreadMessages, setSelectedMessage,
  thread, getThread, onMiss, singleAccountView = false, canCommit = () => true,
} = {}) {
  const seq = ++_deepLinkSeq;
  const open = (msg) => {
    // A newer click superseded this one while we awaited the fetch — losing the race is
    // not an error, so drop the stale write silently (no warn). Guards every state write,
    // including the recovery path below.
    if (seq !== _deepLinkSeq || !canCommit()) return null;
    setThreadMessages(`__dl_${msg.id}`, [msg]);
    setSelectedMessage(msg.id);
    return msg;
  };

  if (id) {
    try {
      const msg = await getMessage(id);
      if (msg) return open(msg);
    } catch {
      // Fall through to recovery — a 404 here means the snapshot id is stale.
    }
  }

  if (seq !== _deepLinkSeq || !canCommit()) return null;
  console.warn(`GTD deep-link miss (id=${id ?? 'null'}, thread_key=${thread?.thread_key ?? 'null'}); refetching sections`);
  onMiss?.();

  if (getThread && thread?.thread_key) {
    try {
      const { messages } = await getThread(thread.thread_key);
      const msg = pickThreadMessage(messages, thread.message_id, thread.account_id);
      // Another account's copy is chosen only when the thread holds none of the row account's
      // mail. Opened in one account's view, the pane would act for that other account from this
      // account's GTD row (#476), so there is nothing here to open.
      if (msg && singleAccountView && thread.account_id && msg.account_id !== thread.account_id) {
        console.warn(`GTD deep-link: thread ${thread.thread_key} holds no message of account ${thread.account_id}; not opening another account's copy`);
        return null;
      }
      if (msg) return open(msg);
    } catch {
      // Best-effort; the onMiss refetch still refreshes the ids for the next click.
    }
  }
  return null;
}

// Frame math for the Inbox-Zero pet sprite. Given a cached pet's descriptor
// (grid + frame size + static frame + hover sequence) and a target render size,
// return the pixel layout the GtdZeroPet CSS needs: the scaled frame size, the full
// background-size, the at-rest static frame position, and the horizontal hover run
// (background-position-x from → to over `hoverCount` steps, on a single row).
// Pure and DOM-free so the frame math is unit-testable.
export function computeSpriteLayout({ cols, rows, frameW, frameH, staticFrame = 0, hover, size = 104 } = {}) {
  const c = Math.max(1, Math.trunc(cols) || 1);
  const r = Math.max(1, Math.trunc(rows) || 1);
  const fw = frameW > 0 ? frameW : 1;
  const fh = frameH > 0 ? frameH : 1;
  const scale = size / Math.max(fw, fh);
  const dispW = fw * scale;
  const dispH = fh * scale;
  const frameCount = c * r;

  const sf = Math.max(0, Math.min(frameCount - 1, Math.trunc(staticFrame) || 0));
  const staticX = -((sf % c) * dispW);
  const staticY = -(Math.floor(sf / c) * dispH);

  const hStart = Math.max(0, Math.min(frameCount - 1, Math.trunc(hover?.start ?? 0) || 0));
  const hRow = Math.floor(hStart / c);
  const hCol = hStart % c;
  // Clamp the sequence to the rest of its row — the CSS animates only
  // background-position-x, so a hover loop lives on one row.
  const hCount = Math.max(1, Math.min(Math.trunc(hover?.count ?? c) || c, c - hCol));

  // Normalise -0 (from -(0 * …)) to 0 so it never reaches the CSS as "-0px".
  const nz = (v) => (v === 0 ? 0 : v);

  return {
    dispW, dispH,
    bgW: c * dispW,
    bgH: r * dispH,
    staticX: nz(staticX), staticY: nz(staticY),
    hoverY: nz(-(hRow * dispH)),
    hoverX0: nz(-(hCol * dispW)),
    hoverX1: nz(-((hCol + hCount) * dispW)),
    hoverCount: hCount,
  };
}
