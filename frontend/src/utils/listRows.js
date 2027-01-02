// One row per React key in the message list. A conversation row is keyed by its thread and a
// message row by its id (MessageList), and two rows sharing a key are worse than a duplicate on
// screen: once the list reorders, React keeps one of them and never removes the other's DOM, so
// that row stayed in the list through every mailbox opened after it, until a reload.

// SNOOZED_FOLDER in snoozeActions.js, which imports the store; the store imports this file.
const SNOOZED_FOLDER = 'Snoozed';

// Whether the list draws conversation rows, by MessageList's rule: the Snoozed view and search
// results list single messages.
export function isThreadedList({ threadedView, selectedFolder }, { search = false } = {}) {
  return Boolean(threadedView) && selectedFolder !== SNOOZED_FOLDER && !search;
}

export const listRowKey = (message, threaded) => (threaded && message.thread_id) || message.id;

// The rows with one per key, each where it was listed. Of a conversation listed twice the newest
// row stays: it is the conversation as it is now, the older one a copy an Undo put back or a
// refresh has since replaced. Returns the same array when nothing repeats.
export function uniqueListRows(rows, threaded) {
  const kept = new Map();
  for (const row of rows) {
    const key = listRowKey(row, threaded);
    const held = kept.get(key);
    if (!held || Date.parse(row.date) > Date.parse(held.date)) kept.set(key, row);
  }
  if (kept.size === rows.length) return rows;
  const out = [];
  for (const row of rows) {
    const key = listRowKey(row, threaded);
    if (kept.get(key) === row) { out.push(row); kept.delete(key); }
  }
  return out;
}

// The server's rows with the open row held where the reader has it, for an order that moves a row
// once it is read (unread first, #887). The row goes in above the first row that followed it, or
// at its index when none is in the window. It stays the message that was opened, so the highlight
// and the hotkeys keep meaning it, but takes the conversation's fresh fields from the server's row.
// Returns { rows, moved }: moved is false when the server lists the row as it is shown.
export function holdRow(rows, current, held, threaded) {
  const key = listRowKey(held, threaded);
  const index = current.indexOf(held);
  const followers = new Set(current.slice(index + 1).map(m => listRowKey(m, threaded)));
  const rest = rows.filter(m => listRowKey(m, threaded) !== key);
  const found = rest.findIndex(m => followers.has(listRowKey(m, threaded)));
  const at = found < 0 ? Math.min(index, rest.length) : found;
  const server = rows.find(m => listRowKey(m, threaded) === key);
  if (server && server.id === held.id && rows.indexOf(server) === at) return { rows, moved: false };
  const row = !server ? held : server.id === held.id ? server
    : { ...held, unread_count: server.unread_count, message_count: server.message_count, others_starred: server.others_starred, date: server.date, snippet: server.snippet, has_attachments: server.has_attachments };
  return { rows: [...rest.slice(0, at), row, ...rest.slice(at)], moved: true };
}

// Whether the row with this key sorts out of order against a neighbour, as a row read in place does.
export function outOfOrder(rows, key, compare, threaded) {
  const i = rows.findIndex(m => listRowKey(m, threaded) === key);
  return i >= 0 && ((i > 0 && compare(rows[i - 1], rows[i]) > 0) || (i < rows.length - 1 && compare(rows[i], rows[i + 1]) > 0));
}
