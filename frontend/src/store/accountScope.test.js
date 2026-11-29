import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
registerHooks({ load(url, context, nextLoad) {
  return url.endsWith('.json') ? { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true } : nextLoad(url, context);
} });
const store_ = new Map();
globalThis.localStorage = {
  getItem: k => (store_.has(k) ? store_.get(k) : null),
  setItem: (k, v) => store_.set(k, String(v)),
  removeItem: k => store_.delete(k),
};
const { useStore } = await import('./index.js');
const { labelToken, roleToken, STARRED_VIEW } = await import('../utils/mailboxScope.js');
globalThis.window = new EventTarget();

const LIVE = { id: 'live', enabled: true };
beforeEach(() => {
  useStore.getState().setUser({ id: 'u' });
  useStore.getState().setLocked(false);
  useStore.getState().setAccounts([LIVE, { id: 'doomed', enabled: true }]);
});
afterEach(() => { useStore.getState().setLocked(true); store_.clear(); });

test('actual store releases a selection whose account has been deleted', () => {
  const s = useStore.getState();
  s.setSelectedAccount('doomed', 'Archive');
  s.setFolders('doomed', [{ path: 'INBOX' }]);
  s.setFolders('live', [{ path: 'INBOX' }]);
  assert.equal(useStore.getState().selectedAccountId, 'doomed');

  useStore.setState({ activeCategory: 'social' });
  useStore.getState().setAccounts([LIVE]);   // the account is deleted server-side
  assert.equal(useStore.getState().activeCategory, 'primary');

  const after = useStore.getState();
  assert.equal(after.selectedAccountId, null, 'falls back to the unified inbox');
  assert.equal(after.selectedFolder, 'INBOX', 'a folder scoped to the dead account is dropped too');
  assert.deepEqual(Object.keys(after.folders), ['live'], 'stops polling folders that 404');
  assert.equal(localStorage.getItem('mailflow_selected_account'), '',
    'the fallback must survive a reload, or localStorage restores the dead id');
});

test('actual store leaves a still-valid selection untouched', () => {
  const s = useStore.getState();
  s.setSelectedAccount('doomed', 'Archive');
  useStore.getState().setAccounts([LIVE, { id: 'doomed', enabled: true }]);
  const after = useStore.getState();
  assert.equal(after.selectedAccountId, 'doomed');
  assert.equal(after.selectedFolder, 'Archive', 'an unrelated account refresh must not reset navigation');
});

test('the favicon count recovers, which is how this surfaced', () => {
  const s = useStore.getState();
  s.setSelectedAccount('doomed', 'INBOX');
  s.setUnreadCounts({ byAccount: { live: 3 }, snapshots: { live: { revision: '1', known: true, stale: false, observedAt: new Date().toISOString() } } });
  // MailApp: selectedAccountId ? (byAccount[selectedAccountId] ?? 0) : total
  const favicon = () => { const st = useStore.getState();
    return st.selectedAccountId ? (st.unreadCounts.byAccount[st.selectedAccountId] ?? 0) : st.unreadCounts.total; };
  assert.equal(favicon(), 0, 'the reported symptom: no badge despite unread mail elsewhere');
  useStore.getState().setAccounts([LIVE]);
  assert.equal(favicon(), 3, 'and it comes back once the dead selection is released');
});

test('Gmail selects its sole enabled account outside All Inboxes regardless of load order', async () => {
  globalThis.document = { documentElement: { setAttribute() {}, style: { setProperty() {} } } };
  const excluded = { ...LIVE, include_in_unified_inbox: false };
  const get = useStore.getState;
  try {
    for (const enterGmail of [
      () => get().setLayout('gmail'),
      () => get().loadPreferences(Promise.resolve({ layout: 'gmail' })),
    ]) {
      for (const accountsFirst of [true, false]) {
        useStore.setState({ layout: 'comfortable', selectedAccountId: null, selectedFolder: 'INBOX', accounts: [] });
        if (accountsFirst) get().setAccounts([excluded]);
        await enterGmail();
        if (!accountsFirst) get().setAccounts([excluded]);
        assert.equal(get().selectedAccountId, 'live', `accounts first: ${accountsFirst}`);
        assert.equal(localStorage.getItem('mailflow_selected_account'), 'live');
      }
    }
  } finally {
    delete globalThis.document;
    useStore.setState({ layout: 'comfortable' });
  }
});

test('leaving Gmail, or disabling the picked account, goes back to All Inboxes', () => {
  globalThis.document = { documentElement: { setAttribute() {}, style: { setProperty() {} } } };
  const A = { id: 'gm-a', enabled: true, include_in_unified_inbox: true };
  const B = { id: 'gm-b', enabled: true, include_in_unified_inbox: true };
  const get = useStore.getState;
  const gmail = (extra) => useStore.setState({ layout: 'gmail', accounts: [A, B], selectedAccountId: null, selectedFolder: 'INBOX', ...extra });
  try {
    gmail({ selectedFolder: labelToken('Focus') });
    get().setLayout('comfortable');
    assert.deepEqual([get().selectedAccountId, get().selectedFolder], [null, 'INBOX']);

    gmail({ selectedAccountId: 'gm-b', selectedFolder: 'Sent Items' });
    get().setAccounts([A, { ...B, enabled: false }]);
    assert.deepEqual([get().selectedAccountId, get().selectedFolder], [null, 'INBOX']);
  } finally {
    delete globalThis.document;
    useStore.setState({ layout: 'comfortable' });
  }
});

test('legacy token-shaped folder paths survive navigation and layout changes', () => {
  globalThis.document = { documentElement: { setAttribute() {}, style: { setProperty() {} } } };
  for (const folder of ['__starred__', '__role:sent__']) {
    useStore.getState().setSelectedAccount('live', folder);
    useStore.getState().setLayout('gmail');
    useStore.getState().setLayout('comfortable');
    assert.equal(useStore.getState().selectedFolder, folder);
    assert.equal(localStorage.getItem('mailflow_selected_folder'), folder);
  }
  delete globalThis.document;
});

test('restoring an unknown Gmail mailbox token opens All Inboxes', async () => {
  localStorage.setItem('mailflow_layout', 'gmail');
  localStorage.setItem('mailflow_selected_account', 'live');
  localStorage.setItem('mailflow_selected_folder', '\u0000role:important');
  globalThis.document = Object.assign(new EventTarget(), { documentElement: { setAttribute() {}, style: { setProperty() {} } } });
  try {
    const { useStore: restored } = await import('./index.js?restoreUnknownMailbox');
    assert.equal(restored.getState().selectedFolder, 'INBOX');
    assert.equal(restored.getState().selectedAccountId, null);
    assert.equal(localStorage.getItem('mailflow_selected_folder'), 'INBOX');
  } finally { delete globalThis.document; }
});

test('a live aggregate label resets only when a known account target is replaced', () => {
  const A = { id: 'a', enabled: true, include_in_unified_inbox: true };
  const B = { id: 'b', enabled: true, include_in_unified_inbox: true };
  const token = labelToken('Work');
  useStore.setState({ accounts: [A, B], folders: {}, selectedAccountId: null, selectedFolder: token });
  const get = useStore.getState;
  get().setFolders('b', [{ path: 'Work', delimiter: '.' }]);
  get().setFolders('a', [{ path: 'INBOX.Work', delimiter: '.' }]);
  assert.equal(get().selectedFolder, token, 'partial loads keep the view');
  get().setFolders('a', []);
  assert.equal(get().selectedFolder, token, 'a removed target keeps the view');
  get().setFolders('a', [{ path: 'INBOX.Work', delimiter: '.' }]);
  get().setFolders('a', [{ path: 'INBOX.Work', delimiter: '.' }, { path: 'Work', delimiter: '.' }]);
  assert.deepEqual([get().selectedAccountId, get().selectedFolder], [null, 'INBOX']);
  assert.equal(localStorage.getItem('mailflow_selected_account'), '');
  assert.equal(localStorage.getItem('mailflow_selected_folder'), 'INBOX');
});

test('only stable Gmail tokens restore on reload', async () => {
  globalThis.document = Object.assign(new EventTarget(), { documentElement: { setAttribute() {}, style: { setProperty() {} } } });
  try {
  for (const [index, layout, token, expected] of [
    [0, 'gmail', labelToken('Work'), 'INBOX'],
    [1, 'gmail', roleToken('sent'), roleToken('sent')],
    [2, 'gmail', STARRED_VIEW, STARRED_VIEW],
    [3, 'comfortable', roleToken('sent'), 'INBOX'],
    [4, 'comfortable', STARRED_VIEW, 'INBOX'],
  ]) {
    localStorage.setItem('mailflow_layout', layout);
    localStorage.setItem('mailflow_selected_account', '');
    localStorage.setItem('mailflow_selected_folder', token);
    const { useStore: restored } = await import(`./index.js?restoreToken=${index}`);
    assert.equal(restored.getState().selectedFolder, expected);
    assert.equal(restored.getState().selectedAccountId, null);
    assert.equal(localStorage.getItem('mailflow_selected_folder'), expected);
  }
  } finally { delete globalThis.document; }
});
