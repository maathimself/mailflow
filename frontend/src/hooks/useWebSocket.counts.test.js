import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
registerHooks({ load(url, context, nextLoad) {
  return url.endsWith('.json') ? { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true } : nextLoad(url, context);
} });
const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });
let socket;
class FakeSocket {
  static CLOSED = 3;
  constructor() { socket = this; this.readyState = 1; }
  close() { this.readyState = 3; }
}
globalThis.WebSocket = FakeSocket;
const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { useStore } = await import('../store/index.js');
const { api } = await import('../utils/api.js');
const { useWebSocket } = await import('./useWebSocket.js');
function App() { useWebSocket(); return null; }
const COUNTS = { byAccount: { a: 3 }, snapshots: { a: { revision: '1', observedAt: new Date().toISOString(), known: true, stale: false } } };
const send = (message) => React.act(async () => { socket.onmessage({ data: JSON.stringify(message) }); });

// Mounts the socket hook against a fresh store and counts the list refreshes it asks for. Each test
// seeds exactly the state it reads, so no case depends on what an earlier one left behind.
async function connected(state, run) {
  const root = createRoot(document.getElementById('root'));
  const original = api.getUnreadCounts;
  let refreshes = 0;
  const onRefresh = () => refreshes++;
  useStore.getState().setAccounts(state.accounts ?? [{ id: 'a', enabled: true }]);
  useStore.getState().setUnreadCounts(COUNTS);
  useStore.setState({ selectedAccountId: null, selectedFolder: 'INBOX', messages: [], folders: {}, replyDrafts: {}, ...state.store });
  api.getUnreadCounts = state.getUnreadCounts ?? (async () => COUNTS);
  window.addEventListener('mailflow:refresh', onRefresh);
  try {
    await React.act(async () => { root.render(React.createElement(App)); });
    await run(() => refreshes);
  } finally {
    window.removeEventListener('mailflow:refresh', onRefresh);
    await React.act(async () => root.unmount());
    api.getUnreadCounts = original;
  }
}

after(() => dom.window.close());

test('already-seen arrivals do not inflate badges; count events update without refreshing the message list', async () => {
  await connected({
    getUnreadCounts: async () => ({ ...COUNTS, byAccount: { a: 2 }, snapshots: { a: { ...COUNTS.snapshots.a, revision: '2' } } }),
  }, async (refreshes) => {
    await send({ type: 'exists_hint', accountId: 'a', delta: 5 });
    assert.equal(useStore.getState().unreadCounts.byAccount.a, 3);
    await send({ type: 'folder_counts', accountId: 'a' });
    assert.equal(useStore.getState().unreadCounts.byAccount.a, 2);
    assert.equal(refreshes(), 0);
  });
});

test('a Drafts change invalidates reply-draft indicators; new_messages leaves that to it', async () => {
  await connected({
    store: { selectedAccountId: 'a', replyDrafts: { selected: { exists: false } }, folders: { a: [{ path: 'ServerDrafts', special_use: '\\Drafts' }] } },
  }, async (refreshes) => {
    const revision = useStore.getState().replyDraftRevision;
    // The server says when a Drafts folder changed (drafts arrive read, so new_messages never
    // fires for most of them); the client does not guess from the folder name.
    await send({ type: 'drafts_changed', accountId: 'a' });
    assert.equal(useStore.getState().replyDraftRevision, revision + 1);
    assert.deepEqual(useStore.getState().replyDrafts, {});
    assert.equal(refreshes(), 0, 'a Drafts change invalidates indicators without reloading the visible Inbox');
    for (const folder of ['ServerDrafts', 'Archive']) {
      await send({ type: 'new_messages', accountId: 'a', folder, count: 1, messages: [{ id: `new-in-${folder}` }] });
    }
    assert.equal(useStore.getState().replyDraftRevision, revision + 1, 'new_messages leaves the indicators to drafts_changed');
  });
});

test('a star change reconciles the open Starred list', async () => {
  await connected({
    store: { selectedAccountId: 'a', selectedFolder: '\u0000starred', messages: [{ id: 'starred', is_starred: true }] },
  }, async (refreshes) => {
    await send({ type: 'message_flags', changes: [{ id: 'starred', is_starred: false }] });
    assert.equal(useStore.getState().messages[0].is_starred, false);
    assert.equal(refreshes(), 1, 'star changes reconcile the filtered list');
  });
});

test('new mail refreshes an aggregate Sent list only for the mapped Sent folder', async () => {
  await connected({
    accounts: [{ id: 'a', enabled: true }, { id: 'b', enabled: true, folder_mappings: { sent: 'Sent Items' } }],
    store: {
      selectedFolder: '\u0000role:sent',
      folders: { a: [{ path: 'Sent', special_use: '\\Sent' }], b: [{ path: 'Sent Items' }] },
    },
  }, async (refreshes) => {
    for (const [folder, delta] of [['Sent Items', 1], ['Archive', 0]]) {
      const before = refreshes();
      await send({ type: 'new_messages', accountId: 'b', folder, count: 1, messages: [{ id: folder }] });
      assert.equal(refreshes(), before + delta, `only the mapped Sent folder refreshes the aggregate list (${folder})`);
    }
    useStore.setState({ accounts: [{ id: 'a', enabled: true }, { id: 'b', enabled: true, folder_mappings: { sent: 'Archive' } }],
      folders: { a: [{ path: 'Sent', special_use: '\\Sent' }], b: [{ path: 'Archive' }] } });
    const before = refreshes();
    await send({ type: 'new_messages', accountId: 'b', folder: 'Archive', count: 1, messages: [{ id: 'new-archive' }] });
    assert.equal(refreshes(), before + 1, 'the current folder mapping still refreshes the aggregate list');
  });
});

test('new mail refreshes a picked account\'s Sent or Starred list only in scope', async () => {
  await connected({
    accounts: [{ id: 'a', enabled: true }, { id: 'b', enabled: true, folder_mappings: { sent: 'Sent Items' } }],
    store: {
      selectedAccountId: 'a', selectedFolder: '\u0000role:sent',
      folders: { a: [{ path: 'Sent', special_use: '\\Sent' }], b: [{ path: 'Sent Items' }] },
    },
  }, async (refreshes) => {
    for (const [accountId, folder, delta] of [['b', 'Sent Items', 0], ['a', 'Sent', 1], ['a', 'Archive', 0]]) {
      const before = refreshes();
      await send({ type: 'new_messages', accountId, folder, messages: [{ id: 'new' }] });
      assert.equal(refreshes(), before + delta, `${accountId}/${folder} respects the selected account and folder`);
    }
    useStore.setState({ selectedFolder: '\u0000starred' });
    for (const [accountId, delta] of [['b', 0], ['a', 1]]) {
      const before = refreshes();
      await send({ type: 'new_messages', accountId, folder: 'Archive', messages: [{ id: 'new' }] });
      assert.equal(refreshes(), before + delta, `Starred refreshes for ${accountId} only in scope`);
    }
  });
});


test('read changes outside the loaded window refresh an unread-first Inbox', async () => {
  await connected({ store: { layout: 'gmail', listSort: { 'all:INBOX': { sort: 'date', dir: 'desc', starredFirst: false, unreadFirst: true } } } }, async (refreshes) => {
    await send({ type: 'message_flags', changes: [{ id: 'outside', is_read: false }] });
    assert.equal(refreshes(), 1);
  });
});


test('unread-first refresh respects known account and folder scope', async () => {
  const order = { sort: 'date', dir: 'desc', starredFirst: false, unreadFirst: true };
  await connected({ accounts: [{ id: 'a', enabled: true }, { id: 'b', enabled: true, include_in_unified_inbox: false }],
    store: { layout: 'gmail', listSort: { 'all:INBOX': order, 'a:INBOX': order } } }, async (refreshes) => {
    await send({ type: 'message_flags', changes: [{ id: 'outside', accountId: 'b', folder: 'INBOX', is_read: true }] });
    assert.equal(refreshes(), 0, 'excluded unified account');
    await React.act(async () => { useStore.setState({ selectedAccountId: 'a' }); });
    await send({ type: 'message_flags', changes: [{ id: 'outside', accountId: 'b', folder: 'INBOX', is_read: true }] });
    await send({ type: 'message_flags', changes: [{ id: 'outside', accountId: 'a', folder: 'Archive', is_read: true }] });
    assert.equal(refreshes(), 0, 'other account and folder');
    await send({ type: 'message_flags', changes: [{ id: 'outside', accountId: 'a', folder: 'INBOX', is_read: true }] });
    assert.equal(refreshes(), 1, 'off-page Inbox row');
  });
});
