import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_DELEGATION_MESSAGES, closeDelegation, contactSnapshot, getDelegationSnapshot,
  startDelegation, submitDelegation, subscribeDelegation,
} from './delegation.js';
import { getGtdMetadataRefreshGeneration } from './metadataStore.js';
import { beginGtdClassification, endGtdClassification, rememberGtdRailSelection, getGtdRailSelection } from '../../utils/gtdHotkeys.js';

const t = (key, values) => (values ? `${key} ${JSON.stringify(values)}` : key);
const CASEY = { id: '11111111-1111-4111-8111-111111111111', name: 'Casey Lee', email: 'casey@example.invalid' };

function harness({ connected = true, statusError = false, reply, replyError } = {}) {
  const calls = { status: 0, delegate: [], notifications: [], removed: [], undone: [], fetches: 0, deselected: 0 };
  const state = {
    selectedMessageId: 'a',
    addNotification: n => calls.notifications.push(n),
    removeMessage: id => calls.removed.push(id),
    setSelectedMessage: () => { calls.deselected += 1; },
    scheduleGtdSectionsFetch: () => { calls.fetches += 1; },
    dismissUndoNotifications: matches => {
      const kept = calls.notifications.filter(n => typeof n.onUndo !== 'function' || !matches(n));
      calls.notifications.splice(0, calls.notifications.length, ...kept);
    },
  };
  const api = {
    carddav: { status: async () => { calls.status += 1; if (statusError) throw new Error('offline'); return { connected }; } },
    gtdUndoClassify: async token => { calls.undone.push(token); return { ok: true }; },
    gtdDelegate: async (...args) => {
      calls.delegate.push(args);
      if (replyError) throw new Error(replyError);
      return reply ?? { results: args[0].map(messageId => ({ messageId, ok: true, delegation: null, sourceRemoved: false })) };
    },
  };
  const phases = [];
  const unsubscribe = subscribeDelegation(() => phases.push({ ...getDelegationSnapshot() }));
  return { calls, phases, unsubscribe, deps: { api, store: { getState: () => state }, t } };
}

describe('contactSnapshot', () => {
  it('keeps the id, trims, and clips a name to the server limits', () => {
    assert.deepEqual(contactSnapshot({ id: CASEY.id, display_name: '  Casey Lee ', primary_email: ' casey@example.invalid ' }), CASEY);
    assert.equal(contactSnapshot({ id: CASEY.id, display_name: 'x'.repeat(300), primary_email: 'a@example.invalid' }).name.length, 255);
  });

  it('drops an email past 320 characters and treats an empty one as absent', () => {
    const long = `${'x'.repeat(320)}@example.invalid`;
    assert.deepEqual(contactSnapshot({ id: CASEY.id, display_name: 'Casey', primary_email: long }), { id: CASEY.id, name: 'Casey', email: null });
    assert.deepEqual(contactSnapshot({ id: CASEY.id, display_name: 'Casey', primary_email: '   ' }), { id: CASEY.id, name: 'Casey', email: null });
  });

  it('is null when neither a name nor an email is left, or there is no id', () => {
    assert.equal(contactSnapshot({ id: CASEY.id, display_name: ' ', primary_email: '' }), null);
    assert.equal(contactSnapshot({ id: CASEY.id, display_name: null, primary_email: `${'x'.repeat(330)}@example.invalid` }), null);
    assert.equal(contactSnapshot({ display_name: 'Casey' }), null);
    assert.equal(contactSnapshot(null), null);
  });
});

describe('startDelegation', () => {
  beforeEach(() => { closeDelegation(); mock.method(console, 'error', () => {}); });
  afterEach(() => mock.restoreAll());

  it('refuses more than 100 messages with a notification, no request and nothing open', async () => {
    const h = harness();
    await startDelegation(Array.from({ length: MAX_DELEGATION_MESSAGES + 1 }, (_, i) => `m${i}`), h.deps);
    assert.equal(h.calls.notifications.length, 1);
    assert.equal(h.calls.notifications[0].type, 'error');
    assert.match(h.calls.notifications[0].title, /gtd\.delegate\.tooMany .*100/);
    assert.deepEqual(h.calls.delegate, []);
    assert.equal(h.calls.status, 0);
    assert.equal(getDelegationSnapshot().phase, 'closed');
    h.unsubscribe();
  });

  it('refuses a second start while the first is still asking whether CardDAV is connected', async () => {
    const h = harness();
    let release;
    const pending = new Promise(resolve => { release = () => resolve({ connected: true }); });
    h.deps.api.carddav.status = () => pending;
    const first = startDelegation(['a'], h.deps);
    const second = startDelegation(['b'], h.deps);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual([...getDelegationSnapshot().ids], ['a']);
    release();
    await Promise.all([first, second]);
    assert.equal(getDelegationSnapshot().phase, 'picker');
    assert.deepEqual([...getDelegationSnapshot().ids], ['a']);
    h.unsubscribe();
  });

  it('collapses duplicates, drops empty ids, and does nothing for none', async () => {
    const h = harness();
    await startDelegation(['a', 'b', 'a', null], h.deps);
    assert.deepEqual([...getDelegationSnapshot().ids], ['a', 'b']);
    assert.ok(Object.isFrozen(getDelegationSnapshot().ids));
    closeDelegation();
    await startDelegation([], h.deps);
    assert.equal(h.calls.status, 1);
    h.unsubscribe();
  });

  it('opens the picker without a request when CardDAV is connected', async () => {
    const h = harness({ connected: true });
    await startDelegation(['a'], h.deps);
    assert.equal(getDelegationSnapshot().phase, 'picker');
    assert.equal(getDelegationSnapshot().busy, false);
    assert.deepEqual(h.calls.delegate, []);
    h.unsubscribe();
  });

  it('opens the picker when the status call throws, so its own load shows the error', async () => {
    const h = harness({ statusError: true });
    await startDelegation(['a'], h.deps);
    assert.equal(getDelegationSnapshot().phase, 'picker');
    assert.deepEqual(h.calls.delegate, []);
    h.unsubscribe();
  });

  it('delegates to nobody at once without CardDAV, and the picker never shows', async () => {
    const h = harness({ connected: false });
    await startDelegation(['a', 'b'], h.deps);
    assert.deepEqual(h.calls.delegate, [[['a', 'b'], null]]);
    assert.ok(h.phases.length > 0);
    assert.ok(h.phases.every(snapshot => snapshot.phase !== 'picker'), 'no snapshot opens the dialog');
    assert.ok(h.phases.some(snapshot => snapshot.busy), 'but the request is marked running');
    assert.equal(getDelegationSnapshot().phase, 'closed');
    assert.equal(h.calls.notifications[0].title, 'gtd.delegate.success');
    h.unsubscribe();
  });
});

describe('submitDelegation', () => {
  beforeEach(() => { closeDelegation(); mock.method(console, 'error', () => {}); });
  afterEach(() => mock.restoreAll());

  async function open(h, ids = ['a']) {
    await startDelegation(ids, h.deps);
    assert.equal(getDelegationSnapshot().phase, 'picker');
  }

  it('sends the snapshot of the chosen contact for the frozen ids and closes', async () => {
    const h = harness();
    await open(h, ['a', 'b']);
    await submitDelegation(CASEY, h.deps);
    assert.deepEqual(h.calls.delegate, [[['a', 'b'], CASEY]]);
    assert.equal(getDelegationSnapshot().phase, 'closed');
    assert.equal(getDelegationSnapshot().busy, false);
    h.unsubscribe();
  });

  it('refreshes metadata and sections once for the whole batch', async () => {
    const h = harness();
    await open(h, ['a', 'b', 'c']);
    const before = getGtdMetadataRefreshGeneration();
    await submitDelegation(null, h.deps);
    assert.equal(getGtdMetadataRefreshGeneration(), before + 1);
    assert.equal(h.calls.fetches, 1);
    h.unsubscribe();
  });

  it('reports success, partial and failed from the per-message results, with no Undo', async () => {
    for (const [oks, title, type] of [
      [[true, true], 'gtd.delegate.success', undefined],
      [[true, false], 'gtd.delegate.partial {"done":1,"total":2}', undefined],
      [[false, false], 'gtd.delegate.failed', 'error'],
    ]) {
      const h = harness({ reply: { results: oks.map((ok, i) => (ok ? { messageId: `m${i}`, ok, delegation: null } : { messageId: `m${i}`, ok, error: 'failed' })) } });
      await open(h, ['m0', 'm1']);
      await submitDelegation(CASEY, h.deps);
      assert.equal(h.calls.notifications.length, 1);
      const [notification] = h.calls.notifications;
      assert.equal(notification.title, title);
      assert.equal(notification.type, type);
      assert.equal(notification.pluginId, 'gtd');
      assert.equal(notification.onUndo, undefined);
      h.unsubscribe();
      closeDelegation();
    }
  });

  it('takes a delegated message whose source was removed out of the list and the selection', async () => {
    rememberGtdRailSelection({ id: 'a', message_id: '<a@example.invalid>' }, 'todo');
    const h = harness({ reply: { results: [
      { messageId: 'a', ok: true, delegation: null, sourceRemoved: true },
      { messageId: 'b', ok: true, delegation: null, sourceRemoved: false },
      { messageId: 'c', ok: false, error: 'failed', sourceRemoved: true },
    ] } });
    await open(h, ['a', 'b', 'c']);
    await submitDelegation(null, h.deps);
    assert.deepEqual(h.calls.removed, ['a']);
    assert.equal(h.calls.deselected, 1, 'a is the selected message');
    assert.equal(getGtdRailSelection(), null);
    h.unsubscribe();
  });

  it('returns to the picker with the error when the request throws', async () => {
    const h = harness({ replyError: 'Network down' });
    await open(h);
    await submitDelegation(CASEY, h.deps);
    const snapshot = getDelegationSnapshot();
    assert.equal(snapshot.phase, 'picker');
    assert.equal(snapshot.busy, false);
    assert.equal(snapshot.error, 'Network down');
    assert.equal(h.calls.notifications[0].type, 'error');
    // A retry sends again and clears the error on success.
    h.deps.api.gtdDelegate = async ids => ({ results: ids.map(messageId => ({ messageId, ok: true })) });
    await submitDelegation(CASEY, h.deps);
    assert.equal(getDelegationSnapshot().phase, 'closed');
    h.unsubscribe();
  });

  it('refreshes metadata and sections when the request throws, since the write may have landed', async () => {
    const h = harness({ replyError: 'Network down' });
    await open(h);
    const before = getGtdMetadataRefreshGeneration();
    await submitDelegation(CASEY, h.deps);
    assert.equal(getGtdMetadataRefreshGeneration(), before + 1);
    assert.equal(h.calls.fetches, 1);
    h.unsubscribe();
  });

  it('ends an earlier GTD Undo for the delegated message, and leaves others', async () => {
    const h = harness();
    await open(h, ['a', 'b']);
    const undo = (id, gtdUndoScope, pluginId = 'gtd') => ({ pluginId, title: `undo ${id}`, onUndo() {}, gtdUndoScope });
    h.deps.store.getState().addNotification(undo('a', { messageId: 'a' }));
    h.deps.store.getState().addNotification(undo('c', { messageId: 'c' }));
    h.deps.store.getState().addNotification(undo('other', { messageId: 'a' }, 'other'));
    await submitDelegation(CASEY, h.deps);
    assert.deepEqual(h.calls.notifications.map(n => n.title), ['undo c', 'undo other', 'gtd.delegate.success']);
    h.unsubscribe();
  });

  it('offers Undo for the results that carry a token, and none when no result does', async () => {
    const h = harness({ reply: { results: [
      { messageId: 'a', ok: true, accountId: 'acc', threadKey: 't-a', undoToken: { messageId: 'a', state: 'delegated' } },
      { messageId: 'b', ok: true, accountId: 'acc', threadKey: 't-b', undoToken: { messageId: 'b', state: 'delegated' } },
      { messageId: 'c', ok: false, error: 'failed' },
    ] } });
    await open(h, ['a', 'b', 'c']);
    await submitDelegation(CASEY, h.deps);
    assert.equal(h.calls.notifications.length, 1, 'the Undo toast outlives the dismissal of older ones');
    const [notification] = h.calls.notifications;
    assert.deepEqual(notification.gtdUndoScopes, [
      { messageId: 'a', accountId: 'acc', threadKey: 't-a' }, { messageId: 'b', accountId: 'acc', threadKey: 't-b' },
    ]);
    const before = h.calls.fetches;
    assert.equal(await notification.onUndo(), true);
    assert.deepEqual(h.calls.undone, [{ messageId: 'b', state: 'delegated' }, { messageId: 'a', state: 'delegated' }]);
    assert.equal(h.calls.fetches, before + 1);
    assert.equal(await notification.onUndo(), false, 'one shot');
    assert.equal(h.calls.undone.length, 2);
    h.unsubscribe();
    closeDelegation();

    const mixed = harness({ reply: { results: [
      { messageId: 'a', ok: true, undoToken: { messageId: 'a', state: 'delegated' } },
      { messageId: 'b', ok: true, undoToken: null },
    ] } });
    await open(mixed, ['a', 'b']);
    await submitDelegation(CASEY, mixed.deps);
    assert.equal(mixed.calls.notifications[0].onUndo, undefined, 'a token for only some would revert part of what the toast reports');
    mixed.unsubscribe();
    closeDelegation();

    const failedMember = harness({ reply: { results: [
      { messageId: 'a', ok: true, undoToken: { messageId: 'a', state: 'delegated' } },
      { messageId: 'b', ok: false, error: 'failed' },
    ] } });
    await open(failedMember, ['a', 'b']);
    await submitDelegation(CASEY, failedMember.deps);
    assert.equal(typeof failedMember.calls.notifications[0].onUndo, 'function', 'a failed member has nothing to undo');
    failedMember.unsubscribe();
    closeDelegation();

    const none = harness({ reply: { results: [{ messageId: 'a', ok: true, undoToken: null }, { messageId: 'b', ok: false, error: 'failed' }] } });
    await open(none, ['a', 'b']);
    await submitDelegation(CASEY, none.deps);
    assert.equal(none.calls.notifications[0].onUndo, undefined);
    assert.equal(none.calls.notifications[0].gtdUndoScopes, undefined);
    none.unsubscribe();
  });

  it('ends an older Undo held for another copy of the same thread, by account and thread key', async () => {
    const h = harness({ reply: { results: [{
      messageId: 'c', ok: true, accountId: 'acc', threadKey: 'thread-1', undoToken: { messageId: 'c', state: 'delegated' },
    }] } });
    await open(h, ['c']);
    h.deps.store.getState().addNotification({
      pluginId: 'gtd', title: 'older', onUndo() {}, gtdUndoScope: { messageId: 'a', accountId: 'acc', threadKey: 'thread-1' },
    });
    await submitDelegation(CASEY, h.deps);
    assert.deepEqual(h.calls.notifications.map(n => n.title), ['gtd.delegate.success']);
    assert.deepEqual(h.calls.notifications[0].gtdUndoScopes, [{ messageId: 'c', accountId: 'acc', threadKey: 'thread-1' }]);
    h.unsubscribe();
  });

  it('closes quietly when a request without the dialog throws', async () => {
    const h = harness({ connected: false, replyError: 'Network down' });
    await startDelegation(['a'], h.deps);
    assert.equal(getDelegationSnapshot().phase, 'closed');
    assert.equal(getDelegationSnapshot().busy, false);
    assert.equal(h.calls.notifications.length, 1);
    assert.equal(h.calls.notifications[0].type, 'error');
    h.unsubscribe();
  });

  it('sends nothing and closes when every message is already being classified', async () => {
    const h = harness();
    await open(h, ['a', 'b']);
    assert.ok(beginGtdClassification('a') && beginGtdClassification('b'));
    try {
      await submitDelegation(CASEY, h.deps);
      assert.deepEqual(h.calls.delegate, []);
      assert.equal(getDelegationSnapshot().phase, 'closed');
      assert.deepEqual(h.calls.notifications.map(n => [n.type, n.title]), [['error', 'gtd.delegate.failed']]);
    } finally { endGtdClassification('a'); endGtdClassification('b'); }
    h.unsubscribe();
  });

  it('skips a message in flight, and holds the others until the request ends', async () => {
    const h = harness();
    await open(h, ['a', 'b']);
    assert.ok(beginGtdClassification('a'));
    let during;
    const sent = [];
    h.deps.api.gtdDelegate = async ids => {
      sent.push(ids);
      during = beginGtdClassification('b');
      return { results: ids.map(messageId => ({ messageId, ok: true })) };
    };
    try {
      await submitDelegation(CASEY, h.deps);
      assert.deepEqual(sent, [['b']], 'a is skipped');
      assert.deepEqual(h.calls.notifications.map(n => n.title), ['gtd.delegate.partial {"done":1,"total":2}']);
      assert.equal(during, false, 'b is held while its request runs');
      assert.equal(beginGtdClassification('b'), true, 'and released afterwards');
      endGtdClassification('b');
    } finally { endGtdClassification('a'); }
    h.unsubscribe();
  });
});
