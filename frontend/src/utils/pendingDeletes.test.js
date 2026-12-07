import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyDeleteGuard,
  clearDeleteGuard,
  clearPendingDelete,
  holdRemoval,
  setCompletedDelete,
  setPendingDelete,
  threadDeleteGuardKey,
  pendingDeleteMap,
  completedDeleteMap,
} from './pendingDeletes.js';

// The guard is what stops a background refresh / websocket refetch from resurrecting a
// row that was optimistically removed (archive/delete) but whose server-side removal is
// not yet committed. Bulk archive and delete both feed it via setPendingDelete /
// setCompletedDelete / clearDeleteGuard; the three list-refetch paths run results through
// applyDeleteGuard. These tests cover that reconciliation.
describe('pendingDeletes guard', () => {
  const list = [
    { id: 'a', thread_id: 'thread-a', account_id: 'account-1', folder: 'INBOX' },
    { id: 'b', thread_id: 'thread-b', account_id: 'account-1', folder: 'INBOX' },
    { id: 'c', thread_id: 'thread-c', account_id: 'account-1', folder: 'INBOX' },
  ];
  const guarded = () => applyDeleteGuard(list).map(m => m.id);

  // Clear timers/state so tests don't leak into each other or keep the process alive.
  afterEach(() => [
    'a',
    'b',
    'c',
    'head',
    threadDeleteGuardKey('t1', 'INBOX', 'acct-1'),
  ].forEach(clearDeleteGuard));

  it('returns the input untouched when nothing is guarded', () => {
    assert.equal(applyDeleteGuard(list), list);
  });

  it('hides a pending id from refetch results, and restores it on clear', () => {
    setPendingDelete('b');
    assert.deepEqual(guarded(), ['a', 'c']);
    clearPendingDelete('b');
    assert.deepEqual(guarded(), ['a', 'b', 'c']);
  });

  it('keeps hiding a committed (completed) id during its grace window', () => {
    setPendingDelete('a');
    setCompletedDelete('a'); // pending -> completed grace
    assert.ok(!pendingDeleteMap.has('a'));
    assert.ok(completedDeleteMap.has('a'));
    assert.deepEqual(guarded(), ['b', 'c']);
  });

  it('filters multiple guarded ids at once (pending + completed)', () => {
    setPendingDelete('a');
    setCompletedDelete('c');
    assert.deepEqual(guarded(), ['b']);
  });

  it('clearDeleteGuard releases an id from both pending and completed', () => {
    setPendingDelete('a');
    setCompletedDelete('a');
    clearDeleteGuard('a');
    assert.ok(!pendingDeleteMap.has('a') && !completedDeleteMap.has('a'));
    assert.deepEqual(guarded(), ['a', 'b', 'c']);
  });

  it('hides a replacement head while its stable account-folder thread id is pending', () => {
    setPendingDelete('thread:thread-b:account:account-1:folder:INBOX');
    assert.deepEqual(guarded(), ['a', 'c']);
    clearDeleteGuard('thread:thread-b:account:account-1:folder:INBOX');
  });

  it('keeps a replacement head hidden during the completed folder thread grace window', () => {
    setCompletedDelete('thread:thread-b:folder:INBOX');
    assert.deepEqual(guarded(), ['a', 'c']);
    clearDeleteGuard('thread:thread-b:folder:INBOX');
  });

  it('does not hide a preserved-folder copy of a guarded thread', () => {
    setPendingDelete('thread:thread-b:folder:INBOX');
    const copies = [
      { id: 'inbox', thread_id: 'thread-b', account_id: 'account-1', folder: 'INBOX' },
      { id: 'sent', thread_id: 'thread-b', account_id: 'account-1', folder: 'Sent' },
    ];
    assert.deepEqual(applyDeleteGuard(copies).map(message => message.id), ['sent']);
    clearDeleteGuard('thread:thread-b:folder:INBOX');
  });

  it('does not hide the same Inbox thread in another account for an account-scoped guard', () => {
    setPendingDelete('thread:thread-b:account:account-1:folder:INBOX');
    const copies = [
      { id: 'first', thread_id: 'thread-b', account_id: 'account-1', folder: 'INBOX' },
      { id: 'second', thread_id: 'thread-b', account_id: 'account-2', folder: 'INBOX' },
    ];
    assert.deepEqual(applyDeleteGuard(copies).map(message => message.id), ['second']);
    clearDeleteGuard('thread:thread-b:account:account-1:folder:INBOX');
  });

  it('suppresses a replacement head from the same thread, folder and account', () => {
    const sibling = { id: 'older-sibling', thread_id: 't1', account_id: 'acct-1', folder: 'INBOX' };
    const threadGuard = threadDeleteGuardKey('t1', 'INBOX', 'acct-1');

    setPendingDelete('head');
    setPendingDelete(threadGuard);
    assert.deepEqual(applyDeleteGuard([sibling]).map(message => message.id), []);

    clearDeleteGuard('head');
    clearDeleteGuard(threadGuard);
  });

  it('does not suppress the same thread id in a different folder', () => {
    const sent = { id: 'sent-copy', thread_id: 't1', account_id: 'acct-1', folder: 'Sent' };
    const threadGuard = threadDeleteGuardKey('t1', 'INBOX', 'acct-1');

    setPendingDelete(threadGuard);
    assert.deepEqual(applyDeleteGuard([sent]).map(message => message.id), ['sent-copy']);
    clearDeleteGuard(threadGuard);
  });
});

// #860: spam, move and archive held nothing, so a reload while their Undo window ran (another
// action's refresh after its own commit) showed the message again until its own commit.
describe('holdRemoval', () => {
  afterEach(() => {
    for (const id of [...pendingDeleteMap.keys()]) clearDeleteGuard(id);
    for (const id of [...completedDeleteMap.keys()]) clearDeleteGuard(id);
  });
  const rows = [{ id: 'a', folder: 'INBOX' }, { id: 'b', folder: 'INBOX' }, { id: 'c', folder: 'INBOX' }];
  const ids = list => applyDeleteGuard(list).map(m => m.id);

  it('hides the held messages from a reload while the action waits', () => {
    holdRemoval(['a', 'b']);
    assert.deepEqual(ids(rows), ['c']);
  });

  it('settle keeps what the server confirmed hidden and shows the rest again', () => {
    const hold = holdRemoval(['a', 'b']);
    hold.settle(new Set(['a']));
    assert.deepEqual(ids(rows), ['b', 'c']);
    assert.ok(completedDeleteMap.has('a'));
    assert.ok(!pendingDeleteMap.has('a'));
  });

  it('settle with no argument confirms every held message', () => {
    const hold = holdRemoval(['a', 'b']);
    hold.settle();
    assert.deepEqual(ids(rows), ['c']);
  });

  it('release (Undo or a failure) shows them all again', () => {
    const hold = holdRemoval(['a', 'b', null, 'a']);
    hold.release();
    assert.deepEqual(ids(rows), ['a', 'b', 'c']);
  });

  it('a message is hidden only in the folder it left: moved or marked spam, it shows in its new folder', () => {
    const hold = holdRemoval([{ id: 'a', folder: 'INBOX' }]);
    assert.deepEqual(ids([{ id: 'a', folder: 'Junk' }]), ['a'], 'while waiting');
    assert.deepEqual(ids([{ id: 'a', folder: 'INBOX' }]), []);
    hold.settle();
    assert.deepEqual(ids([{ id: 'a', folder: 'Junk' }]), ['a'], 'after the server confirmed');
    assert.deepEqual(ids([{ id: 'a', folder: 'INBOX' }]), [], 'a late INBOX list still hides it');
  });

  it('a bare id, as delete and the list archive pass, still hides the message in any folder', () => {
    setCompletedDelete('z');
    assert.deepEqual(ids([{ id: 'z', folder: 'Archive' }]), []);
  });

  it('passed straight to forEach, the index does not become a folder', () => {
    ['p', 'q'].forEach(setPendingDelete);
    ['r'].forEach(setCompletedDelete);
    assert.deepEqual(ids([{ id: 'p', folder: 'INBOX' }, { id: 'q', folder: 'INBOX' }, { id: 'r', folder: 'INBOX' }]), []);
  });

  it('two actions in a row hold independently: settling one leaves the other hidden', () => {
    const first = holdRemoval(['a']);
    holdRemoval(['b']);
    first.settle();
    assert.deepEqual(ids(rows), ['c']);
  });
});
