// MessageList's search states (#592): a search still waiting for its response says so instead of
// "no results", and a response that arrives after the query was cleared, or after the account
// or folder changed, is dropped. Then the note a folder-scoped search shows above its results.
// Harness as MessageList.render.test.js.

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
        'export const useTranslation = () => ({ t: (k, d) => (typeof d === "string" ? d : d?.defaultValue ?? (d && Object.keys(d).length ? k + " " + JSON.stringify(d) : k)), i18n: { language: "en", changeLanguage: () => {} } });',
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
// useMobile() reads window.innerWidth first, then subscribes to matchMedia. jsdom defaults
// innerWidth to 1024, which is the desktop case the bug report is about.
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
dom.window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globalThis.matchMedia = dom.window.matchMedia;
dom.window.Element.prototype.scrollIntoView = () => {};
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };
// Search responses are held until a test releases them, as a slow server would.
const pending = [];
globalThis.fetch = async (url) => {
  const path = String(url);
  if (path.includes('/search?')) {
    const body = await new Promise((resolve, reject) => pending.push({ path, resolve, reject }));
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) };
  }
  const body = path.includes('/mail/messages?') ? { messages: [], total: 0 } : {};
  return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) };
};

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { useStore } = await import('../store/index.js');
const MessageList = (await import('./MessageList.jsx')).default;

const ACCOUNT = { id: 'acct-1', email_address: 'a@example.com', name: 'A', color: '#6366f1', include_in_unified_inbox: true };
const hit = (id) => ({
  id, account_id: 'acct-1', folder: 'INBOX', uid: 1, subject: `Synthetic search example ${id}`, snippet: '',
  message_id: `<${id}@example.com>`, from_name: 'S', from_address: 's@example.com', date: new Date().toISOString(),
  is_read: true, is_starred: false, is_deleted: false, has_attachments: false,
});

let root;
const container = () => dom.window.document.getElementById('root');
const text = () => container().textContent;
const settle = () => React.act(async () => { await new Promise(r => setTimeout(r, 350)); });
const respond = async (body) => { const next = pending.shift(); assert.ok(next, 'a search request was made'); await React.act(async () => { next.resolve(body); await new Promise(r => setTimeout(r, 0)); }); return next.path; };

async function mount({ mobile = false, scrollMode = 'infinite' } = {}) {
  pending.length = 0;
  if (root) await React.act(async () => root.unmount());
  dom.window.innerWidth = mobile ? 390 : 1024;
  useStore.setState({
    accounts: [ACCOUNT], accountsReady: true, selectedAccountId: 'acct-1', selectedFolder: 'INBOX',
    messages: [], messagesTotal: 0, hasMoreMessages: false, loadingMessages: false,
    searchQuery: '', searchResults: [], isSearching: false, threadedView: false,
    scrollMode, pageSize: 50,
    folders: { 'acct-1': [{ path: 'INBOX', name: 'INBOX' }] },
  });
  await React.act(async () => { root = createRoot(container()); root.render(React.createElement(MessageList)); });
}
const search = (q) => React.act(async () => { useStore.getState().setSearchQuery(q); });

describe('MessageList search states (#592)', () => {
  test('says it is searching while the request is pending, and no results only once it says so', async () => {
    await mount();
    await search('Synthetic');
    assert.match(text(), /messageList\.searching/, 'during the debounce');
    assert.doesNotMatch(text(), /messageList\.noSearchResults/);
    await settle();
    assert.match(text(), /messageList\.searching/, 'while the request is pending');
    assert.doesNotMatch(text(), /messageList\.noSearchResults/);
    await respond({ messages: [] });
    assert.match(text(), /messageList\.noSearchResults/);
    assert.equal(container().querySelector('[role="status"]'), null);
  });

  test('shows the results once they arrive', async () => {
    await mount();
    await search('Synthetic');
    await settle();
    await respond({ messages: [hit('a')] });
    assert.match(text(), /Synthetic search example a/);
  });

  test('drops a response that arrives after the query was cleared', async () => {
    await mount();
    await search('Synthetic');
    await settle();
    await search('');
    await respond({ messages: [hit('late')] });
    assert.deepEqual(useStore.getState().searchResults, []);
    assert.doesNotMatch(text(), /Synthetic search example late/);
  });

  // The main search already dropped a response from before a folder change; "load more" checked
  // only the query text, so a page asked for in one folder could be added to another's results.
  test('drops a page of more results that arrives after the folder changed', async () => {
    await mount();
    useStore.setState({ pageSize: 2, folders: { 'acct-1': [{ path: 'INBOX', name: 'INBOX' }, { path: 'Archive', name: 'Archive' }] } });
    await search('Synthetic');
    await settle();
    await respond({ messages: [hit('a'), hit('b')] });
    const more = [...container().querySelectorAll('button')].find(b => /messageList\.loadMore/.test(b.textContent));
    assert.ok(more, 'a full page offers more');
    await React.act(async () => { more.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    const page = pending.shift();
    assert.match(page.path, /offset=2/);
    await React.act(async () => { useStore.setState({ selectedFolder: 'Archive' }); });
    await settle();
    await respond({ messages: [hit('archived')] });
    // The page asked for in INBOX arrives last.
    await React.act(async () => { page.resolve({ messages: [hit('stale')] }); await new Promise(r => setTimeout(r, 0)); });
    assert.deepEqual(useStore.getState().searchResults.map(m => m.id), ['archived']);
  });
});

describe('MessageList replacement search feedback', () => {
  const status = () => container().querySelector('[role="status"]');
  const release = (request, body) => React.act(async () => {
    request.resolve(body);
    await new Promise(r => setTimeout(r, 0));
  });
  const seedResults = async (options) => {
    await mount(options);
    await search('Synthetic');
    await settle();
    await respond({ messages: [hit('previous')] });
  };

  for (const mobile of [false, true]) {
    test(`keeps results and announces replacement search on ${mobile ? 'mobile' : 'desktop'}`, async () => {
      await seedResults({ mobile });
      const idleElements = new Set(container().querySelectorAll('div'));
      const input = container().querySelector('input[placeholder="messageList.search"]');
      await React.act(async () => input.focus());
      await search('Replacement');
      assert.equal(document.activeElement, input, 'typing keeps focus');
      assert.equal(input.disabled, false);
      assert.match(text(), /Synthetic search example previous/);
      assert.ok(status(), 'pending replacement has a status');
      assert.match(status().textContent, /messageList\.searching/);
      assert.equal(container().querySelectorAll('[role="status"]').length, 1);
      assert.ok(status().querySelector('[aria-hidden="true"]'), 'spinner is decorative');
      const progressSlot = status().parentElement;
      assert.ok(idleElements.has(progressSlot), 'the slot exists before searching starts');
      assert.equal(progressSlot.style.height, '34px', 'progress has reserved space');
      assert.doesNotMatch(text(), /messageList\.noMoreMessages/);
      assert.doesNotMatch(text(), /messageList\.loadMore/);
      await settle();
      assert.ok(status(), 'status survives the debounce');
      await respond({ messages: [hit('replacement')] });
      assert.equal(status(), null);
      assert.ok(progressSlot.isConnected, 'the progress slot remains after completion');
      assert.equal(progressSlot.textContent, '', 'idle space has no searching announcement');
      assert.doesNotMatch(text(), /Synthetic search example previous/);
      assert.match(text(), /Synthetic search example replacement/);
      assert.match(text(), /messageList\.noMoreMessages/);
      await search('');
      assert.equal(progressSlot.isConnected, false, 'folder browsing has no progress slot');
    });
  }

  test('shows no matches only after the replacement completes', async () => {
    await seedResults();
    await search('Missing');
    await settle();
    assert.match(text(), /Synthetic search example previous/);
    assert.ok(status());
    await respond({ messages: [] });
    assert.equal(status(), null);
    assert.match(text(), /messageList\.noSearchResults/);
    assert.doesNotMatch(text(), /Synthetic search example previous/);
  });

  test('surfaces a failed replacement and stops the progress feedback', async () => {
    await seedResults();
    await search('Failure');
    await settle();
    const request = pending.shift();
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args);
    try {
      await React.act(async () => {
        request.reject(new Error('Synthetic search failure'));
        await new Promise(r => setTimeout(r, 0));
      });
    } finally {
      console.error = originalError;
    }
    assert.equal(errors.length, 1);
    assert.equal(status(), null);
    assert.match(text(), /Synthetic search failure/);
    assert.doesNotMatch(text(), /Synthetic search example previous/);
  });

  for (const staleFails of [false, true]) {
    test(`a stale ${staleFails ? 'failure' : 'success'} cannot end the current progress feedback`, async () => {
      await seedResults();
      await search('Older');
      await settle();
      const older = pending.shift();
      await search('Newer');
      await settle();
      await React.act(async () => {
        if (staleFails) older.reject(new Error('Stale failure'));
        else older.resolve({ messages: [hit('stale')] });
        await new Promise(r => setTimeout(r, 0));
      });
      assert.ok(status(), 'old finalizer cannot stop current status');
      assert.match(text(), /Synthetic search example previous/);
      assert.doesNotMatch(text(), /Synthetic search example stale|Stale failure/);
      await respond({ messages: [hit('newest')] });
      assert.equal(status(), null);
      assert.match(text(), /Synthetic search example newest/);
    });
  }

  test('clearing remains usable during a replacement and drops its late response', async () => {
    await seedResults({ mobile: true });
    await search('Replacement');
    await settle();
    const input = container().querySelector('input[placeholder="messageList.search"]');
    const clear = input.parentElement.querySelector('button');
    assert.equal(clear.disabled, false);
    await React.act(async () => clear.click());
    assert.equal(input.value, '');
    assert.equal(status(), null);
    await respond({ messages: [hit('late')] });
    assert.deepEqual(useStore.getState().searchResults, []);
    assert.doesNotMatch(text(), /Synthetic search example late|messageList\.searching/);
  });

  for (const scope of ['selectedFolder', 'selectedAccountId']) {
    test(`a ${scope} change keeps feedback until the new scope responds`, async () => {
      await seedResults();
      await search('Replacement');
      await settle();
      const older = pending.shift();
      await React.act(async () => useStore.setState({
        [scope]: scope === 'selectedFolder' ? 'Archive' : null,
      }));
      await settle();
      await release(older, { messages: [hit('stale')] });
      assert.ok(status());
      assert.match(text(), /Synthetic search example previous/);
      await respond({ messages: [hit('new-scope')] });
      assert.equal(status(), null);
      assert.match(text(), /Synthetic search example new-scope/);
    });
  }

  test('does not display folder pagination under search results', async () => {
    await mount({ scrollMode: 'paginated' });
    await React.act(async () => useStore.setState({ messagesTotal: 100 }));
    assert.match(text(), /messageList\.pageOf/);
    await search('Synthetic');
    await settle();
    await respond({ messages: [hit('previous')] });
    assert.doesNotMatch(text(), /messageList\.pageOf|messageList\.nextPage/);
    await search('Replacement');
    assert.ok(status());
    assert.doesNotMatch(text(), /messageList\.pageOf|messageList\.nextPage/);
    await settle();
    await respond({ messages: [] });
  });

  // Search results have no page numbers, and paginated mode drew no Load more for them, so a
  // search stopped at its first page with no way to the rest.
  test('paginated mode: a full page of search results offers Load more', async () => {
    await mount({ scrollMode: 'paginated' });
    useStore.setState({ pageSize: 2 });
    await search('Synthetic');
    await settle();
    await respond({ messages: [hit('a'), hit('b')] });
    const more = [...container().querySelectorAll('button')].find(b => /messageList\.loadMore/.test(b.textContent));
    assert.ok(more, 'a full page offers more');
    await React.act(async () => { more.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    assert.match(await respond({ messages: [hit('c')] }), /offset=2/);
    assert.deepEqual(useStore.getState().searchResults.map(m => m.id), ['a', 'b', 'c']);
    assert.match(text(), /messageList\.noMoreMessages/);
    assert.doesNotMatch(text(), /messageList\.pageOf/, 'still no folder page numbers');
  });
});

describe('MessageList search scope note', () => {
  const note = () => text().match(/messageList\.searchScopeNote \{"folder":"([^"]*)"\}/)?.[1] ?? null;
  const allFoldersButton = () => [...container().querySelectorAll('button')].find(b => b.textContent === 'sidebar.searchAllFolders');
  const drain = async () => { await settle(); while (pending.length) await respond({ messages: [] }); };

  test('names the open folder as the header does, and its button widens the search', async () => {
    await mount();
    await React.act(async () => useStore.setState({
      selectedFolder: 'INBOX.Sent',
      folders: { 'acct-1': [{ path: 'INBOX', name: 'INBOX' }, { path: 'INBOX.Sent', name: 'Sent', special_use: '\\Sent' }] },
    }));
    assert.equal(note(), null, 'no note without a query');
    await search('Synthetic');
    assert.equal(note(), 'Sent', 'the role folder by its display name, not its path');
    await settle();
    assert.match(await respond({ messages: [hit('scoped')] }), /folder=INBOX\.Sent/);
    assert.equal(note(), 'Sent', 'the note stays above the results');
    assert.ok(allFoldersButton(), 'a Search all folders button');
    await React.act(async () => { allFoldersButton().click(); });
    assert.equal(useStore.getState().searchAllFolders, true, 'the same switch as the sidebar');
    assert.equal(note(), null, 'no note once the search spans every folder');
    await settle();
    assert.doesNotMatch(await respond({ messages: [hit('anywhere')] }), /folder=/);
    await React.act(async () => useStore.getState().setSearchAllFolders(false));
    await drain();
  });

  test('stays away when the query names its own folder, and in the unified view', async () => {
    await mount();
    await search('in:all Synthetic');
    assert.equal(note(), null, 'in:all makes the server search every folder');
    await drain();
    await search('Synthetic in:sent');
    assert.equal(note(), null, 'in:sent picks the folder itself');
    await drain();
    await search('Synthetic');
    assert.equal(note(), 'INBOX');
    await React.act(async () => useStore.setState({ selectedAccountId: null }));
    assert.equal(note(), null, 'the unified view already searches every folder');
    await drain();
  });

  test('keeps the button out of Trash, which an all-folder search leaves out', async () => {
    await mount();
    await React.act(async () => useStore.setState({
      selectedFolder: 'INBOX.Trash',
      folders: { 'acct-1': [{ path: 'INBOX', name: 'INBOX' }, { path: 'INBOX.Trash', name: 'Trash', special_use: '\\Trash' }] },
    }));
    await search('Synthetic');
    assert.equal(note(), 'Trash', 'the search is still scoped, so the note stays');
    assert.ok(!allFoldersButton(), 'no button: the server skips Trash when it searches every folder');
    await drain();
    // The route skips a folder by name too, flagged or not.
    await React.act(async () => useStore.setState({
      selectedFolder: 'Deleted Items',
      folders: { 'acct-1': [{ path: 'INBOX', name: 'INBOX' }, { path: 'Deleted Items', name: 'Deleted Items' }] },
    }));
    assert.equal(note(), 'Deleted Items');
    assert.ok(!allFoldersButton(), 'an unflagged "Deleted Items" is skipped by name');
    await drain();
  });
});

// #742: a replaced search's rows stay, dimmed and marked busy, until the new results arrive; a
// failed Load more says so and offers a retry; and a replaced search's page cannot touch the
// new search's Load more.
describe('MessageList replaced results and Load more failures (#742)', () => {
  const list = () => container().querySelector('[data-msgid]')?.closest('[tabindex="0"]');
  const button = (re) => [...container().querySelectorAll('button')].find(b => re.test(b.textContent));
  const click = (el) => React.act(async () => { el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });

  test('dims the previous rows while the replacement runs, and only then', async () => {
    await mount();
    await search('Synthetic');
    await settle();
    await respond({ messages: [hit('previous')] });
    assert.equal(list().style.opacity, '1');
    assert.equal(list().getAttribute('aria-busy'), null);
    await search('Replacement');
    assert.equal(list().style.opacity, '0.5', 'dimmed during the debounce');
    assert.equal(list().getAttribute('aria-busy'), 'true');
    await settle();
    assert.equal(list().style.opacity, '0.5', 'still dimmed while the request is pending');
    await respond({ messages: [hit('replacement')] });
    assert.equal(list().style.opacity, '1');
    assert.equal(list().getAttribute('aria-busy'), null);
  });

  test('a failed Load more says so, keeps the rows, and the retry asks for the same offset', async () => {
    await mount();
    useStore.setState({ pageSize: 2 });
    await search('Synthetic');
    await settle();
    await respond({ messages: [hit('a'), hit('b')] });
    await click(button(/messageList\.loadMore/));
    const failed = pending.shift();
    assert.match(failed.path, /offset=2/);
    await React.act(async () => { failed.reject(new Error('network down')); await new Promise(r => setTimeout(r, 0)); });
    assert.ok(container().querySelector('[role="alert"]'), 'the failure is announced');
    assert.match(text(), /messageList\.loadMoreFailed/);
    assert.deepEqual(useStore.getState().searchResults.map(m => m.id), ['a', 'b'], 'the loaded rows stay');
    const retry = button(/common\.retry/);
    assert.ok(retry, 'the button offers a retry');
    await click(retry);
    assert.doesNotMatch(text(), /messageList\.loadMoreFailed/, 'the failure clears when retrying');
    assert.match(await respond({ messages: [hit('c')] }), /offset=2/);
    assert.deepEqual(useStore.getState().searchResults.map(m => m.id), ['a', 'b', 'c']);
    assert.match(text(), /messageList\.noMoreMessages/);
  });

  test('a replaced search\'s Load more neither blocks nor fails the new one', async () => {
    await mount();
    useStore.setState({ pageSize: 2 });
    await search('Synthetic');
    await settle();
    await respond({ messages: [hit('a'), hit('b')] });
    await click(button(/messageList\.loadMore/));
    const old = pending.shift();
    await search('Replacement');
    await settle();
    await respond({ messages: [hit('x'), hit('y')] });
    assert.ok(button(/messageList\.loadMore/), 'the new search offers Load more while the old page is pending');
    await React.act(async () => { old.reject(new Error('late failure')); await new Promise(r => setTimeout(r, 0)); });
    assert.doesNotMatch(text(), /messageList\.loadMoreFailed/, 'the old page\'s failure is not shown');
    assert.ok(button(/messageList\.loadMore/), 'and Load more is still there');
    assert.deepEqual(useStore.getState().searchResults.map(m => m.id), ['x', 'y']);
  });
});

describe('MessageList search filter chips and operator hints', () => {
  const chipGroup = () => container().querySelector('[role="group"][aria-label="messageList.searchChips.groupLabel"]');
  const chipButton = (key) => chipGroup()?.querySelectorAll('button')
    ? [...chipGroup().querySelectorAll('button')].find(b => b.textContent === `messageList.searchChips.${key}`)
    : null;
  const searchInput = () => container().querySelector('input[placeholder="messageList.search"]');
  const click = (el) => React.act(async () => {
    el.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  });

  for (const mobile of [false, true]) {
    test(`shows chips when focused or query is non-empty on ${mobile ? 'mobile' : 'desktop'}`, async () => {
      await mount({ mobile });
      assert.equal(chipGroup(), null, 'hidden when unfocused and empty');

      await React.act(async () => { searchInput().focus(); });
      assert.ok(chipGroup(), 'shown while focused');
      assert.equal(chipGroup().querySelectorAll('button').length, 4);

      await React.act(async () => { searchInput().blur(); });
      assert.equal(chipGroup(), null, 'hides on blur when empty');

      await search('invoice');
      assert.ok(chipGroup(), 'stays visible when query is non-empty even without focus');
    });
  }

  test('clicking Starred on empty query searches with is:starred and lists results', async () => {
    await mount();
    await React.act(async () => { searchInput().focus(); });
    const starred = chipButton('starred');
    assert.equal(starred.getAttribute('aria-pressed'), 'false');

    await click(starred);
    assert.equal(useStore.getState().searchQuery, 'is:starred');
    assert.equal(chipButton('starred').getAttribute('aria-pressed'), 'true');
    assert.equal(document.activeElement, searchInput(), 'keeps focus on the search input');

    await settle();
    const url = await respond({ messages: [{ ...hit('starred-1'), is_starred: true }] });
    assert.match(url, /q=is%3Astarred/);
    assert.match(text(), /Synthetic search example starred-1/);

    await click(chipButton('starred'));
    assert.equal(useStore.getState().searchQuery, '');
    assert.equal(chipButton('starred').getAttribute('aria-pressed'), 'false');
  });

  test('combines keywords and multiple chips, and positions operator hints below chips', async () => {
    await mount();
    await React.act(async () => { searchInput().focus(); });
    const group = chipGroup();
    const hints = [...container().querySelectorAll('div')]
      .find(d => d.textContent === 'messageList.searchHelp.title')?.parentElement;
    assert.ok(group && hints, 'both chip row and operator hints are shown on focus with empty query');
    assert.equal(hints.style.top, 'calc(100% + 6px)');
    assert.ok(group.parentElement === hints.parentElement, 'popover sits below the outer wrapper that contains the chips in flow');
    assert.ok(Boolean(group.compareDocumentPosition(hints) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING));

    await search('invoice');
    await click(chipButton('unread'));
    await click(chipButton('attachment'));
    await click(chipButton('last30Days'));
    const q = useStore.getState().searchQuery;
    assert.match(q, /^invoice is:unread has:attachment after:\d{4}-\d{2}-\d{2}$/);
    assert.equal(chipButton('unread').getAttribute('aria-pressed'), 'true');
    assert.equal(chipButton('attachment').getAttribute('aria-pressed'), 'true');
    assert.equal(chipButton('last30Days').getAttribute('aria-pressed'), 'true');
  });

  test('operator hints insert full fixed-value ops with space and key prefix for value ops', async () => {
    await mount();
    await React.act(async () => { searchInput().focus(); });

    const hintRow = (op) => [...container().querySelectorAll('code')]
      .find(c => c.textContent === op)?.parentElement;

    for (const op of ['has:attachment', 'is:unread', 'is:starred', 'in:all']) {
      await search('');
      await React.act(async () => { searchInput().focus(); });
      const row = hintRow(op);
      assert.ok(row, `hint row for ${op} exists`);
      await React.act(async () => {
        row.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      });
      assert.equal(useStore.getState().searchQuery, `${op} `);
    }

    for (const [op, expected] of [['from:amazon', 'from:'], ['subject:invoice', 'subject:'], ['after:2024-01-01', 'after:'], ['-from:amazon', '-from:']]) {
      await search('');
      await React.act(async () => { searchInput().focus(); });
      const row = hintRow(op);
      assert.ok(row, `hint row for ${op} exists`);
      await React.act(async () => {
        row.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      });
      assert.equal(useStore.getState().searchQuery, expected);
    }
  });
});
