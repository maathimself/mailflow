import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { holdRow, isThreadedList, listRowKey, outOfOrder, uniqueListRows } from './listRows.js';

const row = (id, thread_id, date) => ({ id, thread_id, date });

describe('uniqueListRows', () => {
  test('keeps the newest row of a conversation listed twice, where it was listed', () => {
    const fresh = row('m2', 't', '2026-11-25T14:42:54Z');
    const other = row('o', 'u', '2026-11-24T00:00:00Z');
    const stale = row('m1', 't', '2026-11-20T11:55:16Z');
    assert.deepEqual(uniqueListRows([fresh, other, stale], true).map(m => m.id), ['m2', 'o']);
    assert.deepEqual(uniqueListRows([stale, other, fresh], true).map(m => m.id), ['o', 'm2']);
  });

  test('an exact tie keeps the first, and the same row twice is listed once', () => {
    const a = row('a', 't', '2026-11-20T00:00:00Z');
    const b = row('b', 't', '2026-11-20T00:00:00Z');
    assert.deepEqual(uniqueListRows([a, b], true).map(m => m.id), ['a']);
    assert.deepEqual(uniqueListRows([a, a], true).map(m => m.id), ['a']);
  });

  test('without threading the messages of one conversation are each a row', () => {
    const rows = [row('m2', 't', '2026-11-25T00:00:00Z'), row('m1', 't', '2026-11-20T00:00:00Z')];
    assert.equal(uniqueListRows(rows, false), rows);
    assert.deepEqual(uniqueListRows([...rows, rows[0]], false).map(m => m.id), ['m2', 'm1']);
  });

  test('returns the same array when nothing repeats', () => {
    const rows = [row('a', 't', '2026-11-25T00:00:00Z'), row('b', null, '2026-11-24T00:00:00Z')];
    assert.equal(uniqueListRows(rows, true), rows);
  });
});

describe('listRowKey and isThreadedList', () => {
  test('a row without a thread is keyed by its id', () => {
    assert.equal(listRowKey({ id: 'a', thread_id: 't' }, true), 't');
    assert.equal(listRowKey({ id: 'a', thread_id: null }, true), 'a');
    assert.equal(listRowKey({ id: 'a', thread_id: 't' }, false), 'a');
  });

  test('the Snoozed view and search results list messages', () => {
    const on = { threadedView: true, selectedFolder: 'INBOX' };
    assert.equal(isThreadedList(on), true);
    assert.equal(isThreadedList(on, { search: true }), false);
    assert.equal(isThreadedList({ ...on, selectedFolder: 'Snoozed' }), false);
    assert.equal(isThreadedList({ ...on, threadedView: false }), false);
  });
});

// #887: the open row stays where the reader has it, whole, until it is let go.
describe('holdRow', () => {
  const r = (id, thread_id, extra = {}) => ({ id, thread_id, subject: `subject ${id}`, ...extra });
  const open = r('m1', 't1', { subject: 'Original subject' });
  const shown = [r('a', 'ta'), open, r('b', 'tb'), r('c', 'tc')];

  test('the row stays the message that was opened and takes the conversation\'s fresh counts', () => {
    const counted = { ...open, unread_count: 0, message_count: 1, date: '2026-01-01', snippet: 'old', has_attachments: false };
    const reply = r('m9', 't1', { subject: 'Re: Original subject', unread_count: 1, message_count: 2, others_starred: true, date: '2026-01-02', snippet: 'the reply', has_attachments: true });
    const held = holdRow([r('a', 'ta'), r('b', 'tb'), r('c', 'tc'), reply], [r('a', 'ta'), counted, r('b', 'tb'), r('c', 'tc')], counted, true);
    assert.deepEqual(held.rows.map(m => m.id), ['a', 'm1', 'b', 'c']);
    assert.deepEqual(
      [held.rows[1].subject, held.rows[1].unread_count, held.rows[1].message_count, held.rows[1].others_starred],
      ['Original subject', 1, 2, true],
    );
    assert.deepEqual([held.rows[1].date, held.rows[1].snippet, held.rows[1].has_attachments], ['2026-01-02', 'the reply', true]);
    assert.equal(held.moved, true);
    // Held again by the next refresh: same row, same counts, still where it was.
    const again = holdRow([r('a', 'ta'), r('b', 'tb'), r('c', 'tc'), { ...reply, unread_count: 2, message_count: 3 }], held.rows, held.rows[1], true);
    assert.deepEqual(again.rows.map(m => [m.id, m.unread_count]), [['a', undefined], ['m1', 2], ['b', undefined], ['c', undefined]]);
  });

  test('the row keeps its place among its neighbours as the list around it changes', () => {
    // The server does not list it: kept as it is.
    assert.equal(holdRow([r('a', 'ta'), r('b', 'tb'), r('c', 'tc')], shown, open, true).rows[1], open);
    // Mail arriving above and rows sinking below leave it between the same neighbours.
    const arrived = r('n', 'tn');
    const held = holdRow([arrived, r('a', 'ta'), r('b', 'tb'), r('c', 'tc'), r('m1', 't1')], shown, open, true);
    assert.deepEqual(held.rows.map(m => m.id), ['n', 'a', 'm1', 'b', 'c']);
    const sunk = holdRow([r('a', 'ta'), r('c', 'tc'), r('b', 'tb'), r('m1', 't1')], [r('a', 'ta'), open, r('b', 'tb'), r('c', 'tc')], open, true);
    assert.deepEqual(sunk.rows.map(m => m.id), ['a', 'm1', 'c', 'b']);
    // Without a following row in the window it keeps its index.
    const short = holdRow([r('x', 'tx'), r('y', 'ty')], shown, open, true);
    assert.deepEqual(short.rows.map(m => m.id), ['x', 'm1', 'y']);
  });

  test('a row the server lists where and as it is shown is not held', () => {
    const rows = [r('a', 'ta'), r('m1', 't1'), r('b', 'tb'), r('c', 'tc')];
    const held = holdRow(rows, shown, open, true);
    assert.equal(held.rows, rows);
    assert.equal(held.moved, false);
  });

  test('without threading a message is held by its own id', () => {
    const current = [r('a', 't'), r('m1', 't'), r('b', 't')];
    const held = holdRow([r('a', 't'), r('b', 't')], current, current[1], false);
    assert.deepEqual(held.rows.map(m => m.id), ['a', 'm1', 'b']);
  });
});

describe('outOfOrder', () => {
  const cmp = (a, b) => Number(a.n) - Number(b.n);
  const rows = [{ id: 'a', n: 1 }, { id: 'b', n: 5 }, { id: 'c', n: 3 }, { id: 'd', n: 4 }];
  test('a row against its neighbours', () => {
    assert.equal(outOfOrder(rows, 'b', cmp, false), true);
    assert.equal(outOfOrder(rows, 'c', cmp, false), true);
    assert.equal(outOfOrder(rows, 'a', cmp, false), false);
    assert.equal(outOfOrder(rows, 'd', cmp, false), false);
    assert.equal(outOfOrder(rows, 'gone', cmp, false), false);
  });
});
