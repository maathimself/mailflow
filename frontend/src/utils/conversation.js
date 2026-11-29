// Order a conversation chronologically and drop copies that represent the same message twice.
//
// The dedup key is scoped to the account, matching the thread query that feeds this. One email
// delivered to two connected accounts is two mailbox items that share a Message-ID, and a bare
// Message-ID key dropped one of them: in conversation mode the grouped list already shows a
// single row for both, so the discarded copy had no representation left anywhere in the UI
// (#476). Copies WITHIN an account (Gmail's All Mail, the Sent twin) are already collapsed
// server-side and stay collapsed here. A message with no account_id keys the same way it did
// before, so nothing changes where provenance is unknown.
export function normalizeConversation(messages = []) {
  const seen = new Set();
  return [...messages]
    .sort((a, b) => new Date(a.date || 0) - new Date(b.date || 0))
    .filter(message => {
      const identity = message.message_id || message.id;
      if (!identity) return false;
      const key = `${identity}\u0000${message.account_id ?? ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export const newestConversationMessage = messages => normalizeConversation(messages).at(-1) || null;

export const unreadConversationIds = messages => normalizeConversation(messages)
  .filter(message => !message.is_read)
  .map(message => message.id);

export const conversationUnreadCount = messages => normalizeConversation(messages)
  .filter(message => !message.is_read)
  .length;

export const conversationReadTargets = (messages, read) => normalizeConversation(messages)
  .filter(message => message.is_read !== read);

export const inboxConversationReadTargets = (messages, read) => conversationReadTargets(messages, read)
  .filter(message => message.folder === 'INBOX');

export const conversationMembershipKey = messages => normalizeConversation(messages)
  .map(message => message.id)
  .join('\u0000');

export const initialExpandedMessageIds = messages => {
  const newest = newestConversationMessage(messages);
  return new Set(newest ? [newest.id] : []);
};

// The Gmail layout opens every unread message too, as Gmail does.
export const unreadExpandedMessageIds = messages => {
  const ids = initialExpandedMessageIds(messages);
  for (const message of normalizeConversation(messages)) if (!message.is_read) ids.add(message.id);
  return ids;
};

// With FOLD_MIN messages or more, the Gmail layout folds the closed ones between the first and the
// last two into "N older messages". Decided when the conversation opens and on Collapse all, so a
// reply read in later folds nothing the reader has already seen.
export const FOLD_MIN = 5;
export const foldedMessageIds = (messages, expandedIds) => (messages.length < FOLD_MIN
  ? new Set()
  : new Set(messages.slice(1, -2).filter(message => !expandedIds.has(message.id)).map(message => message.id)));

// The stack as shown: each run of two or more folded messages is one row, { fold: [ids] }; an open
// message is never folded, and a lone one shows as its card, which takes no more room than the row.
export function foldConversation(messages, { foldedIds, expandedIds }) {
  const items = [];
  let run = [];
  const flush = () => {
    if (run.length > 1) items.push({ fold: run.map(message => message.id) });
    else for (const message of run) items.push({ message });
    run = [];
  };
  for (const message of messages) {
    if (foldedIds.has(message.id) && !expandedIds.has(message.id)) run.push(message);
    else { flush(); items.push({ message }); }
  }
  flush();
  return items;
}

export function reconcileExpandedMessageIds({ previousMessages = [], nextMessages = [], expandedIds = new Set(), automaticExpandedId = null }) {
  const previousIds = new Set(normalizeConversation(previousMessages).map(message => message.id));
  const normalizedNext = normalizeConversation(nextMessages);
  const newMessages = normalizedNext.filter(message => !previousIds.has(message.id));
  const newest = normalizedNext.at(-1);
  if (!newest || !newMessages.some(message => message.id === newest.id)) {
    return { expandedIds: new Set(expandedIds), automaticExpandedId };
  }

  const nextExpandedIds = new Set(expandedIds);
  if (automaticExpandedId) nextExpandedIds.delete(automaticExpandedId);
  nextExpandedIds.add(newest.id);
  return { expandedIds: nextExpandedIds, automaticExpandedId: newest.id };
}

export const shouldUseConversationPane = ({ mode, searchQuery, message }) =>
  mode === 'pane'
  && !searchQuery?.trim()
  && Boolean(message?.thread_id)
  && (message.message_count == null || Number(message.message_count) > 1);

export const conversationRefreshKey = message => message?.thread_id
  ? `${message.thread_id}:${message.id || ''}:${message.message_count ?? 'unknown'}`
  : null;

export function resolveConversationSelection({ selectedMessageId, pool = [], threadMessages = {} }) {
  const listed = pool.find(message => message.id === selectedMessageId);
  const selectedMessage = listed
    || Object.values(threadMessages).flat().find(message => message.id === selectedMessageId)
    || null;
  const conversationMessage = selectedMessage?.thread_id
    ? pool.find(message => message.thread_id === selectedMessage.thread_id) || selectedMessage
    : selectedMessage;
  // A message opened from a notification, a link or the GTD sidebar is parked under __dl_<id>
  // without switching account (MailApp, utils/gtd.js), so it is not a row of the list on screen.
  const parked = !listed
    && Boolean(threadMessages[`__dl_${selectedMessageId}`]?.some(message => message.id === selectedMessageId));

  return {
    selectedMessage,
    conversationMessage,
    refreshKey: conversationRefreshKey(conversationMessage),
    listed: Boolean(listed),
    parked,
  };
}

// A pick from the list, of a row or of a message under one, through the store given. A notification,
// a link or the GTD sidebar parks the message it opens under __dl_<id>, and the entry outlives that
// open: left in place, it would count this pick as parked (above) whenever the message is not a row
// on screen, and the reading pane would act for the message's own account rather than the row's.
export function selectListedMessage(store, id) {
  const { threadMessages, clearThreadMessages, setSelectedMessage } = store.getState();
  const parkedKey = `__dl_${id}`;
  if (threadMessages[parkedKey]) clearThreadMessages(parkedKey);
  setSelectedMessage(id);
}

export const shouldFallbackToSingleMessagePane = ({ loading, error, messages = [] }) =>
  !loading && !error && messages.length <= 1;

export const conversationPaneOwnsAutoRead = selectionSource => selectionSource !== 'gtd';

export const selectedMessageTransition = (id, source = null) => id
  ? { selectedMessageId: id, lastViewedMessageId: id, selectedMessageSource: source }
  : { selectedMessageId: null, selectedMessageSource: null };

export function conversationListScopeMessages(messages, { selectedAccountId, selectedFolder = 'INBOX' }) {
  const folder = selectedAccountId ? selectedFolder : 'INBOX';
  return normalizeConversation(messages).filter(message =>
    message.folder === folder
    && (!selectedAccountId || message.account_id === selectedAccountId));
}

export function resolveConversationMessageDisclosure({ expanded, hasBeenExpanded }) {
  if (!expanded && !hasBeenExpanded) return { renderShell: true, renderContent: false };
  if (expanded) return { renderShell: true, renderContent: true, ariaHidden: false, inert: undefined };
  return { renderShell: true, renderContent: true, ariaHidden: true, inert: '' };
}
