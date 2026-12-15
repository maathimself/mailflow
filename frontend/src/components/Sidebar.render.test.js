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
const { applyDeleteGuard, clearDeleteGuard } = await import('../utils/pendingDeletes.js');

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

test('drawer toggles without changing the saved sidebar preference', async () => {
  await mount({ state: { sidebarCollapsed: false, mobileSidebarOpen: false } });
  await React.act(async () => root.render(React.createElement(Sidebar, { drawer: true })));
  const before = localStorage.getItem('mailflow_sidebar_collapsed');
  const toggle = document.querySelector('button[title="sidebar.toggleSidebar"]');
  await React.act(async () => toggle.click());
  assert.equal(useStore.getState().mobileSidebarOpen, true);
  assert.equal(useStore.getState().sidebarCollapsed, false);
  assert.equal(localStorage.getItem('mailflow_sidebar_collapsed'), before);
  await React.act(async () => toggle.click());
  assert.equal(useStore.getState().mobileSidebarOpen, false);
});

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
describe('Sidebar: the brand block under the Gmail layout', () => {
  const brand = () => [...dom.window.document.querySelectorAll('span')].some(el => el.textContent === 'Mail');
  const toggle = () => [...dom.window.document.querySelectorAll('button')].find(b => b.title === 'sidebar.toggleSidebar');

  test('is not rendered in the desktop Gmail shell, whose header carries the logo and the toggle', async () => {
    try {
      await mount({ state: { layout: 'gmail' } });
      assert.ok(!brand(), 'the brand block is not rendered');
      assert.ok(!toggle(), 'the sidebar toggle lives in the header');
    } finally {
      useStore.setState({ layout: 'comfortable' });
    }
  });

  test('stays in the phone drawer, which has no Gmail header', async () => {
    const width = dom.window.innerWidth;
    dom.window.innerWidth = 500;
    try {
      await mount({ state: { layout: 'gmail' } });
      assert.ok(brand(), 'the drawer keeps its brand block');
      assert.ok(toggle(), 'and its close button');
    } finally {
      dom.window.innerWidth = width;
      useStore.setState({ layout: 'comfortable' });
    }
  });
});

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

// #883: a reload while the Undo bar counted down (a sync, another action's refresh) still found the
// dropped message in its folder on the server and showed it again, as #860 was for the list's own
// moves. The drop holds it out of every reload until the move commits, and gives it back on Undo.
describe('Sidebar: a dropped message stays out of reloads during Undo (#883)', () => {
  const projectFolders = [{ path: 'INBOX', name: 'INBOX' }, { path: 'Projects', name: 'Projects' }];
  const row = { id: 'msg-883', account_id: 'acct-1', folder: 'INBOX', is_read: true, subject: 'Dropped' };
  const other = { id: 'msg-883b', account_id: 'acct-1', folder: 'INBOX', is_read: true, subject: 'Stays' };

  async function dropOnProjects(payload) {
    const target = [...dom.window.document.querySelectorAll('span')].find(s => s.textContent === 'Projects');
    assert.ok(target, 'expected the Projects folder');
    const data = { 'application/x-mailflow-message': JSON.stringify(payload) };
    const event = new dom.window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { types: Object.keys(data), getData: type => data[type] ?? '' } });
    await React.act(async () => { target.dispatchEvent(event); });
  }
  // What a reload of INBOX from the server would show: both rows are still there until the move commits.
  const reloaded = () => applyDeleteGuard([{ ...row }, { ...other }]).map(m => m.id);

  test('a reload during Undo keeps it hidden; Undo shows it again', async () => {
    await mount({ state: {
      folders: { 'acct-1': projectFolders }, expandedAccounts: { 'acct-1': true },
      selectedAccountId: 'acct-1', selectedFolder: 'INBOX',
      messages: [row, other], searchResults: [], notifications: [],
    } });
    try {
      await dropOnProjects({ messageId: row.id, accountId: 'acct-1' });
      assert.deepEqual(useStore.getState().messages.map(m => m.id), [other.id]);
      assert.deepEqual(reloaded(), [other.id], 'a reload in the Undo window does not bring it back');
      assert.deepEqual(applyDeleteGuard([{ ...row, folder: 'Projects' }]).map(m => m.id), [row.id], 'it shows at once in the folder it went to');
      const undo = useStore.getState().notifications.find(n => n.onUndo);
      assert.ok(undo, 'the move offers Undo');
      await React.act(async () => { undo.onUndo(); });
      assert.deepEqual(reloaded(), [row.id, other.id], 'after Undo a reload shows it');
    } finally {
      for (const n of useStore.getState().notifications) n.onUndo?.();
      clearDeleteGuard(row.id);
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

// #856: the All Inboxes row's menu switches it between All Inboxes and Sent, Drafts or Archive
// across the same accounts. The row then names and opens that view.
describe('Sidebar: the All Inboxes view menu', () => {
  const SECOND = { ...ACCOUNT, id: 'acct-2', email_address: 'b@example.com', name: 'B' };
  const unifiedRow = () => [...dom.window.document.querySelectorAll('[data-mailbox-row]')]
    .find(el => /^sidebar\.all/.test(el.textContent));
  const trigger = () => dom.window.document.querySelector('[data-unified-view-menu]');
  const mountTwo = (state = {}) => mount({ state: {
    accounts: [ACCOUNT, SECOND], folders: { 'acct-1': FOLDERS, 'acct-2': [] },
    unreadCounts: { total: 4, byAccount: { 'acct-1': 4 }, complete: true }, ...state,
  } });

  test('no menu with a single account, which has no All Inboxes row', async () => {
    await mount({});
    assert.equal(trigger(), null);
  });

  test('the menu offers the four views, the current one checked', async () => {
    await mountTwo({ selectedAccountId: null, selectedFolder: 'INBOX' });
    assert.equal(trigger().getAttribute('aria-expanded'), 'false');
    await React.act(async () => { trigger().click(); });
    assert.equal(trigger().getAttribute('aria-expanded'), 'true');
    const items = [...dom.window.document.querySelectorAll('[role="menuitemradio"]')];
    assert.deepEqual(items.map(i => i.dataset.unifiedView), ['INBOX', 'role:sent', 'role:drafts', 'role:archive']);
    assert.deepEqual(items.map(i => i.getAttribute('aria-checked')), ['true', 'false', 'false', 'false']);
    assert.equal(dom.window.document.activeElement, items[0], 'focus moves into the menu');
  });

  test('picking Sent opens it with no account selected, and the row then names it, without the inbox badge', async () => {
    await mountTwo({ selectedAccountId: null, selectedFolder: 'INBOX' });
    assert.equal(unifiedRow().textContent, 'sidebar.allInboxes4');
    await React.act(async () => { trigger().click(); });
    await React.act(async () => { dom.window.document.querySelector('[data-unified-view="role:sent"]').click(); });
    assert.equal(useStore.getState().selectedAccountId, null);
    assert.equal(useStore.getState().selectedFolder, 'role:sent');
    assert.equal(dom.window.document.querySelector('[role="menu"]'), null, 'the menu closes');
    assert.equal(unifiedRow().textContent, 'sidebar.allSent');
    assert.ok(unifiedRow().className.includes('nav-item-active'));
    assert.equal(dom.window.document.activeElement, trigger(), 'focus goes back to the button');
  });

  test('the row reopens the view it names, and leaving for a folder puts it back to All Inboxes', async () => {
    await mountTwo({ selectedAccountId: null, selectedFolder: 'role:archive' });
    assert.equal(unifiedRow().textContent, 'sidebar.allArchive');
    await React.act(async () => { unifiedRow().click(); });
    assert.equal(useStore.getState().selectedFolder, 'role:archive');
    await React.act(async () => { useStore.getState().setSelectedAccount('acct-1', 'INBOX'); });
    assert.equal(unifiedRow().textContent, 'sidebar.allInboxes4');
    assert.ok(!unifiedRow().className.includes('nav-item-active'));
  });

  test('Escape closes the menu and puts focus back on the button', async () => {
    await mountTwo({ selectedAccountId: null, selectedFolder: 'INBOX' });
    await React.act(async () => { trigger().click(); });
    const menu = dom.window.document.querySelector('[role="menu"]');
    await React.act(async () => {
      menu.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    assert.equal(dom.window.document.querySelector('[role="menu"]'), null);
    assert.equal(dom.window.document.activeElement, trigger());
  });
});
