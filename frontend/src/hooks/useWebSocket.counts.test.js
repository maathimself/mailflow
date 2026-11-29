import { test } from 'node:test';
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
test('already-seen arrivals do not inflate badges; count events update without refreshing the message list', async () => {
  const root = createRoot(document.getElementById('root'));
  const counts = { byAccount: { a: 3 }, snapshots: { a: { revision: '1', observedAt: new Date().toISOString(), known: true, stale: false } } };
  useStore.getState().setAccounts([{ id: 'a', enabled: true }]);
  useStore.getState().setUnreadCounts(counts);
  const original = api.getUnreadCounts;
  api.getUnreadCounts = async () => ({ ...counts, byAccount: { a: 2 }, snapshots: { a: { ...counts.snapshots.a, revision: '2' } } });
  let listRefreshes = 0;
  window.addEventListener('mailflow:refresh', () => listRefreshes++);
  try {
    await React.act(async () => { root.render(React.createElement(App)); });
    await React.act(async () => { socket.onmessage({ data: JSON.stringify({ type: 'exists_hint', accountId: 'a', delta: 5 }) }); });
    assert.equal(useStore.getState().unreadCounts.byAccount.a,3);
    await React.act(async () => { socket.onmessage({ data: JSON.stringify({ type: 'folder_counts', accountId: 'a' }) }); });
    assert.equal(useStore.getState().unreadCounts.byAccount.a,2);
    assert.equal(listRefreshes,0);
    useStore.setState({ selectedAccountId: 'a', selectedFolder: 'INBOX', replyDrafts: { selected: { exists: false } },
      folders: { a: [{ path: 'ServerDrafts', special_use: '\\Drafts' }] } });
    const revision = useStore.getState().replyDraftRevision;
    // The server says when a Drafts folder changed (drafts arrive read, so new_messages never
    // fires for most of them); the client does not guess from the folder name.
    await React.act(async () => socket.onmessage({ data: JSON.stringify({ type: 'drafts_changed', accountId: 'a' }) }));
    assert.equal(useStore.getState().replyDraftRevision, revision + 1);
    assert.deepEqual(useStore.getState().replyDrafts, {});
    assert.equal(listRefreshes, 0, 'a Drafts change invalidates indicators without reloading the visible Inbox');
    for (const folder of ['ServerDrafts', 'Archive']) {
      await React.act(async () => socket.onmessage({ data: JSON.stringify({ type: 'new_messages', accountId: 'a',
        folder, count: 1, messages: [{ id: `new-in-${folder}` }] }) }));
    }
    assert.equal(useStore.getState().replyDraftRevision, revision + 1, 'new_messages leaves the indicators to drafts_changed');
    const previousRefreshes = listRefreshes;
    useStore.setState({ selectedFolder: '\u0000starred', messages: [{ id: 'starred', is_starred: true }] });
    await React.act(async () => socket.onmessage({ data: JSON.stringify({ type: 'message_flags', changes: [{ id: 'starred', is_starred: false }] }) }));
    assert.equal(useStore.getState().messages[0].is_starred, false);
    assert.equal(listRefreshes, previousRefreshes + 1, 'star changes reconcile the filtered list');

    useStore.getState().setAccounts([
      { id: 'a', enabled: true },
      { id: 'b', enabled: true, folder_mappings: { sent: 'Sent Items' } },
    ]);
    useStore.setState({
      selectedAccountId: null,
      selectedFolder: '\u0000role:sent',
      folders: { a: [{ path: 'Sent', special_use: '\\Sent' }], b: [{ path: 'Sent Items' }] },
    });
    for (const [folder, delta] of [['Sent Items', 1], ['Archive', 0]]) {
      const before = listRefreshes;
      await React.act(async () => socket.onmessage({ data: JSON.stringify({
        type: 'new_messages', accountId: 'b', folder, count: 1, messages: [{ id: folder }],
      }) }));
      assert.equal(listRefreshes, before + delta, `only the mapped Sent folder refreshes the aggregate list (${folder})`);
    }

    useStore.setState({ selectedAccountId: 'a', selectedFolder: '\u0000role:sent' });
    for (const [accountId, folder, delta] of [['b', 'Sent Items', 0], ['a', 'Sent', 1], ['a', 'Archive', 0]]) {
      const before = listRefreshes;
      await React.act(async () => socket.onmessage({ data: JSON.stringify({
        type: 'new_messages', accountId, folder, messages: [{ id: 'new' }],
      }) }));
      assert.equal(listRefreshes, before + delta, `${accountId}/${folder} respects the selected account and folder`);
    }
    useStore.setState({ selectedFolder: '\u0000starred' });
    for (const [accountId, delta] of [['b', 0], ['a', 1]]) {
      const before = listRefreshes;
      await React.act(async () => socket.onmessage({ data: JSON.stringify({
        type: 'new_messages', accountId, folder: 'Archive', messages: [{ id: 'new' }],
      }) }));
      assert.equal(listRefreshes, before + delta, `Starred refreshes for ${accountId} only in scope`);
    }

  } finally {
    await React.act(async () => root.unmount());
    api.getUnreadCounts = original;
    dom.window.close();
  }
});
