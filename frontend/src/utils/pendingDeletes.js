// pendingDeleteMap: messageId -> timeout metadata for deletes hidden optimistically
// but not yet committed to the server because the Undo toast is still active.
export const pendingDeleteMap = new Map();
export const completedDeleteMap = new Map();

function setExpiring(map, messageId, ttlMs) {
  const existing = map.get(messageId);
  if (existing?.timer) clearTimeout(existing.timer);
  const timer = setTimeout(() => map.delete(messageId), ttlMs);
  map.set(messageId, { timer });
}

export function setPendingDelete(messageId) {
  clearCompletedDelete(messageId);
  setExpiring(pendingDeleteMap, messageId, 30000);
}

export function clearPendingDelete(messageId) {
  const existing = pendingDeleteMap.get(messageId);
  if (existing?.timer) clearTimeout(existing.timer);
  pendingDeleteMap.delete(messageId);
}

export function setCompletedDelete(messageId) {
  clearPendingDelete(messageId);
  setExpiring(completedDeleteMap, messageId, 10000);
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
//   settle(doneIds): the server confirmed doneIds; they stay hidden a little longer, in case a list
//                    fetched before the commit arrives late. Every other id is shown again.
//   release():       Undo, or the action failed: all of them may show again.
export function holdRemoval(ids) {
  const held = [...new Set((ids || []).filter(Boolean))];
  held.forEach(setPendingDelete);
  return {
    settle(doneIds = held) {
      const done = new Set(doneIds);
      held.forEach(id => (done.has(id) ? setCompletedDelete(id) : clearDeleteGuard(id)));
    },
    release() { held.forEach(clearDeleteGuard); },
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
    return !pendingDeleteMap.has(m.id)
      && !completedDeleteMap.has(m.id)
      && !guarded(threadKey)
      && !guarded(folderThreadKey)
      && !guarded(accountThreadKey);
  });
}
