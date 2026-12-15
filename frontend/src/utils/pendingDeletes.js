// pendingDeleteMap: messageId -> timeout metadata for deletes hidden optimistically
// but not yet committed to the server because the Undo toast is still active.
export const pendingDeleteMap = new Map();
export const completedDeleteMap = new Map();

// `folder`, when given, scopes the guard to rows in that folder: a moved message keeps its id, so
// an unscoped guard also hid it in the folder it was moved to.
function setExpiring(map, messageId, ttlMs, folder = null) {
  const existing = map.get(messageId);
  if (existing?.timer) clearTimeout(existing.timer);
  const timer = setTimeout(() => map.delete(messageId), ttlMs);
  map.set(messageId, { timer, folder });
}

// Options, not a positional folder: callers pass this straight to forEach, whose index would
// otherwise become the folder.
export function setPendingDelete(messageId, { folder = null } = {}) {
  clearCompletedDelete(messageId);
  setExpiring(pendingDeleteMap, messageId, 30000, folder);
}

export function clearPendingDelete(messageId) {
  const existing = pendingDeleteMap.get(messageId);
  if (existing?.timer) clearTimeout(existing.timer);
  pendingDeleteMap.delete(messageId);
}

export function setCompletedDelete(messageId, { folder = null } = {}) {
  clearPendingDelete(messageId);
  setExpiring(completedDeleteMap, messageId, 10000, folder);
}

export function clearCompletedDelete(messageId) {
  const existing = completedDeleteMap.get(messageId);
  if (existing?.timer) clearTimeout(existing.timer);
  completedDeleteMap.delete(messageId);
}

export function clearDeleteGuard(messageId) {
  clearPendingDelete(messageId);
  clearCompletedDelete(messageId);
}

// Keeps messages that an Undo-able action (spam, move, archive) took out of the list hidden while
// it waits, as delete always has. Without it, any reload in that window showed them again: another
// action's refresh after its own commit, or a sync, still found them in the folder on the server,
// so a run of actions made the list jump (#860).
// Takes the messages themselves (or bare ids): each is hidden only in the folder it is leaving, so
// a message moved, marked spam or not spam shows at once in the folder it went to.
//   settle(doneIds): the server confirmed doneIds; they stay hidden a little longer, in case a list
//                    fetched before the commit arrives late. Every other id is shown again.
//   release():       Undo, or the action failed: all of them may show again.
export function holdRemoval(items) {
  const held = new Map();
  for (const item of items || []) {
    const id = typeof item === 'object' ? item?.id : item;
    if (id && !held.has(id)) held.set(id, typeof item === 'object' ? (item.folder ?? null) : null);
  }
  held.forEach((folder, id) => setPendingDelete(id, { folder }));
  return {
    settle(doneIds = [...held.keys()]) {
      const done = new Set(doneIds);
      held.forEach((folder, id) => (done.has(id) ? setCompletedDelete(id, { folder }) : clearDeleteGuard(id)));
    },
    release() { held.forEach((_, id) => clearDeleteGuard(id)); },
  };
}

export function threadDeleteGuardKey(threadId, folder, accountId = null) {
  if (!threadId || !folder) return null;
  const accountScope = accountId ? `:account:${accountId}` : '';
  return `thread:${threadId}${accountScope}:folder:${folder}`;
}

export function applyDeleteGuard(messages) {
  if (pendingDeleteMap.size === 0 && completedDeleteMap.size === 0) return messages;
  return messages.filter((m) => {
    const guarded = key => key && (pendingDeleteMap.has(key) || completedDeleteMap.has(key));
    const threadKey = m.thread_id ? `thread:${m.thread_id}` : null;
    const folderThreadKey = threadDeleteGuardKey(m.thread_id, m.folder);
    const accountThreadKey = threadDeleteGuardKey(m.thread_id, m.folder, m.account_id);
    const idGuarded = map => {
      const entry = map.get(m.id);
      return Boolean(entry) && (entry.folder == null || entry.folder === m.folder);
    };
    return !idGuarded(pendingDeleteMap)
      && !idGuarded(completedDeleteMap)
      && !guarded(threadKey)
      && !guarded(folderThreadKey)
      && !guarded(accountThreadKey);
  });
}
