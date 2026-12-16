import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
registerHooks({ load(url, context, nextLoad) {
  return url.endsWith('.json') ? { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true } : nextLoad(url, context);
} });
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
const { useStore } = await import('./index.js');
globalThis.window = new EventTarget();

// #630: an Undo (or a failed request) put messages back into whatever list was showing, so a
// conversation archived from the Inbox and undone after opening another folder appeared in that
// folder. Messages go back only into the list they left.
const INBOX = [
  { id: 'm1', account_id: 'a', folder: 'INBOX', date: '2026-10-02T10:00:00Z' },
  { id: 'm2', account_id: 'a', folder: 'INBOX', date: '2026-10-01T10:00:00Z' },
];
const ids = () => useStore.getState().messages.map(m => m.id);
const open = (selectedAccountId, selectedFolder, messages) =>
  useStore.setState({ selectedAccountId, selectedFolder, searchQuery: '', messages, searchResults: [] });

test('restored into the list they left', () => {
  open('a', 'INBOX', INBOX);
  useStore.getState().removeMessages(['m1']);
  useStore.getState().restoreMessages([INBOX[0]]);
  assert.deepEqual(ids(), ['m1', 'm2']);
});

test('not restored into another folder\'s list', () => {
  open('a', 'INBOX', INBOX);
  useStore.getState().removeMessage('m1');
  useStore.getState().removeMessage('m2');
  open('a', 'Archive', [{ id: 'x', account_id: 'a', folder: 'Archive', date: '2026-09-01T00:00:00Z' }]);
  useStore.getState().restoreMessages(INBOX);
  assert.deepEqual(ids(), ['x']);
});

test('not restored into another account\'s list, nor into a search', () => {
  open('a', 'INBOX', INBOX);
  useStore.getState().removeMessages(['m1', 'm2']);
  open('b', 'INBOX', []);
  useStore.getState().restoreMessages(INBOX);
  assert.deepEqual(ids(), []);
  open('a', 'INBOX', INBOX.slice(1));
  useStore.getState().removeMessages(['m2']);
  useStore.setState({ searchQuery: 'invoice' });
  useStore.getState().restoreMessages([INBOX[1]]);
  assert.deepEqual(useStore.getState().searchResults, []);
});

test('messages of a conversation not shown as rows go back with it', () => {
  open('a', 'INBOX', [INBOX[0]]);
  // The conversation row and a message that is only in the conversation, not a row of its own.
  useStore.getState().removeMessages(['m1', 'm2']);
  useStore.getState().restoreMessages(INBOX);
  assert.deepEqual(ids(), ['m1', 'm2']);
  open('a', 'INBOX', [INBOX[0]]);
  useStore.getState().removeMessages(['m1', 'm2']);
  open('a', 'Sent', []);
  useStore.getState().restoreMessages(INBOX);
  assert.deepEqual(ids(), []);
});

test('a message restored without being removed here is added as before', () => {
  open('a', 'Archive', []);
  useStore.getState().restoreMessages([{ id: 'n1', account_id: 'a', folder: 'Archive', date: '2026-10-03T00:00:00Z' }]);
  assert.deepEqual(ids(), ['n1']);
});

// #528: an Undo puts the row back where the folder's order lists it, and not into a list whose
// order changed meanwhile (that list loads it again).
test('restored in the folder\'s order', () => {
  const rows = [
    { id: 's1', account_id: 'a', folder: 'INBOX', from_name: 'Ann', date: '2026-10-01T10:00:00Z' },
    { id: 's2', account_id: 'a', folder: 'INBOX', from_name: 'Bob', date: '2026-10-03T10:00:00Z' },
    { id: 's3', account_id: 'a', folder: 'INBOX', from_name: 'Cy', date: '2026-10-02T10:00:00Z' },
  ];
  useStore.getState().setListOrder('a', 'INBOX', { sort: 'from', dir: 'asc', starredFirst: false });
  open('a', 'INBOX', rows);
  useStore.getState().removeMessages(['s2']);
  useStore.getState().restoreMessages([rows[1]]);
  assert.deepEqual(ids(), ['s1', 's2', 's3']);

  useStore.getState().removeMessages(['s2']);
  useStore.getState().setListOrder('a', 'INBOX', { sort: 'from', dir: 'desc', starredFirst: false });
  useStore.getState().restoreMessages([rows[1]]);
  assert.deepEqual(ids(), ['s1', 's3']);
  useStore.getState().setListOrder('a', 'INBOX', { sort: 'date', dir: 'desc', starredFirst: false });
});

// #887: an Undo lands in its group, and does not move a row read in place.
test('restored in its group under unread first, leaving a row read in place', () => {
  const unreadFirst = { sort: 'date', dir: 'desc', starredFirst: false, unreadFirst: true };
  const readInPlace = id => useStore.setState({ messages: useStore.getState().messages.map(m => (m.id === id ? { ...m, is_read: true } : m)) });
  const rows = [
    { id: 'u1', account_id: 'a', folder: 'INBOX', is_read: false, date: '2026-10-05T10:00:00Z' },
    { id: 'u2', account_id: 'a', folder: 'INBOX', is_read: false, date: '2026-10-03T10:00:00Z' },
    { id: 'r1', account_id: 'a', folder: 'INBOX', is_read: true, date: '2026-10-06T10:00:00Z' },
    { id: 'r2', account_id: 'a', folder: 'INBOX', is_read: true, date: '2026-10-02T10:00:00Z' },
  ];
  useStore.getState().setListOrder('a', 'INBOX', unreadFirst);
  open('a', 'INBOX', rows);
  useStore.getState().removeMessages(['u2']);
  // u1 was read in place and has not moved yet.
  readInPlace('u1');
  useStore.getState().restoreMessages([rows[1]]);
  // u2 is back above the read rows; u1, read in place, is not re-sorted below the newer r1.
  assert.deepEqual(ids(), ['u2', 'u1', 'r1', 'r2']);

  useStore.getState().removeMessages(['r2']);
  useStore.getState().restoreMessages([rows[3]]);
  assert.deepEqual(ids(), ['u2', 'u1', 'r1', 'r2']);

  // A newer unread row u3: the restored u2 goes below it, not above, while u1 stays held on top.
  const more = [
    { ...rows[0] },
    { id: 'u3', account_id: 'a', folder: 'INBOX', is_read: false, date: '2026-10-04T10:00:00Z' },
    { ...rows[1] },
    rows[2],
  ];
  open('a', 'INBOX', more);
  useStore.getState().removeMessages(['u2']);
  readInPlace('u1');
  useStore.getState().restoreMessages([more[2]]);
  assert.deepEqual(ids(), ['u1', 'u3', 'u2', 'r1']);
  useStore.getState().setListOrder('a', 'INBOX', { sort: 'date', dir: 'desc', starredFirst: false });
});

test('unread first is saved with the order, and only when on', () => {
  useStore.getState().setListOrder('a', 'INBOX', { sort: 'date', dir: 'desc', starredFirst: false, unreadFirst: true });
  assert.deepEqual(useStore.getState().listSort['a:INBOX'], { sort: 'date', dir: 'desc', starredFirst: false, unreadFirst: true });
  useStore.getState().setListOrder('a', 'INBOX', { sort: 'from', dir: 'asc', starredFirst: false, unreadFirst: false });
  assert.deepEqual(useStore.getState().listSort['a:INBOX'], { sort: 'from', dir: 'asc', starredFirst: false });
  useStore.getState().setListOrder('a', 'INBOX', { sort: 'date', dir: 'desc', starredFirst: false });
});

test('a folder set back to newest first has no entry', () => {
  useStore.getState().setListOrder('a', 'Archive', { sort: 'subject', dir: 'asc', starredFirst: false });
  assert.deepEqual(useStore.getState().listSort['a:Archive'], { sort: 'subject', dir: 'asc', starredFirst: false });
  useStore.getState().setListOrder('a', 'Archive', { sort: 'date', dir: 'desc', starredFirst: false });
  assert.equal('a:Archive' in useStore.getState().listSort, false);
});

test('not restored into another category tab or filter of the same folder', () => {
  const row = { id: 'c1', account_id: 'a', folder: 'INBOX', date: '2026-10-05T10:00:00Z' };
  open('a', 'INBOX', [row]);
  useStore.setState({ listFilter: 'newsletter|all' });
  useStore.getState().removeMessages(['c1']);
  useStore.setState({ listFilter: 'primary|all', messages: [] });
  useStore.getState().restoreMessages([row]);
  assert.deepEqual(ids(), []);
  useStore.setState({ listFilter: null });
});

test('the saved sort orders stay under the server\'s limit, oldest dropped first', () => {
  useStore.setState({ listSort: {} });
  for (let i = 0; i < 405; i++) useStore.getState().setListOrder('a', `F${i}`, { sort: 'from', dir: 'asc', starredFirst: false });
  const keys = Object.keys(useStore.getState().listSort);
  assert.equal(keys.length, 400);
  assert.equal(keys[0], 'a:F5');
  assert.equal(keys.at(-1), 'a:F404');
  useStore.setState({ listSort: {} });
});

// A conversation row is keyed by its thread, and two rows with one key left one of them on screen
// for good once the list reordered (utils/listRows.js). An Undo of a conversation acted on as a
// whole puts it back message by message, and a refresh can have listed it again meanwhile.
test('a list of conversations takes back one row per conversation', () => {
  const older = { id: 'tb-1', account_id: 'a', folder: 'INBOX', thread_id: 't', date: '2026-11-20T11:55:16Z' };
  const newer = { id: 'tb-2', account_id: 'a', folder: 'INBOX', thread_id: 't', date: '2026-11-25T14:42:54Z' };
  const other = { id: 'o', account_id: 'a', folder: 'INBOX', thread_id: 'u', date: '2026-11-22T00:00:00Z' };
  useStore.setState({ threadedView: true });
  open('a', 'INBOX', [{ ...newer, message_count: 2 }, other]);
  useStore.getState().removeMessages(['tb-2']);
  useStore.getState().restoreMessages([older, newer]);
  assert.deepEqual(ids(), ['tb-2', 'o'], 'the conversation is one row, its newest message');

  open('a', 'INBOX', [{ ...newer, message_count: 2 }, other]);
  useStore.getState().removeMessages(['tb-2']);
  // A refresh listed the conversation again before the Undo.
  useStore.setState({ messages: [{ ...newer, message_count: 2 }, other] });
  useStore.getState().restoreMessages([older, newer]);
  assert.deepEqual(ids(), ['tb-2', 'o'], 'nothing added beside the row the refresh listed');
});

test('a list of conversations takes back the row it showed, not the reader\'s newer reply', () => {
  // Deleted from the pane with every message of the conversation, the reader's reply in Sent
  // included, then undone: the Inbox showed the reply as a single message and lost the row.
  const received = { id: 'r-1', account_id: 'a', folder: 'INBOX', thread_id: 'r', date: '2026-11-28T09:00:00Z', is_read: false };
  const reply = { id: 'r-2', account_id: 'a', folder: 'Sent', thread_id: 'r', date: '2026-11-28T10:00:00Z', is_read: true };
  const other = { id: 'o', account_id: 'a', folder: 'INBOX', thread_id: 'u', date: '2026-11-22T00:00:00Z' };
  useStore.setState({ threadedView: true });
  open('a', 'INBOX', [{ ...received, message_count: 2, unread_count: 1 }, other]);
  useStore.getState().removeMessage('r-1');
  useStore.getState().removeMessage('r-2');
  useStore.getState().restoreMessages([received, reply]);
  assert.deepEqual(ids(), ['r-1', 'o']);
  assert.equal(useStore.getState().messages[0].message_count, 2, 'the row as the list showed it');
});

test('a list of messages takes back every message of a conversation', () => {
  const older = { id: 'f-1', account_id: 'a', folder: 'INBOX', thread_id: 'f', date: '2026-11-20T00:00:00Z' };
  const newer = { id: 'f-2', account_id: 'a', folder: 'INBOX', thread_id: 'f', date: '2026-11-25T00:00:00Z' };
  useStore.setState({ threadedView: false });
  open('a', 'INBOX', [newer]);
  useStore.getState().restoreMessages([older]);
  assert.deepEqual(ids(), ['f-2', 'f-1']);
  // The Snoozed view lists single messages even with conversations on.
  useStore.setState({ threadedView: true });
  open(null, 'Snoozed', [newer]);
  useStore.getState().restoreMessages([older]);
  assert.deepEqual(ids(), ['f-2', 'f-1']);
});
