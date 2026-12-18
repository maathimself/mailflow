import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LIST_ORDER, applyListOrder, compareListOrder, effectiveListOrder, isDefaultListOrder, isSortableList, isStarredRow, listOrderFor, listSortKey, pickListSort,
} from './listSort.js';

// #528 list orders, #196 starred on top.
test('a folder\'s key names its account, or all for All Inboxes', () => {
  assert.equal(listSortKey('acct-1', 'Archive'), 'acct-1:Archive');
  assert.equal(listSortKey(null, 'INBOX'), 'all:INBOX');
});

test('a folder without an entry is newest first', () => {
  assert.deepEqual(listOrderFor({}, 'acct-1', 'INBOX'), DEFAULT_LIST_ORDER);
  assert.deepEqual(listOrderFor({ 'acct-1:INBOX': { sort: 'size' } }, 'acct-1', 'INBOX'), DEFAULT_LIST_ORDER);
  assert.deepEqual(listOrderFor({ 'acct-1:INBOX': { sort: 'from', dir: 'asc' } }, 'acct-1', 'INBOX'),
    { sort: 'from', dir: 'asc', starredFirst: false });
});

test('the default order sends nothing; others send what differs', () => {
  assert.deepEqual(applyListOrder({ folder: 'INBOX' }, DEFAULT_LIST_ORDER), { folder: 'INBOX' });
  assert.deepEqual(applyListOrder({}, { sort: 'subject', dir: 'desc', starredFirst: false }), { sort: 'subject', dir: 'desc' });
  assert.deepEqual(applyListOrder({}, { sort: 'date', dir: 'desc', starredFirst: true }), { starredFirst: 'true' });
});

test('a newly picked sort starts at its natural direction', () => {
  assert.deepEqual(pickListSort(DEFAULT_LIST_ORDER, 'from'), { sort: 'from', dir: 'asc', starredFirst: false });
  const zToA = { sort: 'from', dir: 'desc', starredFirst: true };
  assert.equal(pickListSort(zToA, 'from'), zToA);
  assert.deepEqual(pickListSort(zToA, 'date'), { sort: 'date', dir: 'desc', starredFirst: true });
});

test('only folders and All Inboxes can be sorted', () => {
  assert.equal(isSortableList({ accountId: 'acct-1', folder: 'Archive' }), true);
  assert.equal(isSortableList({ accountId: null, folder: 'INBOX' }), true);
  assert.equal(isSortableList({ accountId: null, folder: 'Snoozed' }), false);
  assert.equal(isSortableList({ accountId: null, folder: '__scheduled__' }), false);
  assert.equal(isSortableList({ accountId: 'acct-1', folder: 'INBOX', searchQuery: 'invoice' }), false);
  assert.equal(isSortableList({ accountId: 'acct-1', folder: 'INBOX', gtdTab: true }), false);
});

const rows = [
  { id: 'a', subject: 'Re: banana', from_name: 'Carol', date: '2026-10-03T00:00:00Z' },
  { id: 'b', subject: 'apple', from_name: null, from_email: 'bob@example.com', date: '2026-10-01T00:00:00Z' },
  { id: 'c', subject: 'FW: Cherry', from_name: 'alice', date: '2026-10-02T00:00:00Z', is_starred: true },
];
const order = (o) => [...rows].sort(compareListOrder(o)).map(r => r.id);

test('rows are ordered as the server orders them', () => {
  assert.deepEqual(order(DEFAULT_LIST_ORDER), ['a', 'c', 'b']);
  assert.deepEqual(order({ sort: 'date', dir: 'asc' }), ['b', 'c', 'a']);
  assert.deepEqual(order({ sort: 'from', dir: 'asc' }), ['c', 'b', 'a']);
  assert.deepEqual(order({ sort: 'subject', dir: 'asc' }), ['b', 'a', 'c']);
  assert.deepEqual(order({ sort: 'subject', dir: 'desc' }), ['c', 'a', 'b']);
  assert.deepEqual(order({ sort: 'subject', dir: 'asc', starredFirst: true }), ['c', 'b', 'a']);
});

// Undo puts a conversation back where the server would list it: one whose older message is
// starred stays on top even though the row shows an unstarred message.
test('a conversation row with another starred message sorts as starred', () => {
  const threads = [
    { id: 'plain', date: '2026-10-05T00:00:00Z' },
    { id: 'older-starred', date: '2026-10-01T00:00:00Z', is_starred: false, others_starred: true },
  ];
  assert.deepEqual([...threads].sort(compareListOrder({ sort: 'date', dir: 'desc', starredFirst: true })).map(r => r.id), ['older-starred', 'plain']);
});

test('equal keys fall back to newest first, and an empty key goes last', () => {
  const same = [
    { id: 'old', from_name: 'Sam', date: '2026-01-01T00:00:00Z' },
    { id: 'none', from_name: '', from_email: '', date: '2026-12-01T00:00:00Z' },
    { id: 'new', from_name: 'sam', date: '2026-02-01T00:00:00Z' },
  ];
  assert.deepEqual([...same].sort(compareListOrder({ sort: 'from', dir: 'asc' })).map(r => r.id), ['new', 'old', 'none']);
  assert.deepEqual([...same].sort(compareListOrder({ sort: 'from', dir: 'desc' })).map(r => r.id), ['new', 'old', 'none']);
});

test('a row counts as starred when its own message or another of its conversation is (#903)', () => {
  assert.equal(isStarredRow({ is_starred: true }), true);
  assert.equal(isStarredRow({ is_starred: false, others_starred: true }), true);
  assert.equal(isStarredRow({ is_starred: false, others_starred: false }), false);
  assert.equal(isStarredRow({ is_starred: false }), false, 'a single message has no others_starred');
  assert.equal(isStarredRow(null), false);
});

// #887: unread first, an account Inbox's own order.
test('unread first is kept for an account Inbox only, and the default order has no such key', () => {
  const saved = { sort: 'date', dir: 'desc', starredFirst: false, unreadFirst: true };
  assert.equal('unreadFirst' in DEFAULT_LIST_ORDER, false);
  assert.deepEqual(listOrderFor({ 'acct-1:INBOX': saved }, 'acct-1', 'INBOX'), saved);
  assert.deepEqual(listOrderFor({ 'acct-1:Archive': saved }, 'acct-1', 'Archive'), DEFAULT_LIST_ORDER);
  assert.deepEqual(listOrderFor({ 'all:INBOX': saved }, null, 'INBOX'), DEFAULT_LIST_ORDER);
  assert.deepEqual(listOrderFor({ 'acct-1:INBOX': { ...saved, unreadFirst: 'true' } }, 'acct-1', 'INBOX'), DEFAULT_LIST_ORDER);
});

test('unread first is not the default order, and is sent without the earlier sort or starred choice', () => {
  const order = { ...DEFAULT_LIST_ORDER, unreadFirst: true };
  assert.equal(isDefaultListOrder(order), false);
  assert.deepEqual(applyListOrder({ folder: 'INBOX' }, order), { folder: 'INBOX', unreadFirst: 'true' });
  // The date direction is kept.
  assert.deepEqual(applyListOrder({}, { sort: 'date', dir: 'asc', starredFirst: false, unreadFirst: true }), { sort: 'date', dir: 'asc', unreadFirst: 'true' });
  // An earlier sort or starred choice is kept for turning it off, and is not sent.
  const kept = { sort: 'from', dir: 'asc', starredFirst: true, unreadFirst: true };
  assert.deepEqual(effectiveListOrder(kept), { sort: 'date', dir: 'desc', starredFirst: false, unreadFirst: true });
  assert.deepEqual(applyListOrder({}, kept), { unreadFirst: 'true' });
});

test('unread first lists unread rows first, in the date direction inside each group, whatever sort or starred was kept', () => {
  const order = { ...DEFAULT_LIST_ORDER, unreadFirst: true };
  const sorted = (rows, by) => [...rows].sort(compareListOrder(by)).map(r => r.id);
  // A threaded list: a conversation with any unread message counts as unread.
  const threads = [
    { id: 'read-new', date: '2026-10-05T00:00:00Z', is_read: true, unread_count: 0 },
    { id: 'unread-old', date: '2026-10-01T00:00:00Z', is_read: true, unread_count: 2 },
    { id: 'unread-new', date: '2026-10-04T00:00:00Z', is_read: false, unread_count: 1 },
    { id: 'read-old', date: '2026-10-02T00:00:00Z', is_read: true, unread_count: 0 },
  ];
  assert.deepEqual(sorted(threads, order), ['unread-new', 'unread-old', 'read-new', 'read-old']);
  // A flat list, newest first, then oldest first.
  const flat = [
    { id: 'read-new', date: '2026-10-05T00:00:00Z', is_read: true },
    { id: 'unread-new', date: '2026-10-04T00:00:00Z', is_read: false },
    { id: 'unread-old', date: '2026-10-01T00:00:00Z', is_read: false },
    { id: 'read-old', date: '2026-10-02T00:00:00Z', is_read: true },
  ];
  assert.deepEqual(sorted(flat, order), ['unread-new', 'unread-old', 'read-new', 'read-old']);
  assert.deepEqual(sorted(flat, { ...order, dir: 'asc' }), ['unread-old', 'unread-new', 'read-old', 'read-new']);
  const kept = { sort: 'from', dir: 'asc', starredFirst: true, unreadFirst: true };
  const rows = [
    { id: 'starred-read', date: '2026-10-05T00:00:00Z', is_read: true, is_starred: true },
    { id: 'unread-b', from_name: 'B', date: '2026-10-01T00:00:00Z', is_read: false },
    { id: 'unread-a', from_name: 'A', date: '2026-10-02T00:00:00Z', is_read: false },
  ];
  assert.deepEqual(sorted(rows, kept), ['unread-a', 'unread-b', 'starred-read']);
});
