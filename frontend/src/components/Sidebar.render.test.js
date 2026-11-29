// Render test for the sidebar's folder unread badges (#536).
//
// A collapsed folder showed only its own count, so new mail in its subfolders was invisible
// until it was expanded. The harness mirrors MessageList.render.test.js: node --test cannot
// parse JSX, so the loader hook transforms .jsx with sucrase, and react-i18next is stubbed.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('react-i18next/dist/es/index.js') || url.endsWith('/react-i18next')) {
      return { format: 'module', shortCircuit: true, source: [
        'export const useTranslation = () => ({ t: (k, d) => (typeof d === "string" ? d : d?.defaultValue ?? k), i18n: { language: "en", changeLanguage: () => {} } });',
        'export const initReactI18next = { type: "3rdParty", init: () => {} };',
        'export const Trans = ({ children }) => children ?? null;',
        'export const I18nextProvider = ({ children }) => children ?? null;',
        'export default { useTranslation, initReactI18next };',
      ].join('\n') };
    }
    if (url.endsWith('.json')) {
      return { format: 'module', shortCircuit: true, source: `export default ${readFileSync(new URL(url), 'utf8')}` };
    }
    const shimViteEnv = (code) => code.replaceAll('import.meta.env', 'globalThis.__VITE_ENV__');
    if (url.endsWith('.jsx')) {
      const code = readFileSync(new URL(url), 'utf8');
      const out = transform(code, { transforms: ['jsx'], jsxRuntime: 'automatic', filePath: url });
      return { format: 'module', shortCircuit: true, source: shimViteEnv(out.code) };
    }
    if (url.startsWith('file:') && url.endsWith('.js')) {
      const code = readFileSync(new URL(url), 'utf8');
      if (code.includes('import.meta.env')) {
        return { format: 'module', shortCircuit: true, source: shimViteEnv(code) };
      }
    }
    return nextLoad(url, context);
  },
});

const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid', pretendToBeVisual: true });
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document,
  localStorage: dom.window.localStorage, CustomEvent: dom.window.CustomEvent,
  Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
  getComputedStyle: dom.window.getComputedStyle,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
dom.window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globalThis.matchMedia = dom.window.matchMedia;
dom.window.Element.prototype.scrollIntoView = () => {};
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };
globalThis.fetch = async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}), text: async () => '{}' });

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { useStore } = await import('../store/index.js');
const Sidebar = (await import('./Sidebar.jsx')).default;
const { labelToken, roleToken } = await import('../utils/mailboxScope.js');

const ACCOUNT = { id: 'acct-1', email_address: 'a@example.com', name: 'A', color: '#6366f1', enabled: true, include_in_unified_inbox: true };
// The issue's example: Investments holds no mail itself, its subfolders hold three unread.
const FOLDERS = [
  { path: 'INBOX', name: 'INBOX', unread_count: 0 },
  { path: 'Investments', name: 'Investments', no_select: true },
  { path: 'Investments/SubfolderA', name: 'SubfolderA', unread_count: 1 },
  { path: 'Investments/SubfolderB', name: 'SubfolderB', unread_count: 0 },
  { path: 'Investments/SubfolderC', name: 'SubfolderC', unread_count: 2 },
  { path: 'Banking', name: 'Banking', unread_count: 1 },
  { path: 'Banking/Cards', name: 'Cards', unread_count: 4 },
  { path: 'Banking/Muted', name: 'Muted', unread_count: 7 },
];

let root;
async function mount({ collapsed = [], hidden = [], state = {} }) {
  if (root) await React.act(async () => root.unmount());
  useStore.setState({
    accounts: [ACCOUNT], accountsReady: true,
    folders: { 'acct-1': FOLDERS },
    selectedAccountId: 'acct-1', selectedFolder: 'INBOX',
    expandedAccounts: { 'acct-1': true },
    collapsedFolders: collapsed.map(p => `acct-1:${p}`),
    hiddenFolders: hidden.length ? { 'acct-1': hidden } : {},
    scheduledCount: 0, scheduledAttention: 0,
    ...state,
  });
  await React.act(async () => {
    root = createRoot(dom.window.document.getElementById('root'));
    root.render(React.createElement(Sidebar));
  });
}

// The badge text on a folder's row, found by the row's label; null when the row has no badge.
function badgeOf(name) {
  const label = [...dom.window.document.querySelectorAll('span')].find(s => s.textContent === name);
  assert.ok(label, `expected a row for ${name}`);
  const badge = label.nextElementSibling;
  return badge && badge.tagName === 'SPAN' ? badge.textContent : null;
}

describe('Sidebar — collapsed folders show their subfolders\' unread mail (#536)', () => {
  test('a collapsed container folder shows the total of its subfolders', async () => {
    await mount({ collapsed: ['Investments'] });
    assert.equal(badgeOf('Investments'), '3');
  });

  test('expanded, the parent shows only its own count and each subfolder its own', async () => {
    await mount({ collapsed: [] });
    assert.equal(badgeOf('Investments'), null);
    assert.equal(badgeOf('SubfolderA'), '1');
    assert.equal(badgeOf('SubfolderC'), '2');
    assert.equal(badgeOf('Banking'), '1');
  });

  test('a collapsed folder with mail of its own adds it, and hidden subfolders stay out', async () => {
    await mount({ collapsed: ['Banking'], hidden: ['Banking/Muted'] });
    assert.equal(badgeOf('Banking'), '5');
  });
});

// The Scheduled entry (#543, design 5.2): shown while anything is scheduled or needs attention, and
// while the view is open; the badge is the pending count, a red dot says some need attention.
describe('Sidebar: the Scheduled entry', () => {
  const entry = () => [...dom.window.document.querySelectorAll('[data-mailbox-row]')]
    .find(el => el.textContent.startsWith('sidebar.scheduled'));

  test('hidden with nothing scheduled', async () => {
    await mount({});
    assert.equal(entry(), undefined);
  });

  test('shown with its pending count, and it opens the view with no account selected', async () => {
    await mount({ state: { scheduledCount: 3 } });
    assert.ok(entry());
    assert.equal(entry().textContent, 'sidebar.scheduled3');
    assert.equal(entry().querySelector('[data-nav-alert]'), null);
    await React.act(async () => { entry().click(); });
    assert.equal(useStore.getState().selectedAccountId, null);
    assert.equal(useStore.getState().selectedFolder, '__scheduled__');
  });

  test('a red dot and its name say that some need attention', async () => {
    await mount({ state: { scheduledCount: 0, scheduledAttention: 2 } });
    assert.ok(entry().querySelector('[data-nav-alert]'));
    assert.equal(entry().getAttribute('aria-label'), 'sidebar.scheduled, sidebar.scheduledAttention');
  });

  test('its name carries the pending count the badge shows, and the attention count', async () => {
    await mount({ state: { scheduledCount: 1, scheduledAttention: 3 } });
    assert.equal(entry().getAttribute('aria-label'), 'sidebar.scheduled, sidebar.scheduledPending, sidebar.scheduledAttention');
    await mount({ state: { scheduledCount: 1, scheduledAttention: 0 } });
    assert.equal(entry().getAttribute('aria-label'), 'sidebar.scheduled, sidebar.scheduledPending');
  });

  test('stays while the view is open, and is the active row, not All Inboxes', async () => {
    await mount({ state: { selectedAccountId: null, selectedFolder: '__scheduled__' } });
    assert.ok(entry());
    assert.ok(entry().className.includes('nav-item-active'));
  });
});

// #694: hiding a folder and then deleting it at the provider left the "hidden folders" toggle in
// the sidebar for good, and clicking it revealed nothing. The toggle counts only hidden folders
// that still exist.
describe('Sidebar: the hidden folders toggle (#694)', () => {
  const toggle = () => [...dom.window.document.querySelectorAll('button')]
    .find(b => b.textContent === 'sidebar.hiddenFolders' || b.textContent === 'sidebar.hideHidden');
  const row = name => [...dom.window.document.querySelectorAll('span')].find(s => s.textContent === name);

  test('no toggle when the only hidden folder is gone from the account', async () => {
    await mount({ hidden: ['Deleted at provider'] });
    assert.equal(Boolean(toggle()), false, 'no hidden-folders toggle');
  });

  test('with one hidden folder gone and one still there, the toggle reveals the one that exists', async () => {
    await mount({ hidden: ['Deleted at provider', 'Banking'] });
    assert.equal(Boolean(toggle()), true, 'hidden-folders toggle shown');
    assert.equal(Boolean(row('Banking')), false, 'Banking row is hidden');
    await React.act(async () => { toggle().click(); });
    assert.equal(Boolean(row('Banking')), true, 'Banking row revealed');
    assert.equal(toggle().textContent, 'sidebar.hideHidden');
  });

  test('a folder back at its hidden path is hidden again, with the toggle', async () => {
    await mount({ hidden: ['Banking'] });
    assert.equal(Boolean(toggle()), true, 'hidden-folders toggle shown');
    assert.equal(Boolean(row('Banking')), false, 'Banking row is hidden');
  });

  test('the stale path is kept in the preferences, not wiped by rendering', async () => {
    await mount({ hidden: ['Deleted at provider', 'Banking'] });
    assert.deepEqual(useStore.getState().hiddenFolders['acct-1'], ['Deleted at provider', 'Banking']);
  });
});

// #695: every account started at sort_order 0, and Move up / Move down saved only the two accounts
// it swapped, so with three or more the others reshuffled on the next load. The move now saves the
// whole order.
describe('Sidebar: moving an account saves the whole order', () => {
  const accounts = ['A', 'B', 'C', 'D'].map(name => ({ ...ACCOUNT, id: `acct-${name}`, name, email_address: `${name.toLowerCase()}@example.com` }));

  test('Move up sends every account, in the new order', async () => {
    const calls = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null });
      return realFetch(url, init);
    };
    try {
      await mount({ state: { accounts, folders: {}, expandedAccounts: {} } });
      const row = [...dom.window.document.querySelectorAll('*')].find(el => el.textContent === 'B' && !el.children.length);
      assert.ok(row, 'expected the row of account B');
      await React.act(async () => {
        row.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 }));
      });
      const moveUp = [...dom.window.document.querySelectorAll('div')].filter(el => el.textContent === 'sidebar.accountMenu.moveUp').pop();
      assert.ok(moveUp, 'expected Move up in the account menu');
      await React.act(async () => { moveUp.click(); });
      const saved = calls.filter(c => c.url.includes('/accounts/'));
      assert.deepEqual(saved.map(c => [c.method, c.url.replace(/^.*\/api/, '/api')]), [['PATCH', '/api/accounts/order']]);
      assert.deepEqual(saved[0].body, { ids: ['acct-B', 'acct-A', 'acct-C', 'acct-D'] });
      assert.deepEqual(useStore.getState().accounts.map(a => a.name), ['B', 'A', 'C', 'D']);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

// #643: Drafts shows how many drafts it holds (MailFlow saves them read, so an unread badge never
// showed), outlined so it doesn't read as unread mail. Other folders keep their unread count.
describe('Sidebar: the Drafts total', () => {
  const withDrafts = (drafts) => ({ folders: { 'acct-1': [...FOLDERS, { path: 'Drafts', name: 'Drafts', special_use: '\\Drafts', ...drafts }] } });
  const draftsBadge = () => {
    // The row is labeled with the role name or the folder's own name, whichever the sidebar shows.
    const label = [...dom.window.document.querySelectorAll('span')]
      .find(s => ['folders.drafts', 'Drafts', 'Entwürfe'].includes(s.textContent));
    assert.ok(label, 'expected the Drafts row');
    const badge = label.nextElementSibling;
    return badge && badge.tagName === 'SPAN' ? badge : null;
  };

  test('shows the server total, not unread, and says what it is', async () => {
    await mount({ state: withDrafts({ total_count: 3, unread_count: 0 }) });
    const badge = draftsBadge();
    assert.equal(badge?.textContent, '3');
    assert.equal(badge.getAttribute('title'), 'sidebar.draftsTotal');
    assert.match(badge.getAttribute('style'), /border: 1px solid/);
    assert.equal(badgeOf('Banking'), '1', 'other folders still show unread');
  });

  test('no badge for an empty Drafts folder, or before its count is known', async () => {
    await mount({ state: withDrafts({ total_count: 0, unread_count: 0 }) });
    assert.equal(draftsBadge(), null);
    await mount({ state: withDrafts({ total_count: null, unread_count: null, counts_known: false }) });
    assert.equal(draftsBadge(), null);
  });

  test('a Drafts folder found by the account\'s mapping counts the same way', async () => {
    await mount({ state: {
      accounts: [{ ...ACCOUNT, folder_mappings: { drafts: 'Entwürfe' } }],
      folders: { 'acct-1': [...FOLDERS, { path: 'Entwürfe', name: 'Entwürfe', total_count: 2, unread_count: 1 }] },
    } });
    assert.equal(draftsBadge()?.textContent, '2');
  });
});

// Both ways out of the sidebar run the store's signOut, as the lock screen does, so the rule that
// clears the lock only once the server confirmed the sign-out lives in one place.
describe('Sidebar: Sign out', () => {
  // The deepest element showing exactly this text.
  const byText = (text) => [...dom.window.document.querySelectorAll('*')].filter(el => el.textContent === text).pop();

  async function signOutCalls() {
    const signOut = useStore.getState().signOut;
    let calls = 0;
    try {
      await mount({ state: { user: { id: 'u1', username: 'alice' }, signOut: async () => { calls++; } } });
      await React.act(async () => { byText('alice').click(); });
      const item = byText('sidebar.signOut');
      assert.ok(item, 'expected Sign out');
      await React.act(async () => { item.click(); });
      return calls;
    } finally {
      await React.act(async () => { useStore.setState({ signOut }); });
    }
  }

  test('from the user menu', async () => {
    assert.equal(await signOutCalls(), 1);
  });

  test('from the account section on a phone', async () => {
    const width = dom.window.innerWidth;
    dom.window.innerWidth = 500;
    try {
      assert.equal(await signOutCalls(), 1);
    } finally {
      dom.window.innerWidth = width;
    }
  });
});

// #785: the server moves a message by folder path within its own account, so mail dropped on a
// folder of another account went to the same-named folder of its own account, or failed. Only
// mail from the folder's own account moves now; the rest stays, and the user is told why.
describe('Sidebar: dropping mail on a folder of another account (#785)', () => {
  const accounts = ['A', 'B'].map(name => ({ ...ACCOUNT, id: `acct-${name}`, name, email_address: `${name.toLowerCase()}@example.com` }));
  const projectFolders = [{ path: 'INBOX', name: 'INBOX' }, { path: 'Projects', name: 'Projects' }];
  const fromA = { id: 'msg-a', account_id: 'acct-A', folder: 'INBOX', is_read: true, subject: 'From A' };
  const fromB = { id: 'msg-b', account_id: 'acct-B', folder: 'INBOX', is_read: true, subject: 'From B' };

  let fetches;
  let realFetch;
  async function mountTwoAccounts() {
    realFetch = globalThis.fetch;
    fetches = [];
    globalThis.fetch = async (url, init) => { fetches.push(String(url)); return realFetch(url, init); };
    await mount({ state: {
      accounts,
      folders: { 'acct-A': projectFolders, 'acct-B': projectFolders },
      expandedAccounts: { 'acct-A': true, 'acct-B': true },
      selectedAccountId: null, selectedFolder: 'INBOX',
      messages: [fromA, fromB], searchResults: [], notifications: [],
    } });
  }

  // The Projects row in the given account's tree: the first one after that account's address.
  function projectsOf(email) {
    const doc = dom.window.document;
    const header = [...doc.querySelectorAll('*')].find(el => el.textContent === email && !el.children.length);
    assert.ok(header, `expected the header of ${email}`);
    const row = [...doc.querySelectorAll('span')]
      .find(s => s.textContent === 'Projects' && header.compareDocumentPosition(s) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
    assert.ok(row, `expected Projects under ${email}`);
    return row;
  }

  async function drop(target, payload) {
    const data = { 'application/x-mailflow-message': JSON.stringify(payload) };
    const event = new dom.window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { types: Object.keys(data), getData: type => data[type] ?? '' } });
    await React.act(async () => { target.dispatchEvent(event); });
  }

  const listed = () => useStore.getState().messages.map(m => m.id);
  const notices = () => useStore.getState().notifications.map(n => n.title);

  async function cleanUp() {
    // Cancel a move still held for undo, so nothing is sent after the test.
    for (const n of useStore.getState().notifications) n.onUndo?.();
    globalThis.fetch = realFetch;
  }

  test('a message from another account stays where it is', async () => {
    await mountTwoAccounts();
    try {
      await drop(projectsOf('b@example.com'), { messageId: 'msg-a', accountId: 'acct-A' });
      assert.deepEqual(listed(), ['msg-a', 'msg-b']);
      assert.deepEqual(notices(), ['messageList.bulkMoved.otherAccount']);
    } finally {
      await cleanUp();
    }
  });

  test('a conversation from another account stays, without loading it', async () => {
    await mountTwoAccounts();
    try {
      await drop(projectsOf('b@example.com'), { messageId: 'msg-a', accountId: 'acct-A', threadId: 'msg-a', threadFolder: 'INBOX', threadUnified: true });
      assert.deepEqual(listed(), ['msg-a', 'msg-b']);
      assert.deepEqual(notices(), ['messageList.bulkMoved.otherAccount']);
      assert.deepEqual(fetches.filter(url => url.includes('/mail/thread')), []);
    } finally {
      await cleanUp();
    }
  });

  test('from a selection across accounts, only the folder\'s own account\'s mail moves', async () => {
    await mountTwoAccounts();
    try {
      await drop(projectsOf('b@example.com'), { messageIds: ['msg-a', 'msg-b'], accountId: 'acct-A' });
      assert.deepEqual(listed(), ['msg-a']);
      assert.deepEqual(notices().sort(), ['messageList.bulkMoved.otherAccount', 'messageList.bulkMoved.title']);
    } finally {
      await cleanUp();
    }
  });

  test('a message dropped on a folder of its own account still moves', async () => {
    await mountTwoAccounts();
    try {
      await drop(projectsOf('a@example.com'), { messageId: 'msg-a', accountId: 'acct-A' });
      assert.deepEqual(listed(), ['msg-b']);
      assert.deepEqual(notices(), ['messageList.bulkMoved.title']);
    } finally {
      await cleanUp();
    }
  });
});

// #784: a favorite whose folder was deleted had no menu at all, so it could not be removed.
describe('Sidebar: a favorite whose folder is gone', () => {
  const rightClick = async el => {
    await React.act(async () => {
      el.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
    });
  };
  const rowLabel = text => [...dom.window.document.querySelectorAll('span')].find(s => s.textContent === text);
  // SidebarCtxMenu's entries (CtxMenuItem): a flex row of icon and label, 9px apart.
  const menuItems = () => [...dom.window.document.querySelectorAll('div')].filter(el => el.style.gap === '9px' && el.style.display === 'flex');
  const menuEntries = () => menuItems().map(el => el.textContent.trim()).filter(Boolean);

  test('right-click offers Remove from Favorites alone, and it removes the favorite', async () => {
    await mount({ state: { favoriteFolders: [{ accountId: 'acct-1', path: 'Gone', label: 'Old receipts' }, { accountId: 'acct-1', path: 'Banking' }] } });
    const label = rowLabel('Old receipts');
    assert.ok(label, 'the favorite is listed');
    await rightClick(label);
    const entries = menuEntries();
    assert.ok(entries.includes('Remove from Favorites'), entries.join(' | '));
    assert.ok(!entries.includes('sidebar.folderMenu.rename') && !entries.includes('sidebar.folderMenu.markAllRead'), entries.join(' | '));
    const remove = menuItems().find(el => el.textContent.trim() === 'Remove from Favorites');
    await React.act(async () => { remove.click(); });
    assert.deepEqual(useStore.getState().favoriteFolders.map(f => f.path), ['Banking']);
  });

  test('a favorite whose folder exists keeps the whole menu', async () => {
    await mount({ state: { favoriteFolders: [{ accountId: 'acct-1', path: 'Banking', label: 'Bank' }] } });
    await rightClick(rowLabel('Bank'));
    const entries = menuEntries();
    assert.ok(entries.includes('Remove from Favorites') && entries.includes('sidebar.folderMenu.markAllRead'), entries.join(' | '));
  });

  test('no menu before the account\'s folders are loaded: the folder is not known to be gone', async () => {
    await mount({ state: { folders: {}, favoriteFolders: [{ accountId: 'acct-1', path: 'Banking', label: 'Bank' }] } });
    const label = rowLabel('Bank');
    if (label) await rightClick(label);
    assert.ok(!menuEntries().includes('Remove from Favorites'));
  });
});

// The Gmail layout's sidebar (#781), with synthetic accounts: A and B are in All Inboxes and
// map Sent differently, nest a shared label under different delimiters, and B's count for one of
// them is unknown.
describe('Sidebar: the Gmail layout', () => {
  const A = { id: 'gm-a', email_address: 'a@example.com', name: 'Alpha', color: '#6366f1', enabled: true, include_in_unified_inbox: true };
  const B = { id: 'gm-b', email_address: 'b@example.com', name: 'Beta', color: '#10b981', enabled: true, include_in_unified_inbox: true, folder_mappings: { sent: 'Sent Items' } };
  const GM_FOLDERS = {
    'gm-a': [
      { path: 'INBOX', name: 'INBOX', unread_count: 3 },
      { path: 'Sent', name: 'Sent', special_use: '\\Sent' },
      { path: 'Drafts', name: 'Drafts', special_use: '\\Drafts', total_count: 2 },
      { path: 'Focus', name: 'Focus', delimiter: '/', unread_count: 5 },
      { path: 'Focus/Blocked', name: 'Blocked', delimiter: '/', unread_count: 4 },
    ],
    'gm-b': [
      { path: 'INBOX', name: 'INBOX', unread_count: 1 },
      { path: 'Sent Items', name: 'Sent Items' },
      { path: 'Drafts', name: 'Drafts', special_use: '\\Drafts', total_count: 1 },
      { path: 'Focus', name: 'Focus', delimiter: '.', unread_count: 2 },
      { path: 'Focus.Blocked', name: 'Blocked', delimiter: '.', counts_known: false },
      { path: 'Trash', name: 'Trash', special_use: '\\Trash' },
    ],
  };
  const state = (extra = {}) => ({
    layout: 'gmail', accounts: [A, B], folders: GM_FOLDERS,
    selectedAccountId: null, selectedFolder: 'INBOX', collapsedFolders: [], hiddenFolders: {},
    unreadCounts: { total: 4, complete: true, byAccount: { 'gm-a': 3, 'gm-b': 1 }, snapshots: {} },
    snoozedCount: 0, categorizationEnabled: false, activeCategory: 'primary', showContacts: false,
    ...extra,
  });
  const doc = () => dom.window.document;
  const nav = (id) => doc().querySelector(`[data-nav-id="${id}"]`);
  const count = (id) => nav(id)?.querySelector('.gmail-nav-count')?.textContent ?? null;
  const click = (el) => React.act(async () => { el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
  const reset = () => React.act(async () => useStore.setState({ layout: 'comfortable', sidebarCollapsed: false, selectedAccountId: 'acct-1', selectedFolder: 'INBOX' }));

  test('mobile restored aggregate loads covered folders without expanded accounts', async () => {
    const { api } = await import('../utils/api.js');
    const original = api.getFolders;
    const media = dom.window.matchMedia;
    const width = dom.window.innerWidth;
    const calls = [];
    dom.window.innerWidth = 375;
    dom.window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
    api.getFolders = async id => { calls.push(id); return GM_FOLDERS[id]; };
    try {
      await mount({ state: state({ accounts: [A, B, { ...A, id: 'opted-out', include_in_unified_inbox: false }], selectedFolder: roleToken('sent'), folders: {}, expandedAccounts: {}, favoriteFolders: [] }) });
      assert.deepEqual(calls.sort(), [A.id, B.id].sort());
    } finally {
      api.getFolders = original;
      dom.window.matchMedia = media;
      dom.window.innerWidth = width;
      await reset();
    }
  });

  test('a failed folder load is shown and retry shares the native request', async () => {
    const { api } = await import('../utils/api.js');
    const original = api.getFolders;
    let calls = 0;
    api.getFolders = async id => {
      calls++;
      if (calls === 1) throw new Error('synthetic failure');
      return GM_FOLDERS[id];
    };
    try {
      await mount({ state: state({ accounts: [A], folders: {}, expandedAccounts: { 'gm-a': true } }) });
      assert.equal(calls, 1);
      assert.match(doc().querySelector('[role="alert"]').textContent, /synthetic failure/);
      await click(doc().querySelector('[role="alert"] button'));
      assert.equal(calls, 2);
      assert.equal(doc().querySelector('[role="alert"]'), null);
      assert.deepEqual(useStore.getState().folders['gm-a'], GM_FOLDERS['gm-a']);
    } finally {
      api.getFolders = original;
      await reset();
    }
  });

  test('All accounts: Gmail\'s rows in order, combined counts, merged nested labels', async () => {
    try {
      await mount({ state: state() });
      assert.equal(doc().querySelector('.gmail-compose-button')?.textContent, 'sidebar.compose');
      const select = doc().querySelector('.gmail-account-switcher select');
      assert.deepEqual([...select.options].map(o => o.value), ['', 'gm-a', 'gm-b'], 'All accounts first, then each enabled account');
      assert.equal(select.value, '');
      assert.deepEqual([...doc().querySelectorAll('.gmail-navigation > [data-nav-id]')].map(el => el.dataset.navId),
        ['inbox', 'starred', 'sent', 'drafts', 'more'], 'no Snoozed while nothing is snoozed; Spam, Trash and Archive wait under More');
      assert.equal(count('inbox'), '4');
      assert.equal(count('sent'), null, 'Sent has no count');
      assert.equal(count('label:Focus'), '7', 'the combined count reaches the row');
      assert.ok(nav('label:Focus/Blocked'), 'the nested label is one row across delimiters');
      assert.equal(doc().querySelector('.gmail-label-more'), null, 'merged labels are read-only; rename and delete stay per account');
      await click(nav('more'));
      assert.ok(nav('trash'), 'Trash is under More');
      assert.equal(nav('archive'), null, 'a role no account has is omitted');
      await click(nav('sent'));
      assert.deepEqual([useStore.getState().selectedAccountId, useStore.getState().selectedFolder], [null, roleToken('sent')]);
      await click(nav('label:Focus/Blocked'));
      assert.equal(useStore.getState().selectedFolder, labelToken('Focus/Blocked'));
      assert.ok(nav('label:Focus/Blocked').closest('.gmail-label-row').classList.contains('gmail-nav-item-active'));
    } finally { await reset(); }
  });

  test('single-account label rename opens an editor and submits the new name', async () => {
    const { api } = await import('../utils/api.js');
    const originalRename = api.renameFolder;
    const originalFolders = api.getFolders;
    const calls = [];
    api.renameFolder = async (...args) => { calls.push(args); return { newPath: 'Renamed' }; };
    api.getFolders = async () => GM_FOLDERS['gm-a'];
    try {
      await mount({ state: state({ selectedAccountId: 'gm-a' }) });
      await click(nav('label:Focus').closest('.gmail-label-row').querySelector('.gmail-label-more'));
      const item = [...doc().querySelectorAll('div')].find(el => el.style.gap === '9px' && el.textContent.trim() === 'sidebar.folderMenu.rename');
      await click(item);
      const input = doc().querySelector('.gmail-label-row input');
      assert.ok(input);
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
      await React.act(async () => { setter.call(input, 'Renamed'); input.dispatchEvent(new dom.window.Event('input', { bubbles: true })); });
      await React.act(async () => input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
      assert.deepEqual(calls, [['gm-a', 'Focus', 'Renamed']]);
    } finally { api.renameFolder = originalRename; api.getFolders = originalFolders; await reset(); }
  });

  test('the switcher picks one account and keeps the kind of mailbox', async () => {
    try {
      const folders = { ...GM_FOLDERS, 'gm-b': [...GM_FOLDERS['gm-b'], { path: 'Sent', special_use: '\\Sent' }] };
      await mount({ state: state({ folders, selectedFolder: roleToken('sent') }) });
      const select = () => doc().querySelector('.gmail-account-switcher select');
      assert.equal(select().title, 'sidebar.gmail.allAccounts');
      const switchTo = (id) => React.act(async () => {
        select().value = id;
        select().dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      });
      await switchTo('gm-b');
      assert.deepEqual([useStore.getState().selectedAccountId, useStore.getState().selectedFolder], ['gm-b', 'Sent Items'], 'B\'s mapped Sent');
      assert.equal(select().title, 'Beta (b@example.com)', 'the whole address, which a narrow picker cuts off');
      assert.equal(count('inbox'), '1', 'counts are the picked account\'s');
      assert.ok(nav('label:Focus/Blocked'), 'its labels are its own tree');
      assert.ok(doc().querySelector('.gmail-label-more'), 'an account\'s labels keep their native menu');
      await switchTo('');
      assert.deepEqual([useStore.getState().selectedAccountId, useStore.getState().selectedFolder], [null, roleToken('sent')]);

      await click(nav('label:Sent'));
      assert.equal(useStore.getState().selectedFolder, labelToken('Sent'));
      await switchTo('gm-b');
      assert.equal(useStore.getState().selectedFolder, 'Sent', 'the competing server folder stays a label');
      await switchTo('');
      assert.equal(useStore.getState().selectedFolder, labelToken('Sent'), 'the label does not turn into the system role');

      await mount({ state: state({ sidebarCollapsed: true }) });
      assert.ok(doc().querySelector('.gmail-sidebar-collapsed'), 'the rail is collapsed');
      assert.ok(doc().querySelector('.gmail-account-switcher'), 'the switcher stays reachable in the collapsed rail');
      assert.ok(doc().querySelector('.gmail-account-switcher-mark svg'), 'the collapsed switcher keeps the All accounts people icon');
    } finally { await reset(); }
  });

  test('one enabled account has no switcher and navigates its own folders', async () => {
    try {
      await mount({ state: state({ accounts: [A, { ...B, enabled: false }] }) });
      assert.equal(doc().querySelector('.gmail-account-switcher'), null);
      assert.equal(count('inbox'), '3');
      await click(nav('sent'));
      assert.deepEqual([useStore.getState().selectedAccountId, useStore.getState().selectedFolder], ['gm-a', 'Sent']);
    } finally { await reset(); }
  });

  test('"+" in All accounts asks which account, then opens the native create input', async () => {
    try {
      await mount({ state: state() });
      await click(doc().querySelector('.gmail-create-label'));
      const choice = [...doc().querySelectorAll('div')].find(d => d.textContent.trim() === 'Beta' && d.style.cursor === 'pointer');
      assert.ok(choice, 'the menu lists the accounts');
      await click(choice);
      const input = doc().querySelector('.gmail-label-create input');
      assert.ok(input, 'the create input opens under Labels');
      assert.equal(doc().querySelector('.gmail-label-create').children.length, 4, 'the account\'s mark, the name, save and cancel');
    } finally { await reset(); }
  });

  test('Categories open Inbox on one category', async () => {
    try {
      await mount({ state: state({ categorizationEnabled: true }) });
      await click(nav('categories'));
      await click(nav('category:social'));
      const s = useStore.getState();
      assert.deepEqual([s.selectedAccountId, s.selectedFolder, s.activeCategory], [null, 'INBOX', 'social']);
      assert.ok(nav('category:social').classList.contains('gmail-nav-item-active'));
      assert.ok(!nav('inbox').classList.contains('gmail-nav-item-active'), 'Inbox stands for Primary');
    } finally { await reset(); }
  });

  // A folded label's badge must count only the folders its row opens — its own members — not its
  // subfolders' mail, which keeps its own rows. Rolling children up overstated what a click shows.
  test('an account with a sync error keeps its recovery in the Gmail sidebar, in every scope', async () => {
    const broken = { ...A, sync_error: 'invalid_grant', sync_error_code: 'oauth_reauth', oauth_provider: 'google' };
    try {
      for (const selectedAccountId of [null, 'gm-a']) {
        await mount({ state: state({ accounts: [broken, B], selectedAccountId }) });
        const recovery = doc().querySelector('[data-account-recovery="gm-a"]');
        assert.ok(recovery, `a recovery row for the failing account (selected: ${selectedAccountId})`);
        assert.match(recovery.textContent, /Alpha/);
        assert.match(recovery.textContent, /accountErrors\.label\.signInAgain/);
        assert.equal(doc().querySelector('[data-account-recovery="gm-b"]'), null, 'a healthy account has none');
      }
      useStore.setState({ accountsIntent: null });
      await click(doc().querySelector('[data-account-recovery="gm-a"] button'));
      assert.deepEqual(useStore.getState().accountsIntent, { accountId: 'gm-a', action: 'focus' }, 'opens Settings at that account\'s row, as the native row does');
    } finally { await reset(); }
  });

  test('a \\Noselect folder container keeps the native options menu and subfolder create', async () => {
    const folders = { 'gm-a': [...GM_FOLDERS['gm-a'], { path: 'Clients', name: 'Clients', delimiter: '/', no_select: true }, { path: 'Clients/Acme', name: 'Acme', delimiter: '/', unread_count: 1 }] };
    try {
      await mount({ state: state({ folders, selectedAccountId: 'gm-a' }) });
      const row = nav('label:Clients').closest('.gmail-label-row');
      assert.ok(nav('label:Clients').disabled, 'a container holds no mail, so it does not open');
      const more = row.querySelector('.gmail-label-more');
      assert.ok(more, 'the container has an options button');
      await click(more);
      const item = [...doc().querySelectorAll('div')].find(el => el.style.gap === '9px' && el.textContent.trim() === 'sidebar.folderMenu.createSubfolder');
      assert.ok(item, 'the native folder menu offers New subfolder');
      await click(item);
      assert.ok(doc().querySelector('.gmail-label-branch .gmail-label-create input'), 'the create input opens under the container');
    } finally { await reset(); }
  });

  test('All accounts offers no options on a container, where an action would pick an account implicitly', async () => {
    const folders = { 'gm-a': [...GM_FOLDERS['gm-a'], { path: 'Clients', name: 'Clients', delimiter: '/', no_select: true }, { path: 'Clients/Acme', name: 'Acme', delimiter: '/', unread_count: 1 }], 'gm-b': GM_FOLDERS['gm-b'] };
    try {
      await mount({ state: state({ folders }) });
      assert.equal(nav('label:Clients').closest('.gmail-label-row').querySelector('.gmail-label-more'), null);
    } finally { await reset(); }
  });

  test('a folded label\'s badge counts the mail its row opens, not its subfolders\'', async () => {
    try {
      await mount({ state: state({ collapsedFolders: ['all:Focus'] }) });
      // Focus itself: gm-a 5 + gm-b 2 = 7, both known. Its subfolder Focus/Blocked holds 4 more in
      // gm-a and an unknown in gm-b — the mail a Focus click never opens, so the badge omits it.
      assert.equal(count('label:Focus'), '7', 'only Focus\'s own mail, exactly what the row opens');
    } finally { await reset(); }
  });
});
