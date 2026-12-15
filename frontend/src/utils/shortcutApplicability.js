import { canDispatchHoveredGtdShortcut } from './gtdHoveredRow.js';
import { resolveGtdHotkeyTarget } from './gtdHotkeys.js';
import { selectedPickerMessage } from './labelPicker.js';
import { topOpenMessageWindow } from './messageHotkeys.js';

const SELECTED_ACTIONS = new Set([
  'markUnread', 'forward', 'replyAllFromSelection', 'unsubscribe',
  'loadRemoteImages', 'openLabelPicker', 'reply', 'replyAll',
  'toggleStar', 'printMessage', 'toggleRead', 'selectMessage',
]);

const WINDOW_ACTIONS = new Set([
  'reply', 'replyAll', 'forward', 'replyAllFromSelection', 'toggleStar',
  'printMessage', 'markUnread', 'openLabelPicker',
]);

export function canRunGlobalAction(action, { rightSidebarApplicable }) {
  return action !== 'toggleRightSidebar' || Boolean(rightSidebarApplicable);
}

export function canRunSelectedAction(action, state) {
  if (canDispatchHoveredGtdShortcut(action, state)) return true;
  if (['gtdTodo', 'gtdWatch', 'gtdDelegated', 'gtdReference', 'gtdSomeday', 'gtdDone'].includes(action)) {
    return Boolean(resolveGtdHotkeyTarget(state));
  }
  if (!SELECTED_ACTIONS.has(action)) return true;
  if (!state?.selectedMessageId && !WINDOW_ACTIONS.has(action)) return false;
  return Boolean(selectedPickerMessage(state));
}

export function canHandlePaneShortcut(windowMessageId, state) {
  if (windowMessageId == null) return Boolean(state?.selectedMessageId);
  return topOpenMessageWindow(state)?.messageId === windowMessageId;
}

// The palette's reader commands act on the reader on top: a message window covering the main one
// takes them, as it does Mark spam and Move. The reader is fixed when the command is sent, since a
// window that closes itself would otherwise leave the next handler believing it is on top.
let sentTarget = null;
const readerTarget = state => {
  const top = topOpenMessageWindow(state);
  return top ? { id: top.messageId } : state?.selectedMessageId ? { id: null } : null;
};

export function sendReaderCommand(send, state) {
  sentTarget = readerTarget(state);
  try { send(); } finally { sentTarget = null; }
}

export function isReaderCommandTarget(windowMessageId, state) {
  return (sentTarget ?? readerTarget(state))?.id === windowMessageId;
}

export function canHandleMainReaderCommand(state) {
  return isReaderCommandTarget(null, state);
}
