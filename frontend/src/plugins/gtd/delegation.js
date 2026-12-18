import { beginGtdClassification, endGtdClassification, clearGtdRailSelection } from '../../utils/gtdHotkeys.js';
import { gtdRowSession } from '../../utils/gtdRowEvents.js';
import { dismissThreadUndo, undoClassifications } from '../../utils/gtdClassification.js';
import { invalidateGtdMetadata } from './metadataStore.js';

// Delegating to a person: the picker's open state, shared by the context menu, Shift+D and the
// runtime that draws the dialog, and the one request that saves it.

// POST /gtd/delegations takes 1 to 100 messages.
export const MAX_DELEGATION_MESSAGES = 100;

// phase: whether the dialog shows. busy: a request is running; one sent without the dialog (no
// CardDAV) sets only busy, so the picker never flashes open.
const CLOSED = Object.freeze({ phase: 'closed', busy: false, ids: Object.freeze([]), error: null });
let snapshot = CLOSED;
const listeners = new Set();

function update(next) {
  snapshot = Object.freeze({ ...snapshot, ...next });
  for (const listener of [...listeners]) listener();
}

export function subscribeDelegation(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const getDelegationSnapshot = () => snapshot;

export function closeDelegation() {
  snapshot = CLOSED;
  for (const listener of [...listeners]) listener();
}

// What POST /gtd/delegations stores of a contacts row: { id, name, email }, each field null when it
// is empty or past the server's limit (255 for a name, 320 for an email), or null for the whole
// contact when neither a name nor an email is left.
export function contactSnapshot(row) {
  if (!row?.id) return null;
  const name = String(row.display_name ?? '').trim().slice(0, 255) || null;
  const rawEmail = String(row.primary_email ?? '').trim();
  const email = rawEmail && rawEmail.length <= 320 ? rawEmail : null;
  return name || email ? { id: row.id, name, email } : null;
}

// The scope an Undo for a delegated message is held under: the thread's other copies match it too.
const scopeOf = item => ({ messageId: item.messageId, accountId: item.accountId, threadKey: item.threadKey });
const scopesFor = (ids, results) => ids.map(id => {
  const item = results.find(result => result?.ok && result.messageId === id);
  return item ? scopeOf(item) : { messageId: id };
});

const read = store => (store.getState ? store.getState() : store);

function notify(store, notification) {
  read(store).addNotification({ pluginId: 'gtd', ...notification });
}

function outcome(results, ids, t) {
  const done = results.filter(item => item?.ok).length;
  if (done === ids.length) return { title: t('gtd.delegate.success') };
  if (done === 0) return { type: 'error', title: t('gtd.delegate.failed') };
  return { title: t('gtd.delegate.partial', { done, total: ids.length }) };
}

// Delegate the frozen ids to `contact`, a contactSnapshot or null for nobody.
export async function submitDelegation(contact, { api, store, t }) {
  const { phase, ids } = snapshot;
  const sendable = ids.filter(beginGtdClassification);
  // Every one is already being classified: nothing to send.
  if (!sendable.length) {
    notify(store, outcome([], ids, t));
    closeDelegation();
    return null;
  }
  update({ busy: true, error: null });
  // A later write ends any older Undo for the message. It runs before the outcome is shown, so it
  // cannot end the Undo that outcome carries.
  const endOlderUndo = (results = []) => {
    for (const scope of scopesFor(sendable, results)) dismissThreadUndo(() => read(store), scope);
  };
  const metadataSession = gtdRowSession();
  try {
    const { results = [] } = await api.gtdDelegate(sendable, contact);
    const current = read(store);
    for (const item of results) {
      if (!item?.ok || !item.sourceRemoved) continue;
      current.removeMessage(item.messageId);
      if (current.selectedMessageId === item.messageId) current.setSelectedMessage(null);
      clearGtdRailSelection(item.messageId);
    }
    invalidateGtdMetadata();
    current.scheduleGtdSectionsFetch();
    endOlderUndo(results);
    const notification = outcome(results, ids, t);
    // Undo only when every delegated message has a token: a switch or an already-labelled thread has
    // none, and an Undo for the rest would revert part of what the toast reports.
    const undone = results.filter(item => item?.ok && item.undoToken);
    if (undone.length && undone.length === results.filter(item => item?.ok).length) {
      notification.gtdUndoScopes = undone.map(scopeOf);
      notification.onUndo = undoClassifications({
        api, currentStore: () => read(store), t, stateLabel: t('gtd.state.delegated'), metadataSession,
        undoTokens: undone.map(item => item.undoToken), undoMessages: undone.map(item => item.messageId),
      });
    }
    notify(store, notification);
    closeDelegation();
    return results;
  } catch (err) {
    console.error('GTD delegation failed:', err);
    // A request that failed here may still have landed, so refresh as classifyWithUndo does.
    invalidateGtdMetadata();
    read(store).scheduleGtdSectionsFetch();
    endOlderUndo();
    notify(store, { type: 'error', title: t('gtd.delegate.failed') });
    if (phase === 'picker') update({ busy: false, error: err?.message || t('gtd.delegate.failed') });
    else closeDelegation();
    return null;
  } finally {
    for (const id of sendable) endGtdClassification(id);
  }
}

// Start delegating `messageIds`. With CardDAV connected the picker opens; without it the messages
// are delegated to nobody at once. A status call that throws opens the picker, which shows its own
// load error and still offers "Delegate without person".
export async function startDelegation(messageIds, deps) {
  const ids = Object.freeze([...new Set((messageIds || []).filter(Boolean))]);
  if (!ids.length || snapshot.ids.length) return null;
  if (ids.length > MAX_DELEGATION_MESSAGES) {
    notify(deps.store, { type: 'error', title: deps.t('gtd.delegate.tooMany', { max: MAX_DELEGATION_MESSAGES }) });
    return null;
  }
  snapshot = Object.freeze({ ...CLOSED, ids });
  let connected = true;
  try {
    connected = Boolean((await deps.api.carddav.status())?.connected);
  } catch { /* the picker's own load shows the error */ }
  if (snapshot.ids !== ids) return null;
  if (!connected) return submitDelegation(null, deps);
  update({ phase: 'picker' });
  return null;
}
