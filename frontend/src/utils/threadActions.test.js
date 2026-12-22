// Tests for the thread-level actions.
//
// The contract worth pinning is the one that is easy to get wrong when an action goes
// from one message to many: every message in the thread is removed and every one comes
// back, the request is held for the undo window rather than sent immediately, and spam
// deliberately spares the reader's own replies.
//
// Real store, real api layer, stubbed fetch and stubbed clock.

import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.json')) {
      return { format: 'module', shortCircuit: true, source: `export default ${readFileSync(new URL(url), 'utf8')}` };
    }
    return nextLoad(url, context);
  },
});

const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid' });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  localStorage: dom.window.localStorage,
  CustomEvent: dom.window.CustomEvent,
});

let requests = [];
let failNext = false;
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  requests.push({ url: u, body: opts.body ? JSON.parse(opts.body) : null });
  if (failNext) return { ok: false, status: 500, json: async () => ({ error: 'server said no' }) };
  return { ok: true, status: 200, json: async () => ({}) };
};

const { useStore } = await import('../store/index.js');
const { resolveThreadMessages, archiveThread, deleteThread, spamThread, moveThread, snoozeThread } = await import('./threadActions.js');
const { flushUndoables } = await import('./undoableAction.js');
const { applyDeleteGuard, pendingDeleteMap, completedDeleteMap } = await import('./pendingDeletes.js');

// A thread of three: two from the correspondent, one the reader sent.
const THREAD = [
  { id: 'a1', account_id: 'acct', folder: 'INBOX', subject: 'Hello', from_email: 'them@x.z', date: '2026-01-01T00:00:00Z', is_read: true },
  { id: 'a2', account_id: 'acct', folder: 'Sent', subject: 'Re: Hello', from_email: 'me@x.z', date: '2026-01-02T00:00:00Z', is_read: true },
  { id: 'a3', account_id: 'acct', folder: 'INBOX', subject: 'Re: Hello', from_email: 'them@x.z', date: '2026-01-03T00:00:00Z', is_read: false },
];
const ACCOUNTS = [{ id: 'acct', email_address: 'me@x.z', aliases: [], folder_mappings: { sent: 'Sent' } }];

// The authoritative lookup the pane supplies. It returns a thread that has GAINED a
// message since the pane rendered, which is the staleness this module exists to handle.
const LATE_REPLY = { id: 'a4', account_id: 'acct', folder: 'INBOX', subject: 'Re: Hello', from_email: 'them@x.z', date: '2026-01-04T00:00:00Z', is_read: false };
const fetchThread = async () => ({ messages: [...THREAD, LATE_REPLY] });

const t = (key) => key;
let notifications = [];
const addNotification = n => notifications.push(n);

const ids = () => useStore.getState().messages.map(m => m.id).sort();
// The request goes out when the undo window has passed, a little after the toast closes.
const UNDO_WINDOW = 4750;
// The undo window runs on a mocked clock: on the real one each test waited it out, some twice, and
// the file took five minutes. The clock moves in small steps with pending promises settled between
// them, so a read that answers within a step lands before a timer later in the window, as it would
// in real time.
const STEP_MS = 10;
const settle = () => new Promise(r => setImmediate(r));
async function tick(ms = 0) {
  await settle();
  for (let elapsed = 0; elapsed < ms; elapsed += STEP_MS) {
    mock.timers.tick(Math.min(STEP_MS, ms - elapsed));
    await settle();
  }
}
beforeEach(() => { mock.timers.enable({ apis: ['setTimeout'] }); });
// What a test left on the clock (the delete guards' expiry, a recent-folder save) runs before the
// reset: a module still holding a mocked timer would clear an unrelated one later. A minute rather
// than runAll(), which ticks only to the last timer in its queue, not the latest.
// A hold settled by that last tick starts its expiry after it, so the guards are cleared as well.
afterEach(() => { mock.timers.tick(60_000); mock.timers.reset(); pendingDeleteMap.clear(); completedDeleteMap.clear(); });

beforeEach(() => {
  requests = [];
  notifications = [];
  failNext = false;
  useStore.getState().setMessages(THREAD.map(m => ({ ...m })));
  useStore.setState({ accounts: ACCOUNTS });
});

describe('archiveThread', () => {
  test('removes the whole thread at once and holds the request for the undo window', async () => {
    archiveThread(THREAD, { t, addNotification });

    assert.deepEqual(ids(), [], 'every message in the thread disappears immediately');
    assert.equal(notifications.length, 1, 'one notification for the conversation, not one per message');

    // Well into the undo window, and still nothing sent. Asserting this only
    // synchronously would pass even if the request fired on the next tick.
    await tick(UNDO_WINDOW / 2);
    assert.deepEqual(requests, [], 'nothing is sent yet: the user still has time to undo');

    assert.equal(notifications[0].title, 'message.archived.conversationTitle', 'worded for a conversation');

    await tick(UNDO_WINDOW + 50);
    assert.equal(requests.length, 1, 'one bulk request for the whole thread');
    assert.match(requests[0].url, /bulk-archive/);
    assert.deepEqual(requests[0].body.ids.sort(), ['a1', 'a2', 'a3'], 'all three ids in a single call');
  });

  test('undo puts every message back and sends nothing', async () => {
    archiveThread(THREAD, { t, addNotification });
    assert.deepEqual(ids(), []);

    notifications[0].onUndo();
    assert.deepEqual(ids(), ['a1', 'a2', 'a3'], 'the whole conversation is restored, not just one message');

    await tick(UNDO_WINDOW + 50);
    assert.deepEqual(requests, [], 'an undone action never reaches the server');
  });

  test('a failed request restores the thread and reports it', async () => {
    failNext = true;
    archiveThread(THREAD, { t, addNotification });
    await tick(UNDO_WINDOW + 50);

    assert.deepEqual(ids(), ['a1', 'a2', 'a3'], 'a thread that failed to archive must come back');
    const failure = notifications.find(n => n.type === 'error');
    assert.ok(failure, 'the user is told the archive failed');
  });
});

// Closing the tab or locking runs the action at once (flushUndoables). It cannot read the
// conversation again first: the page is gone, or the screen locked, before that answers, and the
// archive itself would never be sent. It uses the conversation as read when the action was taken.
describe('a conversation action flushed before its undo window ends', () => {
  test('sends the archive at once, with the conversation read when it was taken', async () => {
    let reads = 0;
    // A read after the first never answers, as a request would not before the page is gone.
    const counted = () => { reads += 1; return reads === 1 ? fetchThread() : new Promise(() => {}); };
    archiveThread(THREAD, { t, addNotification, fetchThread: counted, anchorId: 'a3', folder: 'INBOX', accountId: 'acct' });
    await tick(10); // the read taken with the action has answered
    requests = [];
    flushUndoables();
    // Only microtasks: what a pagehide handler's page still runs before it goes.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(requests.length, 1, 'the archive went out without waiting on another read');
    assert.match(requests[0].url, /bulk-archive/);
    assert.deepEqual(requests[0].body.ids.sort(), ['a1', 'a3', 'a4']);
    assert.equal(reads, 1, 'and without reading the conversation again');
    await tick(UNDO_WINDOW + 50);
    assert.equal(requests.length, 1, 'and not again when its timer would have fired');
  });

  test('its Undo, still on screen after the page comes back, puts nothing back', async () => {
    archiveThread(THREAD, { t, addNotification });
    flushUndoables();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    notifications[0].onUndo();
    assert.deepEqual(ids(), [], 'the server has it archived, so the list does not show it again');
  });
});

// Archive from the conversation pane takes the conversation out of the folder it is shown in, as
// the list's archive does: the reader's reply stays in Sent.
describe('archiveThread scoped to the viewed folder', () => {
  test('archives the Inbox copies, the late reply included, and leaves the Sent reply', async () => {
    archiveThread(THREAD, { t, addNotification, fetchThread, anchorId: 'a3', folder: 'INBOX', accountId: 'acct' });
    assert.deepEqual(ids(), ['a2'], 'the Sent reply stays in the list behind the pane');
    await tick(UNDO_WINDOW + 50);
    assert.deepEqual(requests.at(-1).body.ids.sort(), ['a1', 'a3', 'a4']);
  });

  test('the unified inbox archives every account\'s Inbox copy; an account view only its own', async () => {
    const other = { id: 'b1', account_id: 'other', folder: 'INBOX', subject: 'Hello', from_email: 'them@x.z', date: '2026-01-01T00:00:00Z', is_read: true };
    const both = [...THREAD, other];
    useStore.getState().setMessages(both.map(m => ({ ...m })));
    archiveThread(both, { t, addNotification, anchorId: 'a3', folder: 'INBOX', accountId: null });
    await tick(UNDO_WINDOW + 50);
    assert.deepEqual(requests.at(-1).body.ids.sort(), ['a1', 'a3', 'b1']);

    requests = []; notifications = [];
    useStore.getState().setMessages(both.map(m => ({ ...m })));
    archiveThread(both, { t, addNotification, anchorId: 'a3', folder: 'INBOX', accountId: 'acct' });
    await tick(UNDO_WINDOW + 50);
    assert.deepEqual(requests.at(-1).body.ids.sort(), ['a1', 'a3']);
  });

  test('a conversation shown from another folder archives the copies there', async () => {
    const filed = THREAD.map(m => (m.folder === 'INBOX' ? { ...m, folder: 'Projects' } : m));
    archiveThread(filed, { t, addNotification, anchorId: 'a1', folder: 'Projects', accountId: 'acct' });
    await tick(UNDO_WINDOW + 50);
    assert.deepEqual(requests.at(-1).body.ids.sort(), ['a1', 'a3']);
  });

  test('with nothing left in the folder it archives the selected message, as the list does', async () => {
    archiveThread(THREAD, { t, addNotification, anchorId: 'a1', folder: 'Elsewhere', accountId: 'acct' });
    await tick(UNDO_WINDOW + 50);
    assert.deepEqual(requests.at(-1).body.ids, ['a1']);
  });
});

describe('deleteThread', () => {
  test('deletes every message in one call', async () => {
    deleteThread(THREAD, { t, addNotification });
    await tick(UNDO_WINDOW + 50);
    assert.match(requests[0].url, /bulk-delete/);
    assert.deepEqual(requests[0].body.ids.sort(), ['a1', 'a2', 'a3']);
  });
});

describe('a reply that arrives while the conversation is open', () => {
  test('is included in the action, not left behind', async () => {
    // The pane only knows the three messages it rendered. Acting on that snapshot would
    // archive three and leave the fourth in the inbox, resurrecting the thread.
    archiveThread(THREAD, { t, addNotification, fetchThread });
    await tick(UNDO_WINDOW + 50);

    assert.deepEqual(
      requests.at(-1).body.ids.sort(),
      ['a1', 'a2', 'a3', 'a4'],
      'the late reply is archived along with the rest of the thread',
    );
  });

  test('is still spared from a spam report when the reader sent it', async () => {
    spamThread(THREAD, { t, addNotification, accounts: ACCOUNTS, fetchThread });
    await tick(UNDO_WINDOW + 50);

    const spammed = requests.map(r => r.url.match(/messages\/([^/]+)\/spam/)?.[1]).filter(Boolean).sort();
    assert.deepEqual(spammed, ['a1', 'a3', 'a4'], 'the freshly resolved list is filtered too');
  });
});

describe('moveThread', () => {
  test('moves the whole conversation into the chosen folder', async () => {
    moveThread(THREAD, 'Archive/2026', { t, addNotification });
    assert.deepEqual(ids(), [], 'the conversation leaves the current folder at once');
    assert.equal(notifications[0].body, 'Archive/2026', 'the toast names where it went');

    await tick(UNDO_WINDOW + 50);
    const move = requests.find(r => /bulk-move/.test(r.url));
    assert.ok(move, 'a move request was sent');
    assert.deepEqual(move.body.ids.sort(), ['a1', 'a2', 'a3'], 'every message moves together');
    assert.equal(move.body.folder, 'Archive/2026');
  });

  test('undo brings the conversation back and moves nothing', async () => {
    moveThread(THREAD, 'Archive/2026', { t, addNotification });
    notifications[0].onUndo();
    assert.deepEqual(ids(), ['a1', 'a2', 'a3']);
    await tick(UNDO_WINDOW + 50);
    assert.equal(requests.filter(r => /bulk-move/.test(r.url)).length, 0);
  });
});

// The account badge counts INBOX only (utils/inboxBadge.js): a conversation action moves it by
// the unread INBOX messages it takes, or brings into INBOX, and puts back exactly that.
describe('the account badge follows INBOX only', () => {
  const seedBadge = (n) => {
    useStore.setState({ isLocked: false, pendingCounts: {} });
    useStore.getState().setUnreadCounts({ byAccount: { acct: n },
      snapshots: { acct: { revision: '1', known: true, stale: false, observedAt: new Date().toISOString() } } });
  };
  const badge = () => useStore.getState().unreadCounts.byAccount.acct;
  const FILED = THREAD.map(m => (m.folder === 'INBOX' ? { ...m, folder: 'Projects' } : m));

  test('archiving from INBOX takes its unread INBOX message; undo puts it back', () => {
    seedBadge(5);
    archiveThread(THREAD, { t, addNotification, anchorId: 'a3', folder: 'INBOX', accountId: 'acct' });
    assert.equal(badge(), 4);
    notifications[0].onUndo();
    assert.equal(badge(), 5);
  });

  test('archiving unread mail shown from another folder leaves the badge alone', () => {
    seedBadge(5);
    useStore.getState().setMessages(FILED.map(m => ({ ...m })));
    archiveThread(FILED, { t, addNotification, anchorId: 'a1', folder: 'Projects', accountId: 'acct' });
    assert.equal(badge(), 5);
    notifications[0].onUndo();
    assert.equal(badge(), 5);
  });

  test('deleting a conversation takes only its INBOX unread', () => {
    seedBadge(5);
    const mixed = [...THREAD, { id: 'a5', account_id: 'acct', folder: 'Archive', subject: 'Re: Hello', from_email: 'them@x.z', date: '2026-01-05T00:00:00Z', is_read: false }];
    useStore.getState().setMessages(mixed.map(m => ({ ...m })));
    deleteThread(mixed, { t, addNotification, anchorId: 'a3', accountId: 'acct' });
    assert.equal(badge(), 4, 'a3 (INBOX) counts, a5 (Archive) does not');
    notifications[0].onUndo();
    assert.equal(badge(), 5);
  });

  test('moving unread mail into INBOX raises the badge; undo lowers it again', () => {
    seedBadge(5);
    useStore.getState().setMessages(FILED.map(m => ({ ...m })));
    moveThread(FILED, 'INBOX', { t, addNotification });
    assert.equal(badge(), 6);
    notifications[0].onUndo();
    assert.equal(badge(), 5);
  });

  test('moving out of INBOX lowers it, and a failed move gives it back', async () => {
    seedBadge(5);
    failNext = true;
    moveThread(THREAD, 'Archive/2026', { t, addNotification });
    assert.equal(badge(), 4);
    await tick(UNDO_WINDOW + 50);
    assert.equal(badge(), 5);
  });

  test('moving between two other folders leaves it alone', () => {
    seedBadge(5);
    useStore.getState().setMessages(FILED.map(m => ({ ...m })));
    moveThread(FILED, 'Archive/2026', { t, addNotification });
    assert.equal(badge(), 5);
    assert.deepEqual(useStore.getState().pendingCounts, {}, 'and opens no window that would hold it');
  });
});

// A saved reply in the conversation (marked is_draft by the thread route). Deleting a draft
// expunges it, so deleting or moving the conversation must leave it alone.
describe('drafts in the conversation', () => {
  const DRAFT = { id: 'd1', account_id: 'acct', folder: 'Drafts', subject: 'Re: Hello', from_email: 'me@x.z', date: '2026-01-05T00:00:00Z', is_read: true, is_draft: true };
  const withDraft = [...THREAD.map(m => ({ ...m, is_draft: false })), DRAFT];
  const fetchWithDraft = async () => ({ messages: [...withDraft, { ...LATE_REPLY, is_draft: false }] });

  test('delete leaves the draft, in the list and on the server, the late reply included', async () => {
    useStore.getState().setMessages(withDraft.map(m => ({ ...m })));
    deleteThread(withDraft, { t, addNotification, fetchThread: fetchWithDraft, anchorId: 'a3' });
    assert.deepEqual(ids(), ['d1'], 'only the draft stays in the list');
    await tick(UNDO_WINDOW + 50);
    assert.deepEqual(requests.at(-1).body.ids.sort(), ['a1', 'a2', 'a3', 'a4']);
  });

  test('move leaves the draft too', async () => {
    moveThread(withDraft, 'Archive/2026', { t, addNotification, fetchThread: fetchWithDraft, anchorId: 'a1' });
    await tick(UNDO_WINDOW + 50);
    const move = requests.find(r => /bulk-move/.test(r.url));
    assert.deepEqual(move.body.ids.sort(), ['a1', 'a2', 'a3', 'a4']);
  });

  test('a conversation acted on from its draft (the Drafts folder) deletes only the draft', async () => {
    useStore.getState().setMessages(withDraft.map(m => ({ ...m })));
    deleteThread(withDraft, { t, addNotification, fetchThread: fetchWithDraft, anchorId: 'd1' });
    assert.deepEqual(ids(), ['a1', 'a2', 'a3'], 'the conversation it answers stays in the list');
    await tick(UNDO_WINDOW + 50);
    assert.deepEqual(requests.at(-1).body.ids, ['d1']);
  });

  test('archive leaves the draft in Drafts as well', async () => {
    archiveThread(withDraft, { t, addNotification, fetchThread: fetchWithDraft, anchorId: 'a1' });
    await tick(UNDO_WINDOW + 50);
    assert.deepEqual(requests.at(-1).body.ids.sort(), ['a1', 'a2', 'a3', 'a4']);
  });
});

// A copy deleted earlier, which the thread route marks in_trash: bulk-delete would expunge it. This
// account's folder list never loaded and INBOX.Trash goes by no name the client knows, so only the
// mark tells.
describe('a copy the thread route marks in Trash', () => {
  const OLD = { id: 't1', account_id: 'acct', folder: 'INBOX.Trash', subject: 'Hello', from_email: 'them@x.z', date: '2025-12-31T00:00:00Z', is_read: true, in_trash: true };
  const withTrash = [OLD, ...THREAD.map(m => ({ ...m, in_trash: false }))];
  const fetchWithTrash = async () => ({ messages: [...withTrash, { ...LATE_REPLY, in_trash: false }] });

  test('deleting the conversation from the Inbox leaves it out of the request', async () => {
    assert.equal(useStore.getState().folders.acct, undefined);
    useStore.getState().setMessages(withTrash.map(m => ({ ...m })));
    deleteThread(withTrash, { t, addNotification, fetchThread: fetchWithTrash, anchorId: 'a3' });
    const listed = ids();
    await tick(UNDO_WINDOW + 50);
    assert.match(requests.at(-1).url, /bulk-delete/);
    assert.deepEqual(requests.at(-1).body.ids.sort(), ['a1', 'a2', 'a3', 'a4']);
    assert.deepEqual(listed, ['t1'], 'the copy in Trash stays in the list');
  });

  // Another client moved the conversation into INBOX.Trash during the undo window. The copies come
  // back under new ids, so the message the delete was anchored on is no longer in the thread.
  test('a conversation moved to Trash meanwhile is not expunged, and its draft stays', async () => {
    const DRAFT = { id: 'd1', account_id: 'acct', folder: 'Drafts', subject: 'Re: Hello', from_email: 'me@x.z', date: '2026-01-05T00:00:00Z', is_read: true, is_draft: true, in_trash: false };
    const shown = [THREAD[0], THREAD[2]].map(m => ({ ...m, in_trash: false }));
    const moved = shown.map(m => ({ ...m, id: `${m.id}-moved`, folder: 'INBOX.Trash', in_trash: true }));
    useStore.getState().setMessages([...shown, DRAFT].map(m => ({ ...m })));
    deleteThread([...shown, DRAFT], { t, addNotification, fetchThread: async () => ({ messages: [...moved, DRAFT] }), anchorId: 'a3' });
    await tick(UNDO_WINDOW + 50);
    assert.match(requests.at(-1).url, /bulk-delete/);
    assert.deepEqual(requests.at(-1).body.ids.sort(), ['a1', 'a3'], 'only the rows the pane removed, which the server no longer has');
  });
});

describe('snoozeThread', () => {
  test('snoozes the newest inbox message with the inbox messages shown with it, not the sent reply', async () => {
    // a3 is the newest INBOX message. a2 is the reader's own sent reply, and snoozing it
    // would redeliver their own mail to them. a1 shares the inbox row, so it goes along by id
    // (#923): the backend alone takes only a reply chain, and a1 may be grouped by subject only.
    const until = '2026-06-01T09:00:00.000Z';
    useStore.getState().setMessages(THREAD.map(m => ({ ...m })));
    snoozeThread(THREAD, until, { t, addNotification });
    assert.deepEqual(useStore.getState().messages.map(m => m.id), ['a2'], 'both inbox messages leave the view');
    await tick(UNDO_WINDOW + 50);

    const snoozes = requests.filter(r => /\/snooze$/.test(r.url));
    assert.equal(snoozes.length, 1, 'one request');
    assert.match(snoozes[0].url, /messages\/a3\/snooze/, 'acting on the newest inbox message');
    assert.equal(snoozes[0].body.until, until);
    assert.deepEqual(snoozes[0].body.with, ['a1'], 'the other inbox message, never the sent reply');
  });

  test('a lone inbox message sends no `with`', async () => {
    snoozeThread([THREAD[2]], '2026-06-01T09:00:00.000Z', { t, addNotification });
    await tick(UNDO_WINDOW + 50);
    const [snooze] = requests.filter(r => /\/snooze$/.test(r.url));
    assert.equal(snooze.body.with, undefined);
  });

  test('drafts and other folders stay out of `with`', async () => {
    const mixed = [
      ...THREAD,
      { id: 'w1', account_id: 'acct', folder: 'Work', subject: 'Re: Hello', from_email: 'them@x.z', date: '2026-01-02T12:00:00Z', is_read: true },
      { id: 'd1', account_id: 'acct', folder: 'INBOX', subject: 'Re: Hello', from_email: 'me@x.z', date: '2026-01-02T13:00:00Z', is_read: true, is_draft: true },
    ];
    snoozeThread(mixed, '2026-06-01T09:00:00.000Z', { t, addNotification });
    await tick(UNDO_WINDOW + 50);
    const [snooze] = requests.filter(r => /\/snooze$/.test(r.url));
    assert.deepEqual(snooze.body.with, ['a1']);
  });

  test('does nothing when the conversation has no inbox message left', async () => {
    const sentOnly = [THREAD[1]];
    snoozeThread(sentOnly, '2026-06-01T09:00:00.000Z', { t, addNotification });
    await tick(UNDO_WINDOW + 50);
    assert.deepEqual(notifications, [], 'no toast for an action that had no target');
    assert.equal(requests.filter(r => /snooze/.test(r.url)).length, 0);
  });
});

// A list fetched just before the action, answering after the rows left, must not show them again
// (#860): the snoozed row came back from the context menu and stayed until a reload.
describe('a list fetched while a conversation action is pending', () => {
  const stale = () => applyDeleteGuard(THREAD.map(m => ({ ...m }))).map(m => m.id).sort();

  test('snooze keeps its messages out of the list through the undo window and after the commit', async () => {
    snoozeThread(THREAD, '2026-06-01T09:00:00.000Z', { t, addNotification });
    assert.deepEqual(stale(), ['a2'], 'held while the undo window runs');
    await tick(UNDO_WINDOW + 50);
    assert.deepEqual(stale(), ['a2'], 'still held once the server has them, for a fetch that answers late');
  });

  test('archive and move are held the same way', async () => {
    archiveThread(THREAD, { t, addNotification });
    assert.deepEqual(stale(), []);
    notifications[0].onUndo();
    moveThread(THREAD, 'Work', { t, addNotification });
    assert.deepEqual(stale(), [], 'held, but only in the folders they are leaving');
    assert.deepEqual(applyDeleteGuard(THREAD.map(m => ({ ...m, folder: 'Work' }))).length, 3, 'shown in the folder they went to');
    notifications[1].onUndo();
    assert.deepEqual(stale(), ['a1', 'a2', 'a3'], 'and undo releases them');
  });

  test('undo shows them again', async () => {
    snoozeThread(THREAD, '2026-06-01T09:00:00.000Z', { t, addNotification });
    notifications[0].onUndo();
    assert.deepEqual(stale(), ['a1', 'a2', 'a3']);
  });

  test('a failed request shows them again', async () => {
    failNext = true;
    snoozeThread(THREAD, '2026-06-01T09:00:00.000Z', { t, addNotification });
    await tick(UNDO_WINDOW + 50);
    assert.deepEqual(stale(), ['a1', 'a2', 'a3']);
    assert.deepEqual(ids(), ['a1', 'a2', 'a3']);
  });
});

describe('spamThread', () => {
  test('spares the reader\'s own replies', async () => {
    spamThread(THREAD, { t, addNotification, accounts: ACCOUNTS });

    // a2 is the reader's own sent reply. Reporting it as spam would train the filter
    // on their own address, so it stays put.
    assert.deepEqual(ids(), ['a2'], 'the sent reply is left alone');

    await tick(UNDO_WINDOW + 50);
    const spammed = requests.map(r => r.url.match(/messages\/([^/]+)\/spam/)?.[1]).filter(Boolean).sort();
    assert.deepEqual(spammed, ['a1', 'a3'], 'only the correspondent\'s messages are reported');
  });
});

// One email delivered to two of the reader's accounts is two mailbox items. The conversation
// shows both (#476), but outside the unified inbox an action belongs to the row's account.
describe('a conversation another account also received', () => {
  // acct-b's copy of a3: the same email with the same Date, listed after a3 the way the
  // thread route breaks the tie (date, account_id, id), so it is also the newest inbox copy.
  // The thread route marks every message is_draft.
  const B3 = { ...THREAD[2], id: 'b3', account_id: 'acct-b' };
  const SPREAD = [...THREAD, B3].map(m => ({ ...m, is_draft: false }));
  const fetchSpread = async () => ({ messages: [...SPREAD, { ...LATE_REPLY, is_draft: false }] });
  // What the pane passes for acct's row: its account, and the selected message as the anchor
  // that keeps drafts and the rest of the conversation apart.
  const fromRow = { anchorId: 'a3', accountId: 'acct' };
  // A reply saved in each account (folder Drafts, so the thread route marks it is_draft).
  const AD = { id: 'ad', account_id: 'acct', folder: 'Drafts', subject: 'Re: Hello', from_email: 'me@x.z', date: '2026-01-05T00:00:00Z', is_read: true, is_draft: true };
  const WITH_DRAFTS = [...SPREAD, AD, { ...AD, id: 'bd', account_id: 'acct-b' }];
  const fetchWithDrafts = async () => ({ messages: WITH_DRAFTS });
  // Every request to the endpoint, so ids sent in a second request are not missed.
  const sentIds = pattern => requests.filter(r => pattern.test(r.url)).flatMap(r => r.body?.ids || []).sort();
  // These tests are about which copies an action takes, not when: the whole window at once.
  const commit = async () => { mock.timers.tick(UNDO_WINDOW + 50); await settle(); };

  test('archive takes the row account\'s copies, the late reply included', async () => {
    archiveThread(SPREAD, { t, addNotification, fetchThread: fetchSpread, ...fromRow });
    await commit();
    assert.deepEqual(sentIds(/bulk-archive/), ['a1', 'a2', 'a3', 'a4']);
  });

  test('archive with nothing of the account\'s in the folder takes none of the other account\'s copies', async () => {
    // A label folder's copy is deduplicated away in favour of the INBOX copy, so the thread holds
    // neither the selected message nor anything in that folder. Archive falls back to the newest
    // message, and the newest on screen is acct-b's copy. The fallback now keeps to acct's copies;
    // that it still lands outside the folder is a folder question, not pinned here.
    const onScreen = async () => ({ messages: SPREAD });
    archiveThread(SPREAD, { t, addNotification, fetchThread: onScreen, anchorId: 'label-copy', folder: 'Work', accountId: 'acct' });
    await commit();
    const archived = sentIds(/bulk-archive/);
    assert.ok(archived.length > 0, 'something is archived');
    assert.ok(!archived.includes('b3'), 'and none of it is acct-b\'s');
  });

  test('delete never sends the other account\'s copy', async () => {
    deleteThread(SPREAD, { t, addNotification, fetchThread: fetchSpread, ...fromRow });
    await commit();
    assert.deepEqual(sentIds(/bulk-delete/), ['a1', 'a2', 'a3', 'a4']);
  });

  test('move sends one account\'s copies and records the folder for that account only', async () => {
    useStore.setState({ recentFolders: [] });
    moveThread(SPREAD, 'Projects', { t, addNotification, fetchThread: fetchSpread, ...fromRow });
    await commit();
    assert.deepEqual(sentIds(/bulk-move/), ['a1', 'a2', 'a3', 'a4']);
    assert.deepEqual(useStore.getState().recentFolders, [{ accountId: 'acct', path: 'Projects' }]);
  });

  test('spam reports only the row account\'s copies', async () => {
    spamThread(SPREAD, { t, addNotification, accounts: ACCOUNTS, fetchThread: fetchSpread, ...fromRow });
    await commit();
    const spammed = requests.map(r => r.url.match(/messages\/([^/]+)\/spam/)?.[1]).filter(Boolean).sort();
    assert.deepEqual(spammed, ['a1', 'a3', 'a4']);
  });

  test('snooze takes the row account\'s newest inbox copy, not the other account\'s', async () => {
    snoozeThread(SPREAD, '2026-06-01T09:00:00.000Z', { t, addNotification, ...fromRow });
    await commit();
    const snoozes = requests.filter(r => /\/snooze$/.test(r.url));
    assert.equal(snoozes.length, 1);
    assert.match(snoozes[0].url, /messages\/a3\/snooze/);
    assert.deepEqual(snoozes[0].body.with, ['a1'], 'only this account\'s inbox copies go along');
  });

  // Drafts are told apart before the account is. The anchor can be the other account's copy
  // picked under the row, and only among every copy does it say whether the drafts are acted on.
  test('the other account\'s copy picked under the row takes the row account\'s mail and spares its draft', async () => {
    deleteThread(WITH_DRAFTS, { t, addNotification, fetchThread: fetchWithDrafts, anchorId: 'b3', accountId: 'acct' });
    moveThread(WITH_DRAFTS, 'Projects', { t, addNotification, fetchThread: fetchWithDrafts, anchorId: 'b3', accountId: 'acct' });
    await commit();
    assert.deepEqual(sentIds(/bulk-delete/), ['a1', 'a2', 'a3']);
    assert.deepEqual(sentIds(/bulk-move/), ['a1', 'a2', 'a3']);
  });

  test('the other account\'s draft picked under the row: Delete takes that draft alone, Archive and Move nothing', async () => {
    // Acting on a draft takes the conversation's drafts, never the rest of it (keepDraftsApart), and
    // a deleted draft is expunged. A draft is not a copy of anything acct holds, so acct-b's stands
    // for none of acct's mail: taking acct's drafts in its place would act on them and leave the
    // draft picked, and narrowing to acct first would take acct's whole conversation. Delete is the
    // reader discarding the draft they opened, so it takes that one, and none of acct-b's others.
    const thread = [...WITH_DRAFTS, { ...AD, id: 'bd2', account_id: 'acct-b', date: '2026-01-06T00:00:00Z' }];
    useStore.getState().setMessages(thread.map(m => ({ ...m })));
    const opts = { t, addNotification, fetchThread: async () => ({ messages: thread }), accountId: 'acct', anchorId: 'bd' };
    assert.equal(archiveThread(thread, { ...opts, folder: 'INBOX' }), false, 'archive takes nothing');
    assert.equal(moveThread(thread, 'Projects', opts), false, 'move takes nothing');
    assert.deepEqual(notifications, [], 'and neither shows a toast');
    assert.equal(deleteThread(thread, opts), true, 'delete takes the draft');
    assert.deepEqual(ids(), ['a1', 'a2', 'a3', 'ad', 'b3', 'bd2'], 'which alone leaves the list');
    await commit();
    assert.equal(requests.length, 1, 'one request in all');
    assert.deepEqual(sentIds(/bulk-delete/), ['bd'], 'and alone is deleted');
  });

  test('the other account\'s draft gone by the commit has nothing taken in its place', async () => {
    // Sent, discarded or saved again under a new id during the undo window. A re-read no longer holds
    // it, and drafts told apart without it would take acct's conversation instead.
    const gone = WITH_DRAFTS.filter(m => m.id !== 'bd');
    deleteThread(WITH_DRAFTS, { t, addNotification, fetchThread: async () => ({ messages: gone }), anchorId: 'bd', accountId: 'acct' });
    await commit();
    assert.deepEqual(sentIds(/bulk-delete/), ['bd'], 'only the draft\'s own id is sent');
  });

  test('the row account\'s own draft picked under the row takes the row account\'s drafts', async () => {
    // Only the other account's draft is set apart. acct's own is one of acct's drafts, and acting on
    // it takes them all (keepDraftsApart), each action alike.
    const thread = [...WITH_DRAFTS, { ...AD, id: 'ad2', date: '2026-01-06T00:00:00Z' }];
    const opts = { t, addNotification, fetchThread: async () => ({ messages: thread }), anchorId: 'ad', accountId: 'acct' };
    assert.equal(archiveThread(thread, opts), true, 'archive takes them');
    assert.equal(moveThread(thread, 'Projects', opts), true, 'move takes them');
    assert.equal(deleteThread(thread, opts), true, 'delete takes them');
    await commit();
    assert.deepEqual(sentIds(/bulk-archive/), ['ad', 'ad2']);
    assert.deepEqual(sentIds(/bulk-move/), ['ad', 'ad2']);
    assert.deepEqual(sentIds(/bulk-delete/), ['ad', 'ad2'], 'not acct-b\'s');
  });

  test('in the unified inbox a draft picked takes the conversation\'s drafts, whichever account\'s', async () => {
    // There is no row account there to set acct-b's draft apart from.
    const opts = { t, addNotification, fetchThread: fetchWithDrafts, anchorId: 'bd', accountId: null };
    assert.equal(archiveThread(WITH_DRAFTS, opts), true, 'archive takes them');
    assert.equal(moveThread(WITH_DRAFTS, 'Projects', opts), true, 'move takes them');
    assert.equal(deleteThread(WITH_DRAFTS, opts), true, 'delete takes them');
    await commit();
    assert.deepEqual(sentIds(/bulk-archive/), ['ad', 'bd']);
    assert.deepEqual(sentIds(/bulk-move/), ['ad', 'bd']);
    assert.deepEqual(sentIds(/bulk-delete/), ['ad', 'bd']);
  });

  test('the other account\'s message picked under the row leaves the row account\'s drafts alone, even when they are all it holds', async () => {
    // Drafts are told apart among every account's copies, where the picked message is found. Told
    // apart among acct's alone, which hold only its draft here, the pick would not be found, and
    // keepDraftsApart keeps everything rather than act on nothing: acct's draft would be expunged.
    const thread = [SPREAD.find(m => m.id === 'b3'), AD];
    assert.equal(deleteThread(thread, { t, addNotification, fetchThread: async () => ({ messages: thread }), anchorId: 'b3', accountId: 'acct' }), false);
    await commit();
    assert.deepEqual(requests, [], 'nothing is sent');
  });

  test('undo puts back only the row account\'s copies', () => {
    // The optimistic removal and its undo use the messages on screen, so those are scoped too:
    // otherwise undoing put the other account's copy into this account's list.
    for (const run of [archiveThread, deleteThread, spamThread]) run(SPREAD, { t, addNotification, accounts: ACCOUNTS, ...fromRow });
    moveThread(SPREAD, 'Projects', { t, addNotification, ...fromRow });
    notifications.forEach(n => n.onUndo());
    assert.deepEqual(ids(), ['a1', 'a2', 'a3']);
  });

  test('each runner says whether it took anything, which decides whether the pane moves on', () => {
    // The account can have copies here and still none an action takes: Snooze takes only an
    // inbox copy, and Spam spares the reader's own mail.
    const until = '2026-06-01T09:00:00.000Z';
    const filed = SPREAD.map(m => (m.account_id === 'acct' ? { ...m, folder: 'Archive' } : m));
    const own = SPREAD.map(m => (m.account_id === 'acct' ? { ...m, folder: 'Sent' } : m));
    assert.equal(snoozeThread(filed, until, { t, addNotification, ...fromRow }), false);
    assert.equal(spamThread(own, { t, addNotification, accounts: ACCOUNTS, ...fromRow }), false);
    assert.deepEqual(notifications, [], 'neither shows a toast');
    const opts = { t, addNotification, accounts: ACCOUNTS, ...fromRow };
    assert.equal(snoozeThread(SPREAD, until, opts), true);
    for (const run of [archiveThread, deleteThread, spamThread]) assert.equal(run(SPREAD, opts), true, run.name);
    assert.equal(moveThread(SPREAD, 'Projects', opts), true);
    notifications.forEach(n => n.onUndo());
  });

  test('beforeRemove runs once an action has something to take, while its messages are still listed', () => {
    // The pane opens what takes the conversation's place from there (#572): it looks the row up
    // before the row leaves the list, and must not move on when the action takes nothing.
    const until = '2026-06-01T09:00:00.000Z';
    const runs = {
      archiveThread: opts => archiveThread(SPREAD, opts),
      deleteThread: opts => deleteThread(SPREAD, opts),
      moveThread: opts => moveThread(SPREAD, 'Projects', opts),
      spamThread: opts => spamThread(SPREAD, opts),
      snoozeThread: opts => snoozeThread(SPREAD, until, opts),
    };
    for (const [name, run] of Object.entries(runs)) {
      useStore.getState().setMessages(THREAD.map(m => ({ ...m })));
      const listed = [];
      run({ t, addNotification, accounts: ACCOUNTS, ...fromRow, beforeRemove: () => listed.push(ids()) });
      assert.deepEqual(listed, [['a1', 'a2', 'a3']], `${name} calls it once, before anything leaves the list`);
    }
    const listed = [];
    const opts = { t, addNotification, accounts: ACCOUNTS, ...fromRow, beforeRemove: () => listed.push(ids()) };
    snoozeThread(SPREAD.map(m => ({ ...m, folder: 'Archive' })), until, opts);
    spamThread(SPREAD.map(m => ({ ...m, folder: 'Sent' })), opts);
    deleteThread(SPREAD, { ...opts, accountId: 'acct-c' });
    assert.deepEqual(listed, [], 'and never when it takes nothing');
    notifications.forEach(n => n.onUndo());
  });

  test('with no account, as in the unified inbox, every account\'s copies still go', async () => {
    deleteThread(SPREAD, { t, addNotification, fetchThread: fetchSpread, anchorId: 'a3' });
    await commit();
    assert.deepEqual(sentIds(/bulk-delete/), ['a1', 'a2', 'a3', 'a4', 'b3']);
  });
});

// ---------------------------------------------------------------------------
// Resolving which messages an action operates on. These suites predate the action
// runners above and guard the staleness bug documented in threadActions.js.

const row = { id: 'row', thread_id: 't1' };
const cached = [{ id: 'a', is_read: false }, { id: 'b', is_read: false }];
const fresh = [...cached, { id: 'c', is_read: false }];   // 'c' arrived after the cache was built
const fetchFresh = () => Promise.resolve({ messages: fresh });

describe('the unread that could not be cleared', () => {
  test('acts on the server truth, not the snapshot taken when the thread was opened', async () => {
    // The bug: a reply arrived after the thread was expanded, so marking the thread read sent
    // only the cached ids. The newer message stayed unread on the server while the UI rendered
    // the row as read, hiding it. The badge then showed an unread nobody could reach.
    const got = await resolveThreadMessages({ message: row, isThreadRow: true, cached, fetchThread: fetchFresh });
    assert.deepEqual(got.map(m => m.id), ['a', 'b', 'c']);
  });

  test('a stale cache is ignored by default, so no caller inherits the bug', async () => {
    let fetched = false;
    await resolveThreadMessages({
      message: row, isThreadRow: true, cached,
      fetchThread: () => { fetched = true; return Promise.resolve({ messages: fresh }); },
    });
    assert.equal(fetched, true, 'the default must reach the server');
  });

  test('destructive actions cannot silently leave the newest messages behind', async () => {
    // A thread-wide delete or move built from a stale list drops whatever arrived since.
    const got = await resolveThreadMessages({ message: row, isThreadRow: true, cached, fetchThread: fetchFresh });
    assert.ok(got.some(m => m.id === 'c'), 'the message that arrived after expansion must be included');
  });
});

describe('resolveThreadMessages: the other paths', () => {
  test('an ordinary row is its own action and never hits the network', async () => {
    let fetched = false;
    const got = await resolveThreadMessages({
      message: row, isThreadRow: false, cached,
      fetchThread: () => { fetched = true; return Promise.resolve({ messages: fresh }); },
    });
    assert.deepEqual(got, [row]);
    assert.equal(fetched, false);
  });

  test('allowCache is honoured when a caller explicitly opts in', async () => {
    let fetched = false;
    const got = await resolveThreadMessages({
      message: row, isThreadRow: true, cached, allowCache: true,
      fetchThread: () => { fetched = true; return Promise.resolve({ messages: fresh }); },
    });
    assert.deepEqual(got.map(m => m.id), ['a', 'b']);
    assert.equal(fetched, false);
  });

  test('an empty or missing cache still fetches even when caching is allowed', async () => {
    for (const c of [undefined, null, [], 'nope']) {
      const got = await resolveThreadMessages({
        message: row, isThreadRow: true, cached: c, allowCache: true, fetchThread: fetchFresh,
      });
      assert.equal(got.length, 3, `cached=${String(c)} must fall through to the server`);
    }
  });
});

describe('resolveThreadMessages: degenerate responses', () => {
  test('an empty thread response falls back to the row rather than acting on nothing', async () => {
    // Reducing a thread action to zero messages would look like a silent no-op to the user.
    for (const bad of [{ messages: [] }, {}, null, undefined]) {
      const got = await resolveThreadMessages({
        message: row, isThreadRow: true, cached, fetchThread: () => Promise.resolve(bad),
      });
      assert.deepEqual(got, [row], `response=${JSON.stringify(bad)} must fall back to the row`);
    }
  });

  test('a rejected fetch propagates, so callers can roll their optimistic update back', async () => {
    await assert.rejects(
      resolveThreadMessages({
        message: row, isThreadRow: true, cached,
        fetchThread: () => Promise.reject(new Error('offline')),
      }),
      /offline/,
    );
  });
});

describe('resolveThreadMessages: one account', () => {
  const mine = [{ id: 'a', account_id: 'acct' }, { id: 'c', account_id: 'acct' }];
  const theirs = { id: 'b', account_id: 'acct-b' };
  const fetchMixed = () => Promise.resolve({ messages: [mine[0], theirs, mine[1]] });

  test('keeps the given account\'s copies and drops another account\'s', async () => {
    const got = await resolveThreadMessages({ message: row, isThreadRow: true, fetchThread: fetchMixed, accountId: 'acct' });
    assert.deepEqual(got.map(m => m.id), ['a', 'c']);
  });

  test('falls back to the row when the thread holds none of that account\'s copies', async () => {
    const got = await resolveThreadMessages({
      message: row, isThreadRow: true, accountId: 'acct',
      fetchThread: () => Promise.resolve({ messages: [theirs] }),
    });
    assert.deepEqual(got, [row]);
  });

  test('with no account every copy comes back, which the unified inbox relies on', async () => {
    const got = await resolveThreadMessages({ message: row, isThreadRow: true, fetchThread: fetchMixed });
    assert.deepEqual(got.map(m => m.id), ['a', 'b', 'c']);
  });
});
