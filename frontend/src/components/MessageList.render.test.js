// Render test for MessageList's drag source (#130).
//
// Drag-to-folder was reported broken in Edge, with message rows selecting text instead of
// dragging. Selecting text is what a browser does when an element is NOT draggable, so the
// first question is whether we render the attribute at all. Every other test of this feature
// is a util test and none of them mount a row, so none could answer that.
//
// The harness mirrors MessagePane.render.test.js: node --test cannot parse JSX, so the loader
// hook transforms .jsx with sucrase, and react-i18next is stubbed because the component only
// needs t() to return something.

import { test, describe, after, beforeEach, afterEach } from 'node:test';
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
// useMobile() reads window.innerWidth first, then subscribes to matchMedia. jsdom defaults
// innerWidth to 1024, which is the desktop case the bug report is about.
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
dom.window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globalThis.matchMedia = dom.window.matchMedia;
dom.window.Element.prototype.scrollIntoView = () => {};
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };
// MessageList loads its own messages on mount and overwrites anything seeded in the store,
// so the fetch stub has to serve the row rather than the store. Only the messages endpoint
// needs a real shape; everything else can be an empty object, unless a test serves a path
// through ROUTES as [status, body].
let SERVED = [];
// The list's total as the server reports it: the folder counter, which can run ahead of the rows.
let SERVED_TOTAL = null;
let ROUTES = {};
// Every request, with its JSON body, for tests that assert what reached the server.
let CALLS = [];
globalThis.fetch = async (url, opts = {}) => {
  const path = String(url);
  let sent = null;
  try { sent = typeof opts.body === 'string' ? JSON.parse(opts.body) : null; } catch { /* not JSON */ }
  CALLS.push({ path, method: opts.method || 'GET', body: sent });
  // A route may carry response headers as a third element.
  const [status, body, headers = {}] = Object.entries(ROUTES).find(([p]) => path.endsWith(p))?.[1]
    ?? [200, path.includes('/mail/messages?') ? { messages: SERVED, total: SERVED_TOTAL ?? SERVED.length } : {}];
  return { ok: status < 400, status, headers: { get: name => headers[name] ?? (/content-type/i.test(name) ? 'application/json' : null) }, json: async () => body, text: async () => JSON.stringify(body) };
};

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { useStore } = await import('../store/index.js');
// A read here is an optimistic unread change, which the store checks again every 15 s until the
// server reports a count, for up to three minutes. Nothing here reports one, so the process sat that
// long after the last test. A different user stops it, as a sign-out does.
after(() => { useStore.getState().setUser({ id: 'after-all-tests' }); });
const { shortcutBus } = await import('../utils/shortcutBus.js');
const { flushUndoables } = await import('../utils/undoableAction.js');
const { resolveConversationSelection } = await import('../utils/conversation.js');
const { openAdjacentRow, advanceSelectionAfterRemoval } = await import('../utils/listSelection.js');
const MessageList = (await import('./MessageList.jsx')).default;
const MessagePane = (await import('./MessagePane.jsx')).default;
const CommandPalette = (await import('./CommandPalette.jsx')).default;

const ACCOUNT = { id: 'acct-1', email_address: 'a@example.com', name: 'A', color: '#6366f1', include_in_unified_inbox: true };
const MESSAGE = {
  id: 'msg-1', account_id: 'acct-1', folder: 'INBOX', uid: 1,
  subject: 'Draggable subject', snippet: 'preview text', message_id: '<m1@example.com>',
  from_name: 'Sender', from_address: 's@example.com', date: new Date().toISOString(),
  is_read: false, is_starred: false, is_deleted: false, has_attachments: false,
};

// A conversation row: threading renders these through ThreadRow instead of MessageRow.
const THREAD = { ...MESSAGE, id: 'msg-2', thread_id: 'thr-1', message_count: 3, unread_count: 2 };

let container, root;

// Mount fresh for each scenario. MessageList refetches on mount and overwrites anything seeded
// in the store, so the fixture is served through fetch rather than set as state.
async function mount({ rows, threadedView, folder = 'INBOX', accountId = 'acct-1', accounts = [ACCOUNT], pane = false, palette = false }) {
  SERVED = rows;
  if (root) await React.act(async () => root.unmount());
  container = dom.window.document.getElementById('root');
  useStore.setState({
    accounts, accountsReady: true,
    selectedAccountId: accountId, selectedFolder: folder,
    messages: rows, messagesTotal: rows.length, hasMoreMessages: false, loadingMessages: false,
    searchQuery: '', threadedView,
    folders: { 'acct-1': [{ path: 'INBOX', name: 'INBOX' }, { path: 'Archive', name: 'Archive' }, { path: 'Drafts', name: 'Drafts', special_use: '\\Drafts' }] },
  });
  await React.act(async () => {
    root = createRoot(container);
    root.render(pane ? React.createElement(React.Fragment, null, React.createElement(MessageList), React.createElement(MessagePane), palette && React.createElement(CommandPalette, { open: true, onClose() {} })) : React.createElement(MessageList));
  });
}

const draggableIn = (msgid) => {
  const row = container.querySelector(`[data-msgid="${msgid}"]`);
  assert.ok(row, `expected a row for ${msgid}`);
  return row.querySelector('[draggable]');
};

test('Superhuman cursor moves without opening or reading and opens the highlighted row', async (t) => {
  t.after(async () => { if (root) await React.act(async () => root.unmount()); root = null; useStore.setState({ layout: 'comfortable', selectedMessageId: null }); });
  const rows = [MESSAGE, { ...MESSAGE, id: 'msg-cursor-2', uid: 2, message_id: '<m2@example.com>' }];
  useStore.setState({ layout: 'superhuman', selectedMessageId: null, lastViewedMessageId: null });
  await mount({ rows, threadedView: false });
  CALLS = [];
  await React.act(async () => { shortcutBus.emit('nextMessage'); shortcutBus.emit('nextMessage'); });
  assert.equal(useStore.getState().selectedMessageId, null);
  assert.equal(useStore.getState().lastViewedMessageId, null);
  assert.equal(useStore.getState().messages[1].is_read, false);
  assert.equal(CALLS.filter(c => /bulk-read|\/body|\/thread/.test(c.path)).length, 0);
  await React.act(async () => { shortcutBus.emit('openMessage'); });
  assert.equal(useStore.getState().selectedMessageId, 'msg-cursor-2');
  await React.act(async () => root.unmount());
  root = null;
  useStore.setState({ layout: 'comfortable', selectedMessageId: null });
});

test('Superhuman cursor follows a pointer-selected reader after returning to the list', async (t) => {
  t.after(async () => { if (root) await React.act(async () => root.unmount()); root = null; useStore.setState({ layout: 'comfortable', selectedMessageId: null }); });
  const rows = [MESSAGE, { ...MESSAGE, id: 'msg-pointer-2', uid: 2, message_id: '<pointer@example.com>' }];
  useStore.setState({ layout: 'superhuman', selectedMessageId: null, lastViewedMessageId: null });
  await mount({ rows, threadedView: false });
  await React.act(async () => shortcutBus.emit('nextMessage'));
  await React.act(async () => useStore.getState().setSelectedMessage(rows[1].id));
  await React.act(async () => useStore.getState().setSelectedMessage(null));
  await React.act(async () => shortcutBus.emit('openMessage'));
  assert.equal(useStore.getState().selectedMessageId, rows[1].id);
  await React.act(async () => root.unmount());
  root = null;
  useStore.setState({ layout: 'comfortable', selectedMessageId: null });
});

test('Superhuman shows the category tabs when categorization is on, and the cursor walks the chosen category', async (t) => {
  const original = useStore.getState();
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    root = null; ROUTES = {};
    useStore.setState({ layout: original.layout, categorizationEnabled: original.categorizationEnabled, activeCategory: original.activeCategory, selectedMessageId: null });
  });
  const primary = [{ ...MESSAGE, id: 'cat-p1', message_id: '<cat-p1@example.com>' }];
  const social = [1, 2, 3].map(n => ({ ...MESSAGE, id: `cat-s${n}`, uid: n, message_id: `<cat-s${n}@example.com>`, category: 'social' }));
  const tab = cat => [...container.querySelectorAll('button')].find(b => b.textContent.startsWith(`messageList.categories.${cat}`));
  useStore.setState({ layout: 'superhuman', categorizationEnabled: true, activeGtdTab: null, selectedMessageId: null, lastViewedMessageId: null });
  await mount({ rows: primary, threadedView: false });
  assert.ok(tab('primary') && tab('social'), 'the native category tabs sit above the rows');
  assert.ok(container.querySelector('.mail-inline-rows'));
  SERVED = social;
  CALLS = [];
  await React.act(async () => { tab('social').click(); });
  assert.ok(CALLS.some(c => c.path.includes('/mail/messages?') && c.path.includes('category=social')), JSON.stringify(CALLS.map(c => c.path)));
  assert.ok(container.querySelector('[data-msgid="cat-s3"]'));
  await React.act(async () => { shortcutBus.emit('nextMessage'); shortcutBus.emit('nextMessage'); });
  assert.equal(useStore.getState().selectedMessageId, null, 'the cursor only highlights');
  await React.act(async () => { shortcutBus.emit('openMessage'); });
  assert.equal(useStore.getState().selectedMessageId, 'cat-s2');
});

test('Superhuman reader follows the displayed GTD section and returns its visible origin', async (t) => {
  const original = useStore.getState();
  const inbox = [MESSAGE, { ...MESSAGE, id: 'inbox-2', uid: 2, message_id: '<inbox-2@example.com>' }];
  const todo = [1, 2, 3].map(n => ({ ...MESSAGE, id: `todo-${n}`, uid: n, message_id: `<todo-${n}@example.com>`, is_read: true }));
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    root = null; ROUTES = {};
    useStore.setState({ layout: original.layout, openCompose: original.openCompose, selectedMessageId: null, activeGtdTab: null, gtdSections: null, enabledPlugins: original.enabledPlugins });
  });
  useStore.setState({ layout: 'superhuman', selectedMessageId: null, lastViewedMessageId: null });
  await mount({ rows: inbox, threadedView: false, accounts: [{ ...ACCOUNT, gtd_enabled: true }] });
  for (const row of todo) ROUTES[`/mail/messages/${row.id}`] = [200, row];
  await React.act(async () => useStore.setState({ enabledPlugins: ['gtd'], activeGtdTab: 'todo', gtdSections: { todo: { threads: todo } } }));
  assert.ok(container.querySelector('[data-gtd-rowid="todo-1"]'));
  assert.equal(container.querySelector('[data-msgid="todo-1"]'), null);
  CALLS = [];
  await React.act(async () => { shortcutBus.emit('nextMessage'); shortcutBus.emit('nextMessage'); });
  assert.equal(useStore.getState().selectedMessageId, null);
  assert.deepEqual(CALLS.filter(c => c.path.includes('/mail/')), [], `browsing sends no mail requests: ${JSON.stringify(CALLS)}`);
  await React.act(async () => { shortcutBus.emit('openMessage'); });
  assert.equal(useStore.getState().selectedMessageId, 'todo-2');
  for (const [event, expected] of [['nextMessage', 'todo-3'], ['nextMessage', 'todo-1'], ['prevMessage', 'todo-3']]) {
    await React.act(async () => { shortcutBus.emit(event); });
    assert.equal(useStore.getState().selectedMessageId, expected);
  }
  assert.equal(CALLS.some(c => c.path.includes('/mail/messages/inbox-2') || (c.path.includes('bulk-read') && JSON.stringify(c.body).includes('msg-1'))), false, JSON.stringify(CALLS));
  await React.act(async () => useStore.getState().setSelectedMessage(null));
  assert.equal(container.querySelector('[data-gtd-rowid="todo-3"]')?.style.background, 'var(--accent-glow)');
  await React.act(async () => useStore.getState().setSelectedMessage('outside-collection'));
  CALLS = [];
  await React.act(async () => { shortcutBus.emit('nextMessage'); shortcutBus.emit('prevMessage'); });
  assert.equal(useStore.getState().selectedMessageId, 'outside-collection');
  assert.deepEqual(CALLS.filter(c => c.path.includes('/mail/')), []);
});

test('Superhuman Enter opens the highlighted draft', async (t) => {
  const original = useStore.getState();
  const rows = [1, 2].map(n => ({ ...MESSAGE, id: `key-draft-${n}`, message_id: `<key-draft-${n}@example.com>`, folder: 'Drafts', uid: n, is_read: true }));
  const opened = [];
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    root = null; ROUTES = {};
    useStore.setState({ layout: original.layout, openCompose: original.openCompose, selectedMessageId: null, notifications: [] });
  });
  useStore.setState({ layout: 'superhuman', selectedMessageId: null, lastViewedMessageId: null, openCompose: data => opened.push(data) });
  await mount({ rows, threadedView: false, folder: 'Drafts' });
  await React.act(async () => useStore.setState({ selectedMessageId: null, lastViewedMessageId: null }));
  CALLS = [];
  ROUTES = { '/mail/messages/key-draft-2/body?remoteImages=1': [200, { html: '<p>draft body</p>' }], '/mail/messages/key-draft-2/bcc': [200, { bcc: [{ email: 'bcc@example.com' }] }] };
  await React.act(async () => { shortcutBus.emit('nextMessage'); shortcutBus.emit('nextMessage'); });
  await React.act(async () => { shortcutBus.emit('openMessage'); });
  assert.equal(opened.length, 1, JSON.stringify(CALLS));

});

describe('MessageList — drag source (#130)', () => {
  test('an ordinary message row is draggable', async () => {
    await mount({ rows: [MESSAGE], threadedView: false });
    const el = draggableIn('msg-1');
    assert.ok(el, 'expected a draggable element inside the message row');
    assert.equal(el.getAttribute('draggable'), 'true');
  });

  test('a conversation row is draggable too', async () => {
    // The actual #130 bug. Threading renders rows through ThreadRow, which had no draggable
    // attribute and no onDragStart, so with conversations on nothing could be dragged and the
    // browser fell back to selecting the row's text. Asserting only on the non-threaded row
    // is what let this pass while the feature was broken for anyone using threading.
    await mount({ rows: [THREAD], threadedView: true });
    const el = draggableIn('msg-2');
    assert.ok(el, 'expected a conversation row to be draggable');
    assert.equal(el.getAttribute('draggable'), 'true');
  });
});

// iPads report a coarse primary pointer at every width but are 810 px and wider, so the list took
// the desktop path: no swipe actions, and press-and-hold lifted the row for drag-and-drop (#873).
describe('MessageList — touch rows on a tablet at desktop width (#873)', () => {
  const desktopMatchMedia = dom.window.matchMedia;
  beforeEach(() => {
    dom.window.matchMedia = (q) => ({ matches: q === '(pointer: coarse)', addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
    globalThis.matchMedia = dom.window.matchMedia;
  });
  afterEach(() => {
    dom.window.matchMedia = desktopMatchMedia;
    globalThis.matchMedia = desktopMatchMedia;
  });

  const touch = (el, type, x, y) => {
    const ev = new dom.window.Event(type, { bubbles: true, cancelable: true });
    const touches = type === 'touchend' ? [] : [{ clientX: x, clientY: y }];
    Object.defineProperty(ev, 'touches', { value: touches });
    el.dispatchEvent(ev);
  };

  for (const [label, rows, threadedView, id] of [
    // Own ids: the swipe marks the row read, and that optimistic state would follow msg-1 into
    // later tests.
    ['a message row', [{ ...MESSAGE, id: 'touch-1', uid: 71 }], false, 'touch-1'],
    ['a conversation row', [{ ...THREAD, id: 'touch-2', uid: 72, thread_id: 'thr-touch' }], true, 'touch-2'],
  ]) {
    test(`${label} is not draggable and swipes right to mark read`, async () => {
      await mount({ rows, threadedView });
      const el = draggableIn(id);
      assert.equal(el.getAttribute('draggable'), 'false');
      assert.equal(el.style.touchAction, 'pan-y', 'expected the swipe handlers to be attached');
      CALLS = [];
      await React.act(async () => {
        touch(el, 'touchstart', 100, 20);
        touch(el, 'touchmove', 140, 22);
        touch(el, 'touchmove', 200, 24);
        touch(el, 'touchend', 0, 0);
      });
      await React.act(async () => { await new Promise(r => setTimeout(r, 0)); });
      assert.ok(CALLS.some(c => c.method !== 'GET' && /read/i.test(c.path + JSON.stringify(c.body))),
        `expected a mark-read request, got ${JSON.stringify(CALLS.map(c => [c.method, c.path]))}`);
    });
  }

  test('a desktop with a mouse keeps drag-and-drop and no swipe handlers', async () => {
    dom.window.matchMedia = desktopMatchMedia;
    globalThis.matchMedia = desktopMatchMedia;
    await mount({ rows: [MESSAGE], threadedView: false });
    const el = draggableIn('msg-1');
    assert.equal(el.getAttribute('draggable'), 'true');
    assert.equal(el.style.touchAction, '');
  });
});

// The server never groups the Snoozed view (#269): each snoozed message is its own row with when it
// comes back. Drawn as conversation rows, with conversations on, unread mail showed as read and the
// rows of one snoozed conversation shared a key.
describe('MessageList — the Snoozed view with conversations on', () => {
  test('lists each snoozed message on its own, with when it comes back', async () => {
    const until = new Date(Date.now() + 86_400_000).toISOString();
    const a = { ...MESSAGE, id: 'sz-a', folder: 'Snoozed', thread_id: 'thr-s', snooze_until: until };
    const b = { ...MESSAGE, id: 'sz-b', folder: 'Snoozed', thread_id: 'thr-s', snooze_until: until, message_id: '<m2@example.com>' };
    await mount({ rows: [a, b], threadedView: true, folder: 'Snoozed' });
    assert.ok(container.querySelector('[data-msgid="sz-a"]') && container.querySelector('[data-msgid="sz-b"]'), 'both rows');
    const shown = container.querySelectorAll('[title^="messageList.snoozedUntil"]').length;
    assert.equal(shown, 2, 'each row says when it comes back');
    // Unread, so the sender is bold; a conversation row read that from a count this view lacks.
    const sender = [...container.querySelector('[data-msgid="sz-a"]').querySelectorAll('*')]
      .find(el => el.children.length === 0 && el.textContent === 'Sender');
    assert.ok(sender, 'the sender is shown');
    assert.equal(sender.style.fontWeight, '600', 'and shown unread');
  });
});

describe('MessageList — selected-row shortcuts', () => {
  test('mark unread updates a selected GTD rail copy and its section row', async () => {
    await mount({ rows: [MESSAGE], threadedView: false });
    const rail = { ...MESSAGE, id: 'rail-copy', message_id: '<rail@example.com>', is_read: true };
    await React.act(async () => {
      useStore.setState({ gtdSections: { reference: { threads: [rail] } } });
      useStore.getState().setSelectedMessage(rail.id);
    });
    await React.act(async () => { shortcutBus.emit('markUnread'); });
    assert.equal(useStore.getState().gtdSections.reference.threads[0].is_read, false);
    await React.act(async () => { useStore.setState({ gtdSections: null, selectedMessageId: null }); });
  });

  test('forward and Reply All act on the selected row; no selection does nothing', async () => {
    await mount({ rows: [MESSAGE], threadedView: false });
    const drafts = [];
    useStore.setState({ openCompose: draft => drafts.push(draft) });
    await React.act(async () => { useStore.getState().setSelectedMessage('msg-1'); });
    await React.act(async () => { shortcutBus.emit('forward'); await new Promise(r => setTimeout(r, 10)); });
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].isForward, true);
    assert.equal(useStore.getState().selectedMessageId, 'msg-1');
    await React.act(async () => { shortcutBus.emit('replyAllFromSelection'); await new Promise(r => setTimeout(r, 10)); });
    assert.equal(drafts.length, 2);
    assert.equal(drafts[1].isReplyAll, true);
    useStore.getState().setSelectedMessage(null);
    await React.act(async () => { shortcutBus.emit('forward'); shortcutBus.emit('replyAllFromSelection'); await new Promise(r => setTimeout(r, 10)); });
    assert.equal(drafts.length, 2);
  });
});

// Deleting a conversation row sends what the thread route returns to bulk-delete, which expunges a
// copy already in Trash. The route marks that copy in_trash; this account's folder list has not
// loaded and INBOX.Trash goes by no name the client knows, so only the mark leaves it alone. The ids
// are this test's own: the delete guards are module state and would hide THREAD from later tests.
describe('MessageList — deleting a conversation leaves its copy in Trash', () => {
  test('the bulk-delete request leaves out the copy the thread route marks in_trash', async () => {
    const row = { ...THREAD, id: 'tr-new', message_id: '<tr-new@example.com>', thread_id: 'thr-tr' };
    ROUTES['/mail/thread?id=thr-tr&folder=INBOX'] = [200, { messages: [
      { ...MESSAGE, id: 'tr-old', folder: 'INBOX.Trash', message_id: '<tr-old@example.com>', thread_id: 'thr-tr', in_trash: true },
      { ...MESSAGE, id: 'tr-new', message_id: '<tr-new@example.com>', thread_id: 'thr-tr', in_trash: false },
      { ...MESSAGE, id: 'tr-reply', folder: 'Sent', message_id: '<tr-reply@example.com>', thread_id: 'thr-tr', in_trash: false },
    ] }];
    await mount({ rows: [row], threadedView: true });
    await React.act(async () => {
      useStore.setState({ folders: {}, notifications: [] });
      useStore.getState().setSelectedMessage(row.id);
    });
    CALLS = [];
    await React.act(async () => { shortcutBus.emit('delete'); await new Promise(r => setTimeout(r, 30)); });
    // Unmounting sends the pending delete at once instead of after the undo window. Its undo toast
    // would otherwise be the first thing the Ctrl+Z test below undoes.
    await React.act(async () => root.unmount());
    root = null;
    await React.act(async () => {
      useStore.setState({ selectedMessageId: null, notifications: [] });
      await new Promise(r => setTimeout(r, 30));
    });
    const request = CALLS.find(c => c.path.endsWith('/mail/messages/bulk-delete'));
    assert.ok(request, 'expected a bulk-delete request');
    assert.deepEqual(request.body.ids.sort(), ['tr-new', 'tr-reply']);
  });
});

describe('MessageList — modifier-click enters multi-select (#220)', () => {
  // Before this, modifiers only worked once ALREADY in selection mode; entering it took the
  // avatar or the toolbar button. A Ctrl/Cmd- or Shift-click on a row must now enter it in
  // one action, seeded with the open message as anchor, instead of opening the clicked mail.
  const M2 = { ...MESSAGE, id: 'msg-b', uid: 2, message_id: '<m2@example.com>', subject: 'Second' };
  const M3 = { ...MESSAGE, id: 'msg-c', uid: 3, message_id: '<m3@example.com>', subject: 'Third' };
  // Checked and unchecked checkboxes draw the same polyline; stroke-width 3 vs 2.5 is what
  // distinguishes a CHECKED row's checkmark.
  const CHECK = 'svg[stroke-width="3"] polyline[points="20 6 9 17 4 12"]';

  const clickRow = async (msgid, init = {}) => {
    // The click handler sits on the inner draggable element, and DOM events bubble upward,
    // so the dispatch has to start there, not on the [data-msgid] wrapper.
    const row = container.querySelector(`[data-msgid="${msgid}"]`);
    assert.ok(row, `expected a row for ${msgid}`);
    const target = row.querySelector('[draggable]') || row;
    await React.act(async () => {
      target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
    });
  };
  const checkedRows = () => [...container.querySelectorAll('[data-msgid]')]
    .filter(r => r.querySelector(CHECK)).map(r => r.getAttribute('data-msgid'));

  test('ctrl-click seeds {open message, clicked row} and does not open the clicked mail', async () => {
    await mount({ rows: [MESSAGE, M2, M3], threadedView: false });
    await React.act(async () => { useStore.getState().setSelectedMessage('msg-1'); });

    await clickRow('msg-c', { ctrlKey: true });

    assert.equal(useStore.getState().selectedMessageId, 'msg-1'); // clicked mail did NOT open
    assert.deepEqual(checkedRows().sort(), ['msg-1', 'msg-c']);   // anchor + clicked selected
  });

  test('shift-click seeds the whole range from the open message', async () => {
    await mount({ rows: [MESSAGE, M2, M3], threadedView: false });
    await React.act(async () => { useStore.getState().setSelectedMessage('msg-1'); });

    await clickRow('msg-c', { shiftKey: true });

    assert.deepEqual(checkedRows().sort(), ['msg-1', 'msg-b', 'msg-c']);
  });

  test('threaded view: ctrl-click on a ThreadRow enters selection too', async () => {
    // The browser smoke caught ThreadRow missing the modifier branch — dev defaults to
    // conversations on, so every earlier assertion here (threadedView: false) passed while
    // the shipped default was broken. Conversations render through ThreadRow, not MessageRow.
    const T1 = { ...MESSAGE, id: 'thr-a', thread_id: 't-a', message_count: 2, unread_count: 1 };
    const T2 = { ...MESSAGE, id: 'thr-b', uid: 9, message_id: '<t2@example.com>', thread_id: 't-b', message_count: 3, unread_count: 0 };
    await mount({ rows: [T1, T2], threadedView: true });
    await React.act(async () => { useStore.getState().setSelectedMessage('thr-a'); });

    await clickRow('thr-b', { ctrlKey: true });

    assert.deepEqual(checkedRows().sort(), ['thr-a', 'thr-b']);
  });

  test('a plain click still just opens the message', async () => {
    await mount({ rows: [MESSAGE, M2], threadedView: false });
    await clickRow('msg-b');
    assert.equal(useStore.getState().selectedMessageId, 'msg-b');
    assert.deepEqual(checkedRows(), []); // no selection mode entered
  });
});

describe('MessageList — Ctrl+Z undo shortcut (#449)', () => {
  // The shortcut runs the same onUndo the visible toast button runs, newest first, and is
  // a no-op once nothing is pending — the keyboard can never undo more than the toasts offer.
  test('undoAction fires the newest pending undo, then the next, then nothing', async () => {
    await mount({ rows: [MESSAGE], threadedView: false });
    const undone = [];
    await React.act(async () => {
      useStore.getState().addNotification({ title: 'older', onUndo: () => undone.push('older') });
      useStore.getState().addNotification({ title: 'newer', onUndo: () => undone.push('newer') });
    });

    await React.act(async () => { shortcutBus.emit('undoAction'); });
    assert.deepEqual(undone, ['newer']);
    assert.deepEqual(useStore.getState().notifications.filter(n => n.onUndo).map(n => n.title), ['older']);

    await React.act(async () => { shortcutBus.emit('undoAction'); });
    await React.act(async () => { shortcutBus.emit('undoAction'); }); // nothing left — no throw, no change
    assert.deepEqual(undone, ['newer', 'older']);
  });
});

describe('MessageList — undo bar length', () => {
  // Undo send holds a message for 10 s, longer than the standard window, and its bar must stay
  // up (and its progress run) for exactly that long, or Undo vanishes while it would still work.
  test('a bar lasts as long as its notification asks, the rest the standard window', async () => {
    await mount({ rows: [MESSAGE], threadedView: false });
    await React.act(async () => {
      useStore.setState({ notifications: [] });
      useStore.getState().addNotification({ title: 'standard', onUndo: () => {} });
      useStore.getState().addNotification({ title: 'held send', onUndo: () => {}, undoMs: 9876 });
    });
    const progress = [...container.querySelectorAll('div')]
      .map(el => el.style.animation)
      .filter(a => a.startsWith('action-bar-progress'));
    // "<duration> linear <delay> forwards": the delay is what of the window has already gone
    // (negative), which for a bar raised just now is nothing, or a millisecond or two.
    const parsed = progress.map(a => a.match(/^action-bar-progress (\d+)ms linear (-?\d+)ms forwards$/));
    assert.ok(parsed.every(Boolean), progress.join(' | '));
    assert.deepEqual(parsed.map(m => Number(m[1])).sort((a, b) => a - b), [4500, 9876]);
    assert.ok(parsed.every(m => Number(m[2]) <= 0 && Number(m[2]) > -50), progress.join(' | '));
    await React.act(async () => { useStore.setState({ notifications: [] }); });
  });
});

describe('MessageList — configurable hover quick actions (#440)', () => {
  // The stubbed t() returns key paths, so button titles ARE their i18n keys here.
  const TITLES = {
    markRead: 'contextMenu.markRead', star: 'contextMenu.star',
    archive: 'shortcuts.actions.archive.label', snooze: 'contextMenu.snooze.label',
    delete: 'common.delete', move: 'contextMenu.moveToFolder',
  };
  const hoverTitles = async (msgid) => {
    const row = container.querySelector(`[data-msgid="${msgid}"]`);
    assert.ok(row, `expected a row for ${msgid}`);
    await React.act(async () => {
      row.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }));
    });
    return [...row.querySelectorAll('button[title]')].map(b => b.getAttribute('title'));
  };

  test('the configured set picks which buttons render, in canonical order', async () => {
    await mount({ rows: [MESSAGE], threadedView: false });
    await React.act(async () => { useStore.setState({ hoverActionSet: ['archive', 'snooze', 'delete'] }); });
    const titles = await hoverTitles('msg-1');
    assert.deepEqual(titles, [TITLES.archive, TITLES.snooze, TITLES.delete]);
  });

  test('the default set is the pre-#440 cluster exactly', async () => {
    await mount({ rows: [MESSAGE], threadedView: false });
    await React.act(async () => { useStore.setState({ hoverActionSet: ['markRead', 'star', 'delete', 'move'] }); });
    const titles = await hoverTitles('msg-1');
    assert.deepEqual(titles, [TITLES.markRead, TITLES.star, TITLES.delete, TITLES.move]);
  });
});

describe('MessageList — reopening a saved draft keeps its Bcc', () => {
  // The Bcc lives only in the draft on the server, and saving a reopened draft replaces that copy.
  // Compose used to open with an empty Bcc, so the next save erased the recipients for good.
  const DRAFT = { ...MESSAGE, id: 'draft-1', folder: 'Drafts', uid: 7, is_read: true, subject: 'Draft subject',
    to_addresses: [{ name: '', email: 'alice@example.com' }], cc_addresses: [],
    in_reply_to: '<parent@example.com>', thread_references: '<root@example.com> <parent@example.com>' };

  const openDraft = async ({ bcc, body = { html: '<p>hello</p>', text: 'hello' }, draft = DRAFT }) => {
    ROUTES = { '/mail/messages/draft-1/body?remoteImages=1': [200, body], '/mail/messages/draft-1/bcc': bcc };
    const opened = [];
    await React.act(async () => { useStore.setState({ openCompose: d => opened.push(d), notifications: [], selectedMessageId: null }); });
    await mount({ rows: [draft], threadedView: false, folder: 'Drafts' });
    const row = container.querySelector('[data-msgid="draft-1"]');
    assert.ok(row, 'expected a row for the draft');
    await React.act(async () => {
      (row.querySelector('[draggable]') || row).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 10));
    });
    ROUTES = {};
    return opened;
  };

  test('compose opens with the Bcc, as recipients rather than text to re-split', async () => {
    const bcc = [{ name: 'Doe, Jane', email: 'jane@example.com' }];
    const opened = await openDraft({ bcc: [200, { bcc }] });
    assert.equal(opened.length, 1);
    assert.equal(opened[0].draftUid, 7);
    assert.deepEqual(opened[0].bcc, bcc);
    assert.equal(opened[0].inReplyTo, DRAFT.in_reply_to);
    assert.equal(opened[0].references, DRAFT.thread_references);
  });

  // Saving replaces the draft and compose saves no attachments, so compose has to know about them:
  // it then sends them from the draft's own parts and refuses to save over it.
  test('a draft with attachments hands compose its parts', async () => {
    const opened = await openDraft({ bcc: [200, { bcc: [] }], draft: { ...DRAFT, has_attachments: true },
      body: { html: '<p>hello</p>', attachments: [{ part: '2', filename: 'report.pdf', size: 1200 }] } });
    assert.equal(opened.length, 1);
    assert.equal(opened[0].externalAttachments.length, 1);
    assert.deepEqual(opened[0].forwardedAttachments, [{ messageId: 'draft-1', part: '2', filename: 'report.pdf', size: 1200 }]);
    assert.equal(opened[0].unresolvedExternalAttachments, false);
  });

  test('a draft flagged with attachments that are not listed cannot be saved over', async () => {
    const opened = await openDraft({ bcc: [200, { bcc: [] }], draft: { ...DRAFT, has_attachments: true },
      body: { html: '<p>hello</p>', attachments: [] } });
    assert.equal(opened[0].unresolvedExternalAttachments, true);
  });

  test('a draft without attachments stays an ordinary draft', async () => {
    const opened = await openDraft({ bcc: [200, { bcc: [] }] });
    assert.deepEqual(opened[0].externalAttachments, []);
    assert.deepEqual(opened[0].forwardedAttachments, []);
    assert.equal(opened[0].unresolvedExternalAttachments, false);
  });

  test('a draft whose Bcc cannot be read opens read-only, with an error, never in compose', async () => {
    const opened = await openDraft({ bcc: [502, { error: "Could not read this draft's Bcc recipients from the mail server." }] });
    assert.equal(opened.length, 0);
    assert.equal(useStore.getState().selectedMessageId, 'draft-1');
    assert.ok(useStore.getState().notifications.some(n => n.type === 'error' && n.title === 'messageList.draftBcc.failTitle'));
    await React.act(async () => { useStore.setState({ selectedMessageId: null, notifications: [] }); });
  });
});

describe('MessageList — bulk move picker offers Recent and Favorites (#551)', () => {
  // The single-message pickers list recent and favorite folders above the full list; the bulk
  // picker listed only the full list. Both now read the same helpers.
  const M2 = { ...MESSAGE, id: 'msg-b', uid: 2, message_id: '<m2@example.com>', subject: 'Second' };
  const FOLDERS = [
    { path: 'INBOX', name: 'INBOX' },
    { path: 'Archive', name: 'Archive' },
    { path: 'Work/Receipts', name: 'Receipts' },
    { path: 'Clients', name: 'Clients' },
  ];

  // Selection by modifier-click is desktop-only, so a phone test selects first and then
  // narrows the window through the matchMedia listener useMobile subscribes to.
  const openBulkPicker = async ({ phone = false } = {}) => {
    const listeners = new Set();
    const desktopMatchMedia = dom.window.matchMedia;
    dom.window.matchMedia = () => ({ matches: false, addEventListener: (_, h) => listeners.add(h), removeEventListener: (_, h) => listeners.delete(h), addListener() {}, removeListener() {} });
    try {
      await mount({ rows: [MESSAGE, M2], threadedView: false });
    } finally {
      dom.window.matchMedia = desktopMatchMedia;
    }
    useStore.setState({
      recentFolders: [{ accountId: 'acct-1', path: 'Archive' }, { accountId: 'other', path: 'Clients' }],
      favoriteFolders: [{ accountId: 'acct-1', path: 'Work/Receipts', label: 'Tax 2026' }, { accountId: 'acct-1', path: 'Archive' }],
    });
    ROUTES = { '/accounts/acct-1/folders': [200, FOLDERS] };
    await React.act(async () => { useStore.getState().setSelectedMessage('msg-1'); });
    const row = container.querySelector('[data-msgid="msg-b"]');
    await React.act(async () => {
      (row.querySelector('[draggable]') || row).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
    });
    if (phone) await React.act(async () => { for (const h of listeners) h({ matches: true }); });
    const moveBtn = container.querySelector('[title="messageList.moveToFolder"]');
    assert.ok(moveBtn, 'expected the bulk Move button');
    await React.act(async () => { moveBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
  };
  // The picker's rows in order: section headings as "# key", folders by their label text.
  const pickerLines = () => {
    const input = [...container.ownerDocument.querySelectorAll('input')].find(i => i.placeholder === 'contextMenu.folders.search');
    assert.ok(input, 'expected the picker search box');
    const list = input.parentElement.nextElementSibling;
    return [...list.children].map(el => el.tagName === 'BUTTON' ? el.textContent.trim()
      : el.textContent.trim() ? `# ${el.textContent.trim()}` : '---');
  };

  test('lists Recent, then Favorites without repeats, then every folder but the current one', async () => {
    await openBulkPicker();
    assert.deepEqual(pickerLines(), [
      '# contextMenu.folders.recent', 'Archive', '---',
      '# contextMenu.folders.favorites', 'Tax 2026', '---',
      '# messageList.moveToFolder', 'Archive', 'Work / Receipts', 'Clients',
    ]);
  });

  test('the phone bottom sheet lists the same sections, then the full list under Folders', async () => {
    await openBulkPicker({ phone: true });
    assert.deepEqual(pickerLines(), [
      '# contextMenu.folders.recent', 'Archive',
      '# contextMenu.folders.favorites', 'Tax 2026',
      '# messageList.foldersHeading', 'Archive', 'Work / Receipts', 'Clients',
    ]);
  });

  test('a search shows only the matching folders, without the sections', async () => {
    await openBulkPicker();
    const input = [...container.ownerDocument.querySelectorAll('input')].find(i => i.placeholder === 'contextMenu.folders.search');
    await React.act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, 'arch');
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    assert.deepEqual(pickerLines(), ['Archive']);
  });
});

describe('MessageList reply draft indicators', () => {
  test('renders the action in both message and collapsed conversation rows', async () => {
    for (const [row, threadedView] of [[MESSAGE, false], [THREAD, true]]) {
      useStore.setState({ replyDrafts: { [row.id]: { exists: true } } });
      await mount({ rows: [row], threadedView });
      assert.ok(container.querySelector(`[data-msgid="${row.id}"] [aria-label="Open reply draft"]`));
    }
  });
  test('hides indicators outside the inbox', async () => {
    useStore.setState({ replyDrafts: { [MESSAGE.id]: { exists: true } } });
    await mount({ rows: [{ ...MESSAGE, folder: 'Archive' }], threadedView: false, folder: 'Archive' });
    assert.equal(container.querySelector('[aria-label="Open reply draft"]'), null);
  });
});

describe('plugin row metadata', () => {
  test('shows GTD chips on flat and threaded inbox rows only for activated accounts', async () => {
    await import('../plugins/gtd/index.jsx');
    const { patchGtdMetadata, clearGtdMetadata } = await import('../plugins/gtd/metadataStore.js');
    try {
      for (const [row, threadedView] of [[MESSAGE, false], [THREAD, true]]) {
        await mount({ rows: [row], threadedView });
        await React.act(async () => {
          useStore.setState({ accounts: [{ ...ACCOUNT, gtd_enabled: true }], enabledPlugins: ['gtd'], activeGtdTab: null });
          patchGtdMetadata(row, 'todo', row.date);
        });
        assert.ok(container.querySelector(`[data-msgid="${row.id}"] [aria-label="gtd.state.todo"]`));
        await React.act(async () => { useStore.setState({ enabledPlugins: [] }); });
        assert.equal(container.querySelector('[aria-label="gtd.state.todo"]'), null);
        await React.act(async () => {
          useStore.setState({ enabledPlugins: ['gtd'], accounts: [ACCOUNT] });
        });
        assert.equal(container.querySelector('[aria-label="gtd.state.todo"]'), null);
      }
    } finally {
      await React.act(async () => { clearGtdMetadata(); useStore.setState({ enabledPlugins: [], accounts: [ACCOUNT] }); });
    }
  });
});

describe('MessageList — a conversation another account also received (#476)', () => {
  // One email delivered to two of the reader's accounts is two mailbox items, and the thread
  // route returns both so the conversation can show them. In acct-1's own view its row
  // stands for acct-1's copies only, so that is all a conversation action may touch.
  // Each test uses its own thread number: the read and delete guards are module state. The thread
  // route marks every message is_draft.
  const ACCOUNT_B = { ...ACCOUNT, id: 'acct-2', email_address: 'b@example.com', name: 'B' };
  const conversation = (n, { unified = false } = {}) => {
    const date = new Date(Date.now() - n * 60_000).toISOString();
    const older = { ...MESSAGE, id: `a-old-${n}`, uid: 100 + n, message_id: `<old-${n}@example.com>`, thread_id: `thr-${n}`, date: new Date(Date.now() - n * 60_000 - 3_600_000).toISOString() };
    const newest = { ...MESSAGE, id: `a-new-${n}`, uid: 200 + n, message_id: `<new-${n}@example.com>`, thread_id: `thr-${n}`, date };
    const copy = { ...newest, id: `b-new-${n}`, account_id: 'acct-2' };
    ROUTES[`/mail/thread?id=thr-${n}&folder=INBOX${unified ? '&unified=true' : ''}`] = [200, { messages: [older, newest, copy].map(m => ({ ...m, is_draft: false })) }];
    return { ...newest, message_count: 2, unread_count: 2 };
  };
  const settle = () => React.act(async () => { await new Promise(r => setTimeout(r, 30)); });
  // ThreadRow shows its hover cluster from the header's onMouseEnter, so the event starts there.
  const hoverClick = async (msgid, title) => {
    const header = container.querySelector(`[data-msgid="${msgid}"] [draggable]`);
    await React.act(async () => { header.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true })); });
    const button = container.querySelector(`[data-msgid="${msgid}"] button[title="${title}"]`);
    assert.ok(button, `expected a ${title} button on ${msgid}`);
    await React.act(async () => { button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await settle();
  };
  const idsSentTo = pattern => CALLS.filter(c => pattern.test(c.path)).flatMap(c => c.body?.ids || []).sort();
  // Unmounting sends a pending delete at once instead of after the 4.5 s undo window. Its undo
  // toast is dropped too, or the next mount renders it with a timer that outlives the file.
  const flushDeletes = async () => {
    await React.act(async () => root.unmount());
    root = null;
    useStore.setState({ notifications: [] });
    await settle();
    const single = CALLS.filter(c => c.method === 'DELETE').map(c => c.path.split('/').pop());
    return [...idsSentTo(/bulk-delete/), ...single].sort();
  };
  const start = async (rows, opts = {}) => {
    await mount({ rows, threadedView: true, accounts: [ACCOUNT, ACCOUNT_B], ...opts });
    await React.act(async () => { useStore.setState({ hoverQuickActions: true, hoverActionSet: ['markRead', 'star', 'delete', 'move'] }); });
    CALLS = [];
  };

  test('mark read sends only the row account\'s copies', async () => {
    const row = conversation(1);
    await start([row]);
    await hoverClick(row.id, 'contextMenu.markRead');
    assert.deepEqual(idsSentTo(/bulk-read/), ['a-new-1', 'a-old-1']);
  });

  test('star sends only the row account\'s copies', async () => {
    const row = conversation(2);
    await start([row]);
    await hoverClick(row.id, 'contextMenu.star');
    const starred = CALLS.map(c => c.path.match(/messages\/([^/]+)\/star$/)?.[1]).filter(Boolean).sort();
    assert.deepEqual(starred, ['a-new-2', 'a-old-2']);
  });

  test('delete from the keyboard sends only the row account\'s copies', async () => {
    const row = conversation(3);
    await start([row]);
    await React.act(async () => { useStore.getState().setSelectedMessage(row.id); });
    await React.act(async () => { shortcutBus.emit('delete'); });
    await settle();
    assert.deepEqual(await flushDeletes(), ['a-new-3', 'a-old-3']);
  });

  test('deleting selected conversation rows sends only each row account\'s copies', async () => {
    const one = conversation(4);
    const two = conversation(5);
    await start([one, two]);
    await React.act(async () => { useStore.getState().setSelectedMessage(one.id); });
    const header = container.querySelector(`[data-msgid="${two.id}"] [draggable]`);
    await React.act(async () => {
      header.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
    });
    await React.act(async () => { shortcutBus.emit('delete'); });
    await settle();
    assert.deepEqual(await flushDeletes(), ['a-new-4', 'a-new-5', 'a-old-4', 'a-old-5']);
  });

  test('an expanded conversation shows the other account\'s copy as the server left it', async () => {
    const row = conversation(6);
    await start([row]);
    const toggle = container.querySelector(`[data-msgid="${row.id}"] button[aria-expanded]`);
    await React.act(async () => { toggle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await settle();
    await hoverClick(row.id, 'contextMenu.markRead');
    await hoverClick(row.id, 'contextMenu.star');
    const cached = id => useStore.getState().threadMessages['thr-6'].find(m => m.id === id);
    assert.equal(cached('a-old-6').is_read, true, 'the row account\'s copies show as read');
    assert.equal(cached('a-old-6').is_starred, true, 'and as starred');
    assert.equal(cached('b-new-6').is_read, false, 'the copy the server left unread is not shown as read');
    assert.equal(cached('b-new-6').is_starred, false, 'nor as starred');
  });

  test('in the unified inbox a conversation row still marks every account\'s copy read', async () => {
    const row = conversation(7, { unified: true });
    await start([row], { accountId: null });
    await hoverClick(row.id, 'contextMenu.markRead');
    assert.deepEqual(idsSentTo(/bulk-read/), ['a-new-7', 'a-old-7', 'b-new-7']);
  });

  test('in the unified inbox marking a row read still shows every cached copy read', async () => {
    // A sent reply refreshes the cached conversation across every enabled account (ComposeModal),
    // so it can hold a copy from an account left out of the unified inbox, which the unified
    // action never fetches. Left unread, that copy would turn the row unread again on the next echo.
    const row = conversation(8, { unified: true });
    await start([row], { accountId: null });
    const served = ROUTES['/mail/thread?id=thr-8&folder=INBOX&unified=true'][1].messages;
    const leftOut = { ...served[1], id: 'c-new-8', account_id: 'acct-3' };
    await React.act(async () => { useStore.getState().setThreadMessages('thr-8', [...served, leftOut]); });
    await hoverClick(row.id, 'contextMenu.markRead');
    const unread = useStore.getState().threadMessages['thr-8'].filter(m => !m.is_read).map(m => m.id);
    assert.deepEqual(unread, [], 'every cached copy shows as read');
    // The WebSocket echo of the mark-read, for a copy that is not the row.
    await React.act(async () => { useStore.getState().updateMessage('a-old-8', { is_read: true }); });
    const after = useStore.getState().messages.find(m => m.id === row.id);
    assert.equal(after.unread_count, 0, 'and the row stays read');
  });

  test('in the unified inbox starring a row still shows every cached copy starred', async () => {
    // The unified row stars every unified account's copy on the server, so the cached conversation
    // shows them all starred, the other account's included.
    const row = conversation(12, { unified: true });
    await start([row], { accountId: null });
    const served = ROUTES['/mail/thread?id=thr-12&folder=INBOX&unified=true'][1].messages;
    await React.act(async () => { useStore.getState().setThreadMessages('thr-12', served); });
    await hoverClick(row.id, 'contextMenu.star');
    const starred = CALLS.map(c => c.path.match(/messages\/([^/]+)\/star$/)?.[1]).filter(Boolean).sort();
    assert.deepEqual(starred, ['a-new-12', 'a-old-12', 'b-new-12'], 'every copy is starred on the server');
    const unstarred = useStore.getState().threadMessages['thr-12'].filter(m => !m.is_starred).map(m => m.id);
    assert.deepEqual(unstarred, [], 'and every cached copy shows as starred');
  });

  test('picking the other account\'s copy under the row ends what an earlier notification parked', async () => {
    // A notification tap parks the copy it opens under __dl_<id>, and the entry outlives the
    // open. Left in place, picking the same copy under acct-1's row later still counted as parked,
    // and the reading pane acted for acct-2's conversation from acct-1's row.
    const row = conversation(9);
    await start([row]);
    const copy = ROUTES['/mail/thread?id=thr-9&folder=INBOX'][1].messages[2];
    await React.act(async () => { useStore.getState().setThreadMessages(`__dl_${copy.id}`, [copy]); });
    const toggle = container.querySelector(`[data-msgid="${row.id}"] button[aria-expanded]`);
    await React.act(async () => { toggle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await settle();
    // The expanded block lists the cached conversation in order: older, newest, then the copy.
    const subRows = container.querySelector(`[data-msgid="${row.id}"]`).lastElementChild.children;
    await React.act(async () => { subRows[2].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await settle();
    const { selectedMessageId, messages, threadMessages } = useStore.getState();
    assert.equal(selectedMessageId, copy.id, 'the copy is selected');
    const { parked } = resolveConversationSelection({ selectedMessageId, pool: messages, threadMessages });
    assert.equal(parked, false, 'it stands for the row it was picked under');
  });

  // Every other pick of a row ends a leftover park the same way. While the row is listed the entry
  // does nothing, but once a refresh drops the row (another account's message an undo put in this
  // list), the entry alone would still count the open message as parked.
  const park = message => React.act(async () => { useStore.getState().setThreadMessages(`__dl_${message.id}`, [message]); });
  const stillParked = id => {
    const { selectedMessageId, threadMessages } = useStore.getState();
    assert.equal(selectedMessageId, id, `${id} is picked`);
    return resolveConversationSelection({ selectedMessageId, pool: [], threadMessages }).parked;
  };

  test('opening a row\'s reply draft picks the row as a click does', async (t) => {
    // The server here has no draft to open, which the reader is told; later tests expect no notices.
    t.after(() => React.act(async () => { useStore.setState({ notifications: [], replyDrafts: {} }); }));
    for (const [row, threadedView] of [[{ ...MESSAGE, id: 'b-row', account_id: 'acct-2' }, false], [conversation(14), true]]) {
      await start([row], { threadedView });
      await React.act(async () => { useStore.setState({ replyDrafts: { [row.id]: { exists: true } } }); });
      await park(row);
      const draftButton = container.querySelector(`[data-msgid="${row.id}"] [aria-label="Open reply draft"]`);
      await React.act(async () => { draftButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
      await settle();
      assert.equal(stillParked(row.id), false, threadedView ? 'from a conversation row' : 'from a message row');
    }
  });

  test('j, k and o pick a row as a click does', async () => {
    const rows = [{ ...MESSAGE, id: 'b-j1', account_id: 'acct-2' }, { ...MESSAGE, id: 'b-j2', account_id: 'acct-2', uid: 2, message_id: '<j2@example.com>' }];
    await start(rows, { threadedView: false });
    await React.act(async () => { useStore.getState().setSelectedMessage(null); });
    for (const [key, id] of [['openMessage', 'b-j1'], ['nextMessage', 'b-j2'], ['prevMessage', 'b-j1']]) {
      await park(rows.find(r => r.id === id));
      await React.act(async () => { shortcutBus.emit(key); });
      assert.equal(stillParked(id), false, key);
    }
  });

  test('in Drafts the move to the next row picks it from the list too', async () => {
    // In Drafts a click opens the composer, so the list's row opener, behind the advance after a
    // removal and a swipe, only selects the row.
    const drafts = [{ ...MESSAGE, id: 'd-1', folder: 'Drafts' }, { ...MESSAGE, id: 'd-2', uid: 2, folder: 'Drafts', message_id: '<d2@example.com>' }];
    await start(drafts, { threadedView: false, folder: 'Drafts' });
    await React.act(async () => { useStore.getState().setSelectedMessage('d-1'); });
    await park(drafts[1]);
    await React.act(async () => { openAdjacentRow('next'); });
    assert.equal(stillParked('d-2'), false);
  });

  test('in Drafts a draft that cannot open in the composer is picked from the list too', async (t) => {
    // A click opens the composer. When the draft's Bcc cannot be read, or its body cannot be fetched
    // at all, the draft is selected instead, and that is a pick from the list as much as the click.
    t.mock.method(console, 'error', () => {});
    const draft = { ...MESSAGE, id: 'd-9', folder: 'Drafts' };
    const failures = {
      'its Bcc cannot be read': { '/mail/messages/d-9/bcc': [502, { error: 'Bcc unreadable' }] },
      'its body cannot be fetched': {
        '/mail/messages/d-9/body?remoteImages=1': [500, { error: 'Body unavailable' }],
        '/mail/messages/d-9/bcc': [200, { bcc: [] }],
      },
    };
    t.after(() => React.act(async () => {
      for (const routes of Object.values(failures)) for (const path of Object.keys(routes)) delete ROUTES[path];
      useStore.setState({ notifications: [], selectedMessageId: null });
    }));
    for (const [when, routes] of Object.entries(failures)) {
      Object.assign(ROUTES, routes);
      await start([draft], { threadedView: false, folder: 'Drafts' });
      await park(draft);
      const row = container.querySelector('[data-msgid="d-9"]');
      await React.act(async () => {
        (row.querySelector('[draggable]') || row).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      await settle();
      assert.equal(stillParked('d-9'), false, when);
      for (const path of Object.keys(routes)) delete ROUTES[path];
    }
  });

  // A notification tap parks the copy it opens, and the reading pane acts for that copy's account
  // even when the row's cached conversation holds it too. 'e' must not archive the row instead.
  const archiveParked = async (row, parked) => {
    const toggle = container.querySelector(`[data-msgid="${row.id}"] button[aria-expanded]`);
    await React.act(async () => { toggle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await settle();
    await React.act(async () => {
      useStore.getState().setThreadMessages(`__dl_${parked.id}`, [parked]);
      useStore.getState().setSelectedMessage(parked.id);
    });
    await React.act(async () => { shortcutBus.emit('archive'); });
    await settle();
  };

  test('archive from the keyboard leaves the row alone when the opened copy is another account\'s, and says so', async (t) => {
    t.after(() => React.act(async () => { useStore.setState({ notifications: [] }); }));
    const row = conversation(10);
    await start([row]);
    await archiveParked(row, ROUTES['/mail/thread?id=thr-10&folder=INBOX'][1].messages[2]);
    assert.ok(useStore.getState().messages.some(m => m.id === row.id), 'acct-1\'s row is not archived');
    // A notice and nothing else: no undo toast, so nothing is pending.
    assert.deepEqual(useStore.getState().notifications.map(n => n.title), ['message.archived.otherAccountMessage']);
  });

  test('archive from the keyboard still archives the row when the opened copy is the row account\'s', async () => {
    const row = conversation(11);
    await start([row]);
    await archiveParked(row, ROUTES['/mail/thread?id=thr-11&folder=INBOX'][1].messages[0]);
    assert.ok(!useStore.getState().messages.some(m => m.id === row.id), 'the row is archived');
    // Taken back, so the archive does not commit after the file has finished.
    const toast = useStore.getState().notifications.find(n => n.onUndo);
    await React.act(async () => { toast.onUndo(); useStore.setState({ notifications: [] }); });
    await settle();
  });

  test('in the unified inbox archive from the keyboard archives the row whichever account\'s copy is opened', async () => {
    // A unified row stands for every unified account's copies, as the reading pane's Archive does there.
    const row = conversation(13, { unified: true });
    await start([row], { accountId: null });
    await archiveParked(row, ROUTES['/mail/thread?id=thr-13&folder=INBOX&unified=true'][1].messages[2]);
    assert.ok(!useStore.getState().messages.some(m => m.id === row.id), 'the row is archived');
    assert.ok(!useStore.getState().notifications.some(n => n.title === 'message.archived.otherAccountMessage'), 'and nothing is refused');
    const toast = useStore.getState().notifications.find(n => n.onUndo);
    await React.act(async () => { toast.onUndo(); useStore.setState({ notifications: [] }); });
    await settle();
  });
});

// A delayed read-on-open still pending when the reader marks the message read or unread by hand
// (#683). The list's timer was a bare setTimeout nothing else could cancel: a manual read was
// counted twice when it ran out, and a manual unread was undone by it, on the server too.
describe('MessageList — a manual read or unread cancels the delayed read-on-open (#683)', () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const readCalls = () => CALLS.filter(c => /bulk-read/.test(c.path)).map(c => c.body.read);
  let prefs;
  // Each test opens its own message: a read leaves the id in the module's 10 s read guard, which
  // would show the next test's copy of the same id as read.
  let seq = 0;
  let id;
  const open = async () => {
    const row = container.querySelector(`[data-msgid="${id}"]`);
    const target = row.querySelector('[draggable]') || row;
    await React.act(async () => {
      target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    });
  };
  const start = async (opts = {}) => {
    id = `delay-${++seq}`;
    prefs = { markReadBehavior: useStore.getState().markReadBehavior, markReadDelay: useStore.getState().markReadDelay };
    await mount({ rows: [{ ...MESSAGE, id, message_id: `<${id}@example.com>`, is_read: false }], threadedView: false, ...opts });
    await React.act(async () => {
      useStore.setState({ markReadBehavior: 'delay', markReadDelay: 1, unreadCounts: { byAccount: { 'acct-1': 1 }, total: 1 } });
    });
    CALLS = [];
    await open();
  };
  const outlastDelay = () => React.act(async () => { await sleep(1300); });
  const finish = async () => {
    await React.act(async () => { useStore.setState({ ...prefs, selectedMessageId: null }); });
  };

  test('B: m marks it read once, not again when the delay runs out', async () => {
    await start();
    await React.act(async () => { shortcutBus.emit('toggleRead'); });
    await outlastDelay();
    assert.deepEqual(readCalls(), [true]);
    assert.equal(useStore.getState().messages[0].is_read, true);
    await finish();
  });

  test('A: m to read then m to unread stays unread after the delay', async () => {
    await start();
    await React.act(async () => { shortcutBus.emit('toggleRead'); });
    await React.act(async () => { shortcutBus.emit('toggleRead'); });
    await outlastDelay();
    assert.deepEqual(readCalls(), [true, false]);
    assert.equal(useStore.getState().messages[0].is_read, false);
    await finish();
  });

  test('B: the context menu Mark as read sends one read, not two', async () => {
    await start();
    const row = container.querySelector(`[data-msgid="${id}"]`);
    const target = row.querySelector('[draggable]') || row;
    await React.act(async () => {
      target.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
    const item = [...dom.window.document.querySelectorAll('div, button')]
      .filter(el => el.textContent === 'contextMenu.markRead').pop();
    assert.ok(item, 'the context menu offers Mark as read');
    await React.act(async () => { item.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); await sleep(10); });
    await outlastDelay();
    assert.deepEqual(readCalls(), [true]);
    await finish();
  });

  test('u after opening keeps it unread past the delay', async () => {
    await start();
    await React.act(async () => { shortcutBus.emit('markUnread'); });
    await outlastDelay();
    assert.deepEqual(readCalls(), []);
    assert.equal(useStore.getState().messages[0].is_read, false);
    await finish();
  });

  test('left alone, the delayed read still happens once', async () => {
    await start();
    await outlastDelay();
    assert.deepEqual(readCalls(), [true]);
    await finish();
  });
});

// A refresh that arrives while the list is loading (#682): it used to be dropped, so mail whose
// new_messages event landed during the first load stayed hidden until the next event.
describe('MessageList — a refresh during a load runs when the load finishes (#682)', () => {
  test('the held refresh fetches again and shows the new mail', async () => {
    const M2 = { ...MESSAGE, id: 'msg-new', uid: 2, message_id: '<new@example.com>', subject: 'Arrived during load' };
    await mount({ rows: [MESSAGE], threadedView: false });
    const realFetch = globalThis.fetch;
    let release;
    const held = new Promise(r => { release = r; });
    let listCalls = 0;
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes('/mail/messages?')) {
        listCalls += 1;
        // The first load is held; the refresh after it sees the mail that arrived meanwhile.
        if (listCalls === 1) { await held; SERVED = [MESSAGE]; }
        else SERVED = [M2, MESSAGE];
      }
      return realFetch(url, opts);
    };
    try {
      // Reload the list as a change of folder does, and hold it.
      await React.act(async () => { useStore.getState().setSelectedFolder?.('INBOX'); useStore.setState(s => ({ messagesRefreshToken: s.messagesRefreshToken + 1 })); });
      assert.equal(useStore.getState().loadingMessages, true, 'the load is in flight');
      await React.act(async () => { window.dispatchEvent(new dom.window.CustomEvent('mailflow:refresh')); });
      await React.act(async () => { release(); await new Promise(r => setTimeout(r, 20)); });
      assert.ok(listCalls >= 2, `the held refresh ran after the load (list fetches: ${listCalls})`);
      assert.ok(container.querySelector('[data-msgid="msg-new"]'), 'the new mail is listed');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

// A refresh that arrives while a search is shown used to be dropped, and clearing the search did
// not reload the folder, so it came back as it was before the search.
describe('MessageList: a refresh during a search runs when the search is cleared', () => {
  test('the folder shows mail that arrived while searching', async () => {
    const M2 = { ...MESSAGE, id: 'msg-during-search', uid: 3, message_id: '<during@example.com>', subject: 'Arrived while searching' };
    await mount({ rows: [MESSAGE], threadedView: false });
    await React.act(async () => { useStore.setState({ searchQuery: 'invoice' }); await new Promise(r => setTimeout(r, 400)); });
    SERVED = [M2, MESSAGE];
    await React.act(async () => { window.dispatchEvent(new dom.window.CustomEvent('mailflow:refresh')); });
    await React.act(async () => { useStore.setState({ searchQuery: '' }); await new Promise(r => setTimeout(r, 30)); });
    assert.ok(container.querySelector('[data-msgid="msg-during-search"]'), 'the folder was reloaded');
  });
});

// A read still in flight (from opening a message) and a manual read state set over it: its reply
// or failure must not undo what the user chose, and a refresh in the meantime keeps the row as
// the user left it.
const { applyMarkRead } = await import('../utils/markRead.js');
describe('MessageList: manual read state over a read in flight', () => {
  const A = { ...MESSAGE, id: 'rf-a', uid: 31, message_id: '<rf-a@example.com>', subject: 'First in flight' };
  const B = { ...MESSAGE, id: 'rf-b', uid: 32, message_id: '<rf-b@example.com>', subject: 'Second in flight' };
  const settle = () => React.act(async () => { await new Promise(r => setTimeout(r, 30)); });
  const row = id => useStore.getState().messages.find(m => m.id === id);
  // bulk-read requests for exactly `ids` wait until the test answers them.
  function holdBulkRead(ids) {
    const realFetch = globalThis.fetch;
    const held = [];
    globalThis.fetch = (url, opts = {}) => {
      const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : null;
      if (String(url).includes('/mail/messages/bulk-read') && JSON.stringify(body?.ids) === JSON.stringify(ids)) {
        return new Promise(resolve => held.push(ok => resolve({ ok, status: ok ? 200 : 500, headers: { get: () => 'application/json' }, json: async () => (ok ? {} : { error: 'IMAP down' }), text: async () => '' })));
      }
      return realFetch(url, opts);
    };
    return { held, restore: () => { globalThis.fetch = realFetch; } };
  }

  test('bulk Mark as read: the open\'s read failing afterwards does not roll the row back to unread', async (t) => {
    await mount({ rows: [A, B], threadedView: false });
    const hold = holdBulkRead([A.id]);
    t.mock.method(console, 'error', () => {});
    try {
      await React.act(async () => { applyMarkRead(row(A.id)); });
      // Pick both rows, as a modifier-click does, with the open row as the anchor.
      await React.act(async () => { useStore.getState().setSelectedMessage(A.id); });
      const target = container.querySelector(`[data-msgid="${B.id}"] [draggable]`);
      await React.act(async () => { target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true })); });
      const bulk = container.querySelector('[title="messageList.markReadSelected"]');
      assert.ok(bulk, 'expected the bulk Mark as read button');
      await React.act(async () => { bulk.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
      await settle();
      assert.equal(row(A.id).is_read, true);
      assert.equal(row(B.id).is_read, true);
      await React.act(async () => { hold.held[0](false); });
      await settle();
      assert.equal(row(A.id).is_read, true, 'the failed open read is not rolled back over the bulk read');
    } finally {
      hold.restore();
      await React.act(async () => { useStore.getState().setSelectedMessage(null); });
    }
  });

  test('a whole conversation marked read stays read, count and all, through a refresh before the server catches up', async () => {
    const thread = { ...MESSAGE, id: 'rf-t', uid: 33, message_id: '<rf-t@example.com>', thread_id: 'thr-rf', message_count: 3, unread_count: 2 };
    const older = { ...thread, id: 'rf-t-old', uid: 34, message_id: '<rf-t-old@example.com>', date: new Date(Date.now() - 3_600_000).toISOString() };
    ROUTES['/mail/thread?id=thr-rf&folder=INBOX'] = [200, { messages: [older, thread].map(m => ({ ...m, is_draft: false })) }];
    await mount({ rows: [thread], threadedView: true });
    await React.act(async () => { useStore.setState({ hoverQuickActions: true, hoverActionSet: ['markRead', 'star', 'delete', 'move'] }); });
    const hold = holdBulkRead([older.id, thread.id].sort());
    const realHeld = hold.held;
    try {
      const header = container.querySelector(`[data-msgid="${thread.id}"] [draggable]`);
      await React.act(async () => { header.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true })); });
      const button = container.querySelector(`[data-msgid="${thread.id}"] button[title="contextMenu.markRead"]`);
      assert.ok(button, 'expected the row\'s Mark as read');
      await React.act(async () => { button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
      await settle();
      assert.deepEqual([row(thread.id).is_read, row(thread.id).unread_count], [true, 0]);
      // A sync's refresh lands before the read has reached the server: it still says 2 unread.
      await React.act(async () => { window.dispatchEvent(new CustomEvent('mailflow:refresh')); });
      await settle();
      assert.deepEqual([row(thread.id).is_read, row(thread.id).unread_count], [true, 0]);
    } finally {
      for (const answer of realHeld) answer(true);
      hold.restore();
      await settle();
    }
  });
});

const { bodyCache } = await import('../utils/bodyCache.js');

// #677: a row's body loads while the mouse rests on it. A body request marked as a prefetch and
// nothing else: prefetching must not mark the message read, nor ask for its remote images.
describe('MessageList: a row\'s body loads while the mouse rests on it', () => {
  const row = (id, extra = {}) => ({ ...MESSAGE, id, uid: id.length, message_id: `<${id}@example.com>`, subject: id, ...extra });
  const PointerEvent = dom.window.PointerEvent || class extends dom.window.MouseEvent {
    constructor(type, init = {}) { super(type, init); this.pointerType = init.pointerType; }
  };
  let x = 10;
  const move = async (msgid, { pointerType = 'mouse', same = false } = {}) => {
    const target = container.querySelector(`[data-msgid="${msgid}"]`).querySelector('[draggable]');
    if (!same) x += 1;
    await React.act(async () => {
      target.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType, clientX: x, clientY: 20 }));
    });
  };
  const list = () => container.querySelector('[data-msgid]').closest('[tabindex]');
  const settle = ms => React.act(async () => { await new Promise(r => setTimeout(r, ms)); });
  const bodyCalls = () => CALLS.filter(c => c.path.includes('/body')).map(c => `${c.method} ${c.path.replace(/^.*\/api/, '')}`);
  // Every test uses an account of its own: the prefetch budget is kept per account.
  let n = 0;
  const mountRows = async (rows, acct = { ...ACCOUNT, id: `acct-hover-${++n}` }) => {
    bodyCache.clear();
    await mount({ rows: rows.map(r => ({ ...r, account_id: acct.id })), threadedView: false, accounts: [acct], accountId: acct.id });
    useStore.setState({ folders: { [acct.id]: [{ path: 'INBOX', name: 'INBOX' }, { path: 'Drafts', name: 'Drafts', special_use: '\\Drafts' }] } });
    CALLS = [];
  };

  test('fetches only the body, as a prefetch, marking nothing read and asking for no remote images', async () => {
    await mountRows([MESSAGE, row('msg-hover')]);
    await move('msg-hover');
    await settle(450);
    // The list's batched tag lookup for its rows is not part of the prefetch.
    const calls = CALLS.filter(c => !c.path.includes('/api/tags/'));
    assert.deepEqual(calls.map(c => `${c.method} ${c.path.replace(/^.*\/api/, '')}`), ['GET /mail/messages/msg-hover/body?prefetch=1']);
    assert.equal(useStore.getState().selectedMessageId, null, 'nothing opened');
    assert.equal(useStore.getState().messages.find(m => m.id === 'msg-hover').is_read, false);
  });

  test('not for a touch, nor for a row the pointer only passed over', async () => {
    await mountRows([MESSAGE, row('msg-hover')]);
    await move('msg-hover', { pointerType: 'touch' });
    await settle(450);
    assert.deepEqual(bodyCalls(), [], 'a touch is not a hover');
    await move('msg-hover');
    await settle(100);
    // React derives its leave from pointerout toward nothing.
    await React.act(async () => { list().dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: null })); });
    await settle(450);
    assert.deepEqual(bodyCalls(), [], 'left before the delay');
  });

  test('scrolling rows under a parked pointer does not count as resting on them', async () => {
    await mountRows([MESSAGE, row('msg-a'), row('msg-b')]);
    await move('msg-a');
    await settle(100);
    await React.act(async () => { list().dispatchEvent(new dom.window.Event('scroll')); });
    // What a browser reports as the list scrolls under the pointer: the same place, another row.
    await move('msg-b', { same: true });
    await settle(450);
    assert.deepEqual(bodyCalls(), [], 'neither the row it was on nor the one scrolled under it');
    await move('msg-b');
    await settle(450);
    assert.deepEqual(bodyCalls(), ['GET /mail/messages/msg-b/body?prefetch=1'], 'a real move counts again');
  });

  test('skips a draft', async () => {
    await mountRows([MESSAGE, row('msg-draft', { folder: 'Drafts' })]);
    await move('msg-draft');
    await settle(450);
    assert.deepEqual(bodyCalls(), []);
  });

  test('never for Yahoo or PurelyMail, which the server never prefetches for', async () => {
    for (const host of ['imap.mail.yahoo.com', 'imap.purelymail.com']) {
      await mountRows([MESSAGE, row('msg-a')], { ...ACCOUNT, id: `acct-hover-${++n}`, imap_host: host });
      await move('msg-a');
      await settle(450);
      assert.deepEqual(bodyCalls(), [], host);
    }
  });

  test('a server that never prefetches for the account stops it for the session', async () => {
    ROUTES = { '/mail/messages/msg-a/body?prefetch=1': [204, null, { 'X-Prefetch': 'never' }] };
    try {
      await mountRows([MESSAGE, row('msg-a'), row('msg-b')]);
      await move('msg-a');
      await settle(450);
      await move('msg-b');
      await settle(450);
      assert.deepEqual(bodyCalls(), ['GET /mail/messages/msg-a/body?prefetch=1']);
    } finally {
      ROUTES = {};
    }
  });

  test('a throttle pause outlasts the list being mounted again', async () => {
    const acct = { ...ACCOUNT, id: `acct-hover-${++n}` };
    ROUTES = { '/mail/messages/msg-a/body?prefetch=1': [503, { error: 'busy', busy: true }] };
    try {
      await mountRows([MESSAGE, row('msg-a'), row('msg-b')], acct);
      await move('msg-a');
      await settle(450);
      await mountRows([MESSAGE, row('msg-a'), row('msg-b')], acct); // unmounts and mounts afresh
      await move('msg-b');
      await settle(450);
      assert.deepEqual(bodyCalls(), [], 'still paused');
    } finally {
      ROUTES = {};
    }
  });

  test('the pauses are forgotten when the app locks or the user changes', async () => {
    for (const reset of [{ isLocked: true }, { user: { id: `someone-${n}` } }]) {
      const acct = { ...ACCOUNT, id: `acct-hover-${++n}` };
      ROUTES = { '/mail/messages/msg-a/body?prefetch=1': [503, { error: 'busy', busy: true }] };
      try {
        await mountRows([MESSAGE, row('msg-a'), row('msg-b')], acct);
        await move('msg-a');
        await settle(450);
        await React.act(async () => { useStore.setState(reset); useStore.setState({ isLocked: false }); });
        CALLS = [];
        await move('msg-b');
        await settle(450);
        assert.deepEqual(bodyCalls(), ['GET /mail/messages/msg-b/body?prefetch=1'], JSON.stringify(reset));
      } finally {
        ROUTES = {};
      }
    }
  });

  test('a 503 pauses prefetching for that account', async () => {
    ROUTES = { '/mail/messages/msg-a/body?prefetch=1': [503, { error: 'busy', busy: true }] };
    try {
      await mountRows([MESSAGE, row('msg-a'), row('msg-b')]);
      await move('msg-a');
      await settle(450);
      await move('msg-b');
      await settle(450);
      assert.deepEqual(bodyCalls(), ['GET /mail/messages/msg-a/body?prefetch=1']);
    } finally {
      ROUTES = {};
    }
  });
});


test('mobile sent swipe replies to external To using the delivery alias without a body fetch', async () => {
  const width = window.innerWidth;
  const openCompose = useStore.getState().openCompose;
  let draft;
  window.innerWidth = 375;
  try {
    const account = { ...ACCOUNT, email_address: 'owner@example.test', aliases: [{ id: 'delivered', email: 'alias@example.test' }] };
    const to = [{ email: 'external@example.test' }];
    const cc = [{ email: 'extra@example.test' }];
    useStore.setState({ swipeActions: { left: 'reply', right: 'replyAll' }, openCompose: p => { draft = p; } });
    for (const threadedView of [false, true]) {
      const target = threadedView ? [{ email: 'reply@example.test' }] : to;
      await mount({ rows: [{ ...MESSAGE, from_email: account.email_address, reply_from_email: threadedView ? 'sender@example.test' : account.email_address, reply_from_name: 'Latest', reply_to: threadedView ? target : [{ email: account.email_address }], to_addresses: threadedView ? [{ email: account.email_address }] : to, cc_addresses: cc, delivery_addresses: ['alias@example.test'], thread_id: 'synthetic-thread', message_count: threadedView ? 2 : 1 }], accounts: [account], threadedView });
      for (const replyAll of [false, true]) {
        draft = null;
        CALLS = [];
        const row = container.querySelector('[data-msgid="msg-1"] .no-callout');
        assert.ok(row);
        await React.act(async () => {
          for (const [type, x] of [['touchstart', 200], ['touchmove', replyAll ? 300 : 100], ['touchend', 100]]) {
            const event = new window.Event(type, { bubbles: true, cancelable: true });
            Object.defineProperty(event, 'touches', { value: [{ clientX: x, clientY: 100 }] });
            row.dispatchEvent(event);
          }
        });
        assert.ok(draft, 'swipe opens compose');
        assert.deepEqual(draft.to, target);
        assert.deepEqual(draft.cc, replyAll ? cc : []);
        assert.deepEqual(draft.originalFrom, target);
        assert.deepEqual(draft.allRecipients, cc);
        assert.equal(draft.aliasId, 'delivered');
        assert.equal(draft.threadId, 'synthetic-thread');
        assert.equal(CALLS.some(c => c.path.includes('/body')), false);
      }
    }
  } finally {
    window.innerWidth = width;
    await React.act(async () => { root.unmount(); root = null; useStore.setState({ composing: false, composeData: null, openCompose, swipeActions: { left: 'archive', right: 'markRead' } }); });
  }
});

// #701: a delete reaches the server only when its undo window closes, so a count the server
// reports in the meantime still includes the message. It must not put it back on the badge.
describe('MessageList — the badge after deleting the last unread message (#701)', () => {
  const counts = (n, revision) => ({ byAccount: { 'acct-1': n }, snapshots: { 'acct-1': { revision, known: true, stale: false, observedAt: new Date().toISOString() } } });

  test('a count observed before the delete was sent does not bring the badge back to 1', async (t) => {
    const row = { ...MESSAGE, id: 'last-unread-701', uid: 701, message_id: '<last-701@example.com>' };
    await mount({ rows: [row], threadedView: false });
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.after(async () => {
      // Cancel the delete still waiting out its undo window rather than send it.
      useStore.getState().notifications.find(n => typeof n.onUndo === 'function')?.onUndo();
      await React.act(async () => { useStore.setState({ notifications: [], selectedMessageId: null }); });
    });
    useStore.getState().setUnreadCounts(counts(1, '7010'));
    await React.act(async () => { useStore.getState().setSelectedMessage(row.id); });
    await React.act(async () => { shortcutBus.emit('delete'); await new Promise(r => setTimeout(r, 30)); });
    assert.equal(useStore.getState().unreadCounts.byAccount['acct-1'], 0);
    // Past the settle floor of a change sent at the keypress, before this one is even sent.
    t.mock.timers.tick(8000);
    useStore.getState().setUnreadCounts(counts(1, '7011'));
    assert.equal(useStore.getState().unreadCounts.byAccount['acct-1'], 0);
  });
});

describe('MessageList — sorting a folder (#528, #196)', () => {
  const listParams = () => CALLS.filter(c => c.path.includes('/mail/messages?'))
    .map(c => Object.fromEntries(new URL(c.path, 'https://mail.example.invalid').searchParams));
  const sortButton = () => [...container.querySelectorAll('button[aria-haspopup="menu"]')]
    .find(b => /^messageList\.sort/.test(b.getAttribute('aria-label') || ''));
  const menuItem = (text) => [...container.querySelectorAll('[role="menu"] button')].find(b => b.textContent.trim() === text);
  const click = async (el) => { await React.act(async () => { el.click(); await new Promise(r => setTimeout(r, 0)); }); };

  // The test renders translation keys, not English.
  test('picking Sender lists the folder A to Z, says so, and keeps it on refresh', async () => {
    useStore.setState({ listSort: {} });
    await mount({ rows: [MESSAGE], threadedView: false });
    assert.equal(listParams().at(-1).sort, undefined, 'newest first sends no order');
    assert.equal(sortButton().textContent.trim(), 'messageList.sort');

    CALLS = [];
    await click(sortButton());
    assert.ok(container.querySelector('[role="menu"]'), 'the menu opens');
    await click(menuItem('messageList.sortSender'));
    assert.deepEqual(useStore.getState().listSort, { 'acct-1:INBOX': { sort: 'from', dir: 'asc', starredFirst: false } });
    const loaded = listParams().at(-1);
    assert.equal(loaded.sort, 'from');
    assert.equal(loaded.dir, 'asc');
    assert.equal(loaded.offset, '0', 'the list loads again from the top');
    assert.equal(sortButton().textContent.trim(), 'messageList.sortSummary');
    assert.equal(sortButton().getAttribute('aria-label'), 'messageList.sortedBy');

    await click(menuItem('messageList.starredOnTop'));
    assert.equal(listParams().at(-1).starredFirst, 'true');
    assert.equal(sortButton().textContent.trim(), 'messageList.sortSummary · messageList.starredOnTop');

    CALLS = [];
    await React.act(async () => {
      window.dispatchEvent(new dom.window.CustomEvent('mailflow:refresh'));
      await new Promise(r => setTimeout(r, 20));
    });
    assert.equal(listParams().at(-1).sort, 'from', 'a refresh keeps the order');

    await click(menuItem('messageList.sortReset'));
    assert.deepEqual(useStore.getState().listSort, {});
    assert.equal(listParams().at(-1).sort, undefined);
    assert.equal(container.querySelector('[role="menu"]'), null, 'the menu closes after a reset');
  });

  test('each folder keeps its own order', async () => {
    useStore.setState({ listSort: { 'acct-1:Archive': { sort: 'subject', dir: 'desc', starredFirst: false } } });
    await mount({ rows: [MESSAGE], threadedView: false });
    assert.equal(listParams().at(-1).sort, undefined);
    CALLS = [];
    await mount({ rows: [{ ...MESSAGE, folder: 'Archive' }], threadedView: false, folder: 'Archive' });
    assert.equal(listParams().at(-1).sort, 'subject');
    assert.equal(listParams().at(-1).dir, 'desc');
    useStore.setState({ listSort: {} });
  });

  test('Escape closes the menu', async () => {
    useStore.setState({ listSort: {} });
    await mount({ rows: [MESSAGE], threadedView: false });
    await click(sortButton());
    await React.act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    assert.equal(container.querySelector('[role="menu"]'), null);
  });

  test('no sort in the Snoozed view', async () => {
    await mount({ rows: [], threadedView: false, folder: 'Snoozed', accountId: null });
    assert.equal(sortButton(), undefined);
  });
});

// #597: category tabs say how many messages each holds, with unread apart; an empty tab says
// that category is empty, not the Inbox; the counts follow list changes.
describe('MessageList — category totals (#597)', () => {
  const COUNTS = '/mail/category-counts?accountId=acct-1';
  const tab = (cat) => [...container.querySelectorAll('button')]
    .find(b => b.textContent.startsWith(`messageList.categories.${cat}`));
  const mountCategories = async ({ rows = [MESSAGE], category = 'primary', counts }) => {
    ROUTES = { [COUNTS]: [200, counts] };
    useStore.setState({ categorizationEnabled: true, activeGtdTab: null });
    await mount({ rows, threadedView: false });
    await React.act(async () => { await new Promise(r => setTimeout(r, 0)); });
    // The selected category is the list's own state: pick it as a reader does.
    if (category !== 'primary') {
      await React.act(async () => { tab(category).click(); await new Promise(r => setTimeout(r, 0)); });
    }
  };

  test('a tab shows its total and, apart, its unread', async () => {
    await mountCategories({ counts: { counts: { primary: 1, automated: 0 }, totals: { primary: 3, automated: 2 } } });
    assert.equal(tab('primary').textContent, 'messageList.categories.primary31');
    assert.equal(tab('automated').textContent, 'messageList.categories.automated2', 'all read: total, no unread badge');
    assert.equal(tab('social').textContent, 'messageList.categories.social0');
    assert.equal(tab('automated').getAttribute('title'), 'messageList.categoryCountTitle');
  });

  test('an empty tab names its category, and says whether others have mail', async () => {
    await mountCategories({ rows: [], category: 'social', counts: { counts: { primary: 1 }, totals: { primary: 3 } } });
    assert.match(container.textContent, /messageList\.emptyCategory(?!Others|None)/);
    assert.match(container.textContent, /messageList\.emptyCategoryOthers/);
    assert.doesNotMatch(container.textContent, /Inbox is empty/);
    await mountCategories({ rows: [], category: 'social', counts: { counts: {}, totals: {} } });
    assert.match(container.textContent, /messageList\.emptyCategoryNone/);
  });

  test('the counts load again after the list changes', async () => {
    await mountCategories({ counts: { counts: { primary: 1 }, totals: { primary: 3 } } });
    ROUTES = { [COUNTS]: [200, { counts: { primary: 0 }, totals: { primary: 2 } }] };
    await React.act(async () => {
      window.dispatchEvent(new dom.window.CustomEvent('mailflow:refresh'));
      await new Promise(r => setTimeout(r, 500));
    });
    assert.equal(tab('primary').textContent, 'messageList.categories.primary2');
  });

  test('the header count is the filtered count when only this account categorizes', async () => {
    ROUTES = { [COUNTS]: [200, { counts: {}, totals: { primary: 1 } }] };
    useStore.setState({ categorizationEnabled: false, activeGtdTab: null });
    await mount({ rows: [MESSAGE], threadedView: false, accounts: [{ ...ACCOUNT, categorization_enabled: true }] });
    await React.act(async () => { await new Promise(r => setTimeout(r, 0)); });
    assert.ok([...container.querySelectorAll('span[title="Cached results matching this filter"]')].length > 0);
    useStore.setState({ categorizationEnabled: false });
    ROUTES = {};
  });
});

describe('MessageList: the next page', () => {
  test('a page still loading when the folder changes is not added to the new folder', async () => {
    const plain = globalThis.fetch;
    const ARCHIVED = { ...MESSAGE, id: 'msg-arch', folder: 'Archive', subject: 'Archived subject' };
    const LATE = { ...MESSAGE, id: 'msg-late', subject: 'Second inbox page' };
    let releasePage;
    globalThis.fetch = async (url, opts) => {
      const path = String(url);
      if (path.includes('/mail/messages?') && /offset=1(&|$)/.test(path)) {
        await new Promise(r => { releasePage = r; });
        return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ messages: [LATE], total: 2 }), text: async () => '' };
      }
      if (path.includes('/mail/messages?')) {
        const archive = path.includes('folder=Archive');
        const body = archive ? { messages: [ARCHIVED], total: 1 } : { messages: [MESSAGE], total: 2 };
        return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => '' };
      }
      return plain(url, opts);
    };
    // One row per page, so the first page is full: a short page is the end of the list (#743).
    const pageSize = useStore.getState().pageSize;
    useStore.setState({ pageSize: 1 });
    try {
      await mount({ rows: [MESSAGE], threadedView: false });
      const more = [...container.querySelectorAll('button')].find(b => b.textContent === 'messageList.loadMore');
      assert.ok(more, 'the inbox offers a next page');
      await React.act(async () => { more.click(); await new Promise(r => setTimeout(r, 0)); });
      assert.ok(releasePage, 'the next page was requested');
      await React.act(async () => {
        useStore.setState({ selectedFolder: 'Archive' });
        await new Promise(r => setTimeout(r, 0));
      });
      assert.ok(container.querySelector('[data-msgid="msg-arch"]'), 'the archive is listed');
      await React.act(async () => { releasePage(); await new Promise(r => setTimeout(r, 0)); });
      assert.equal(container.querySelector('[data-msgid="msg-late"]'), null, 'the inbox page stays out of the archive');
      assert.deepEqual(useStore.getState().messages.map(m => m.id), ['msg-arch']);
    } finally {
      globalThis.fetch = plain;
      useStore.setState({ pageSize });
    }
  });
});

describe('MessageList: a manual sync', () => {
  // The sync runs after the request answers, and only the socket says when it is done. Without it
  // (a phone back from the background, still reconnecting) the list stayed as it was.
  const syncButton = () => container.querySelector('button[title="messageList.syncAccount"]');
  const refreshesDuring = async (t, during) => {
    let refreshes = 0;
    const count = () => { refreshes += 1; };
    window.addEventListener('mailflow:refresh', count);
    try {
      await mount({ rows: [MESSAGE], threadedView: false });
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
      await React.act(async () => { syncButton().click(); });
      await React.act(async () => { await Promise.resolve(); });
      await during(() => refreshes);
    } finally {
      window.removeEventListener('mailflow:refresh', count);
      t.mock.timers.reset();
    }
  };

  test('reloads the list when the socket does not say the sync finished', async (t) => {
    await refreshesDuring(t, async (refreshes) => {
      assert.ok(syncButton().disabled, 'the sync is running');
      await React.act(async () => { t.mock.timers.tick(5000); });
      assert.equal(refreshes(), 1);
      await React.act(async () => { t.mock.timers.tick(10000); });
      assert.equal(refreshes(), 2);
      assert.equal(syncButton().disabled, false, 'and the spinner stops');
    });
  });

  test('leaves it to the socket when it answers', async (t) => {
    await refreshesDuring(t, async (refreshes) => {
      await React.act(async () => { window.dispatchEvent(new CustomEvent('mailflow:sync_done')); });
      await React.act(async () => { t.mock.timers.tick(15000); });
      assert.equal(refreshes(), 0);
    });
  });
});

describe('MessageList — the selection bar\'s More menu marks spam', () => {
  // On a phone a long press selects instead of opening the context menu, so the selection bar
  // is where spam has to be reachable. Selection here uses ctrl-click; the bar is the same.
  const ACCOUNT_B = { ...ACCOUNT, id: 'acct-2', email_address: 'b@example.com', name: 'B' };
  const M_B = { ...MESSAGE, id: 'msg-b', account_id: 'acct-2', uid: 2, message_id: '<mb@example.com>', subject: 'From B' };
  const JUNK = { path: 'Junk', name: 'Junk', special_use: '\\Junk' };

  const select = async (ids) => {
    for (const id of ids) {
      const row = container.querySelector(`[data-msgid="${id}"]`);
      await React.act(async () => {
        (row.querySelector('[draggable]') || row).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
      });
    }
  };
  const openMore = async () => {
    const more = container.querySelector('[title="message.more"]');
    assert.ok(more, 'expected the More button on the selection bar');
    await React.act(async () => { more.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await React.act(async () => {});
    return container.querySelector('[role="menuitem"]');
  };

  test('loads missing folder lists, then marks mail from two accounts as spam with each badge adjusted', async (t) => {
    t.after(async () => {
      // Cancel the move still waiting out its undo window rather than send it.
      useStore.getState().notifications.find(n => typeof n.onUndo === 'function')?.onUndo();
      await React.act(async () => { useStore.setState({ notifications: [] }); });
    });
    ROUTES = {
      '/accounts/acct-1/folders': [200, [{ path: 'INBOX', name: 'INBOX' }, JUNK]],
      '/accounts/acct-2/folders': [200, [{ path: 'INBOX', name: 'INBOX' }, { path: 'Spam', name: 'Spam' }]],
    };
    CALLS = [];
    await mount({ rows: [MESSAGE, M_B], threadedView: false, accountId: null, accounts: [ACCOUNT, ACCOUNT_B] });
    // Earlier tests can leave a pending count window open on acct-1.
    useStore.setState({ folders: {}, pendingCounts: {}, serverUnreadCounts: { total: 0, byAccount: {}, snapshots: {} } });
    await React.act(async () => {
      const seen = { revision: '7500', known: true, stale: false, observedAt: new Date().toISOString() };
      useStore.getState().setUnreadCounts({ byAccount: { 'acct-1': 3, 'acct-2': 2 }, snapshots: { 'acct-1': seen, 'acct-2': seen } });
    });
    await select(['msg-1', 'msg-b']);
    const item = await openMore();
    assert.ok(CALLS.some(c => c.path.endsWith('/accounts/acct-1/folders')), 'loads acct-1 folders');
    assert.ok(CALLS.some(c => c.path.endsWith('/accounts/acct-2/folders')), 'loads acct-2 folders');
    assert.equal(item.textContent.trim(), 'contextMenu.markAsSpam');
    assert.equal(item.disabled, false);
    await React.act(async () => { item.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    assert.deepEqual(useStore.getState().messages.map(m => m.id), [], 'both rows leave the list');
    const { byAccount } = useStore.getState().unreadCounts;
    assert.equal(byAccount['acct-1'], 2);
    assert.equal(byAccount['acct-2'], 1);
    assert.equal(container.querySelector('[title="message.more"]'), null, 'the selection is cleared');
  });

  test('in the spam folder it offers Not spam', async () => {
    ROUTES = {};
    const inJunk = { ...MESSAGE, folder: 'Junk' };
    await mount({ rows: [inJunk], threadedView: false, folder: 'Junk' });
    useStore.setState({ folders: { 'acct-1': [{ path: 'INBOX', name: 'INBOX' }, JUNK] } });
    await select(['msg-1']);
    const item = await openMore();
    assert.equal(item.textContent.trim(), 'contextMenu.markAsHam');
    assert.equal(item.disabled, false);
  });

  test('an account with no spam folder shows the item disabled', async () => {
    ROUTES = {};
    await mount({ rows: [MESSAGE], threadedView: false });
    await select(['msg-1']);
    const item = await openMore();
    assert.equal(item.textContent.trim(), 'contextMenu.markAsSpam');
    assert.equal(item.disabled, true);
  });
});

describe('MessageList — a cold launch', () => {
  test('shows the loading rows, not an empty folder, until the accounts are in', async () => {
    await mount({ rows: [] });
    await React.act(async () => root.unmount());
    root = null;
    useStore.setState({ accountsReady: false, messages: [], loadingMessages: false });
    await React.act(async () => {
      root = createRoot(container);
      root.render(React.createElement(MessageList));
    });
    assert.ok(container.querySelector('.skeleton-line'), 'loading rows while the accounts load');
    assert.ok(!container.textContent.includes('messageList.emptyInbox'), 'not "no messages"');
    assert.ok(!container.textContent.includes('messageList.noAccounts'), 'not "no accounts"');

    await React.act(async () => { useStore.setState({ accountsReady: true }); });
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)); });
    assert.ok(!container.querySelector('.skeleton-line'), 'the loading rows go once the list is in');
  });
});

// The selection bar's select-all box (#741): it says which rows it takes (this page, or the rows
// loaded so far), shows a mixed state when only some of them are selected, and judges both by
// the rows on screen, since a page change keeps rows selected on another page.
describe('MessageList — select-all box scope and mixed state (#741)', () => {
  const M2 = { ...MESSAGE, id: 'msg-b', uid: 2, message_id: '<m2@example.com>', subject: 'Second' };
  const M3 = { ...MESSAGE, id: 'msg-c', uid: 3, message_id: '<m3@example.com>', subject: 'Third' };
  const box = () => container.querySelector('input[type="checkbox"][aria-label]');
  const ctrlClick = async (msgid) => {
    const row = container.querySelector(`[data-msgid="${msgid}"]`);
    const target = row.querySelector('[draggable]') || row;
    await React.act(async () => {
      target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
    });
  };
  const clickBox = async () => { await React.act(async () => { box().click(); }); };

  test('some rows selected shows mixed; clicking selects every loaded row, then clears', async () => {
    await mount({ rows: [MESSAGE, M2, M3], threadedView: false });
    await ctrlClick('msg-b');
    assert.ok(box(), 'the selection bar shows its select-all box');
    assert.equal(box().checked, false);
    assert.equal(box().indeterminate, true, 'one of three selected is mixed');
    assert.equal(box().getAttribute('aria-label'), 'messageList.selectLoaded', 'infinite scroll names the loaded rows');

    await clickBox();
    assert.equal(box().checked, true);
    assert.equal(box().indeterminate, false);
    assert.equal(box().getAttribute('aria-label'), 'messageList.deselectAll');

    await clickBox();
    assert.equal(box(), null, 'clearing the selection closes the bar');
  });

  test('paginated mode names the page', async (t) => {
    useStore.setState({ scrollMode: 'paginated' });
    t.after(() => React.act(async () => { useStore.setState({ scrollMode: 'infinite' }); }));
    await mount({ rows: [MESSAGE, M2], threadedView: false });
    await ctrlClick('msg-1');
    assert.equal(box().getAttribute('aria-label'), 'messageList.selectPage');
    assert.equal(box().indeterminate, true);
  });

  test('rows selected elsewhere do not make the rows on screen look selected', async () => {
    await mount({ rows: [MESSAGE, M2, M3], threadedView: false });
    await ctrlClick('msg-b');
    await clickBox();
    assert.equal(box().checked, true);
    // Another page's rows, with the three still selected: the counts match, the rows do not.
    const others = ['p2-a', 'p2-b', 'p2-c'].map((id, i) => ({ ...MESSAGE, id, uid: 20 + i, message_id: `<${id}@example.com>` }));
    await React.act(async () => { useStore.setState({ messages: others }); });
    assert.equal(box().checked, false, 'none of the rows on screen is selected');
    assert.equal(box().indeterminate, false);
    await ctrlClick('p2-a');
    assert.equal(box().indeterminate, true, 'one of the three on screen is mixed');
  });
});

// #743: the total is the folder counter, which can say more mail exists than can be listed. A page
// that came back short used to leave Load more up, returning nothing every time it was pressed
// or the list was scrolled to the bottom.
describe('MessageList — a short page ends Load more (#743)', () => {
  test('8 rows under a counter of 60: no Load more, the end is shown', async (t) => {
    SERVED_TOTAL = 60;
    t.after(() => { SERVED_TOTAL = null; });
    const rows = Array.from({ length: 8 }, (_, i) => ({ ...MESSAGE, id: `short-${i}`, uid: 100 + i, message_id: `<short-${i}@example.com>` }));
    await mount({ rows, threadedView: false });
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)); });
    assert.equal(useStore.getState().hasMoreMessages, false);
    const text = container.textContent;
    assert.doesNotMatch(text, /messageList\.loadMore/);
    assert.match(text, /messageList\.noMoreMessages/);
  });
});

// #748: a resync after the app resumes waits for the list on screen to reload
// (utils/listRefreshClaims.js), and hears when it could not.
describe('MessageList: a resync waits for the list to reload', () => {
  const NEW = { ...MESSAGE, id: 'msg-resumed', uid: 7, message_id: '<resumed@example.com>', subject: 'Arrived while asleep' };
  const listFetches = () => CALLS.filter(c => c.path.includes('/mail/messages?')).length;

  test('resolves once the reload has landed, with the new mail on screen', async () => {
    const { refreshListAndWait } = await import('../utils/listRefreshClaims.js');
    await mount({ rows: [MESSAGE], threadedView: false });
    SERVED = [NEW, MESSAGE];
    let listedWhenDone = null;
    await React.act(async () => {
      await refreshListAndWait(window).then(() => {
        listedWhenDone = useStore.getState().messages.some(m => m.id === 'msg-resumed');
      });
    });
    assert.equal(listedWhenDone, true, 'the reload is in the list when the wait ends');
    assert.ok(container.querySelector('[data-msgid="msg-resumed"]'), 'and on screen');
  });

  test('a reload held behind a load in flight is the one it waits for', async () => {
    const { refreshListAndWait } = await import('../utils/listRefreshClaims.js');
    await mount({ rows: [MESSAGE], threadedView: false });
    const realFetch = globalThis.fetch;
    let release;
    const held = new Promise(r => { release = r; });
    let calls = 0;
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes('/mail/messages?')) {
        calls += 1;
        if (calls === 1) { await held; SERVED = [MESSAGE]; } else SERVED = [NEW, MESSAGE];
      }
      return realFetch(url, opts);
    };
    try {
      await React.act(async () => { useStore.setState(s => ({ messagesRefreshToken: s.messagesRefreshToken + 1 })); });
      let settled = false;
      let wait;
      await React.act(async () => { wait = refreshListAndWait(window).then(() => { settled = true; }); });
      await React.act(async () => { await new Promise(r => setTimeout(r, 20)); });
      assert.equal(settled, false, 'not done while the load it waits behind is in flight');
      // Released, then awaited in its own act: the held reload is started by an effect, which act
      // would hold back until a scope that is itself waiting on it ended.
      await React.act(async () => { release(); await new Promise(r => setTimeout(r, 50)); });
      await React.act(async () => { await wait; });
      assert.equal(settled, true);
      assert.ok(container.querySelector('[data-msgid="msg-resumed"]'), 'and the held reload has landed');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('rejects when the reload fails, leaving the list as it was', async () => {
    const { refreshListAndWait } = await import('../utils/listRefreshClaims.js');
    await mount({ rows: [MESSAGE], threadedView: false });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes('/mail/messages?')) throw new TypeError('Failed to fetch');
      return realFetch(url, opts);
    };
    try {
      let outcome = 'pending';
      await React.act(async () => {
        await refreshListAndWait(window).then(() => { outcome = 'done'; }, () => { outcome = 'failed'; });
      });
      assert.equal(outcome, 'failed');
      assert.ok(container.querySelector('[data-msgid="msg-1"]'), 'the rows on screen stay');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('a list showing search results has nothing to wait for', async () => {
    const { refreshListAndWait } = await import('../utils/listRefreshClaims.js');
    await mount({ rows: [MESSAGE], threadedView: false });
    await React.act(async () => { useStore.setState({ searchQuery: 'invoice' }); await new Promise(r => setTimeout(r, 400)); });
    const before = listFetches();
    let done = false;
    await React.act(async () => { await refreshListAndWait(window).then(() => { done = true; }); });
    assert.equal(done, true);
    assert.equal(listFetches(), before, 'and nothing was fetched for it');
    await React.act(async () => { useStore.setState({ searchQuery: '' }); await new Promise(r => setTimeout(r, 30)); });
  });

  test('with no list mounted it resolves at once', async () => {
    const { refreshListAndWait } = await import('../utils/listRefreshClaims.js');
    await React.act(async () => { root?.unmount(); });
    root = null;
    let done = false;
    await refreshListAndWait(window).then(() => { done = true; });
    assert.equal(done, true);
  });
});
describe('MessageList — a conversation listed twice', () => {
  // Two rows of one conversation share a React key (thread_id). When the list then reorders,
  // React keeps only one of them in its key map and never removes the other's DOM, so that row
  // stayed on screen through every mailbox the reader opened afterwards, until a reload.
  const ACCOUNT_B = { ...ACCOUNT, id: 'acct-2', email_address: 'b@example.com', name: 'B' };
  const at = hoursAgo => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
  const row = (id, thread_id, hoursAgo, extra = {}) => ({
    ...MESSAGE, id, thread_id, message_id: `<${id}@example.com>`, subject: `Subject ${id}`,
    date: at(hoursAgo), message_count: 1, unread_count: 1, ...extra,
  });
  const settle = () => React.act(async () => { await new Promise(r => setTimeout(r, 30)); });
  const refresh = async rows => {
    SERVED = rows;
    await React.act(async () => { window.dispatchEvent(new dom.window.CustomEvent('mailflow:refresh')); });
    await settle();
  };
  const listedIds = () => [...container.querySelectorAll('[data-msgid]')].map(el => el.getAttribute('data-msgid'));

  test('renders one row for it, and none is left behind in the next mailbox', async () => {
    const other = row('other', 'thr-other', 5);
    const stale = row('tb-1', 'thr-tb', 120);
    const fresh = row('tb-2', 'thr-tb', 1, { message_count: 2, unread_count: 1 });
    await mount({ rows: [fresh, other], threadedView: true, accounts: [ACCOUNT, ACCOUNT_B] });
    // The stale row of the conversation, as an Undo or a failed request puts it back.
    await React.act(async () => { useStore.setState({ messages: [fresh, other, stale] }); });
    assert.deepEqual(listedIds(), ['tb-2', 'other'], 'one row for the conversation, the newer one');

    // New mail on top reorders the list.
    await refresh([row('new', 'thr-new', 0), fresh, other]);
    assert.deepEqual(listedIds(), ['new', 'tb-2', 'other']);

    SERVED = [];
    await React.act(async () => { useStore.getState().setSelectedAccount('acct-2', 'INBOX'); });
    await settle();
    assert.deepEqual(listedIds(), [], 'no row of the last mailbox stays on screen');
  });
});

describe('MessageList — the conversation open under the unread filter', () => {
  // With the unread filter on, the server lists a conversation under its newest unread message. Once
  // the reader opens it and that message is read, a refresh lists the conversation under the next
  // unread one, and the list put the open row back beside it: the conversation was listed twice, on
  // top of the list rather than where it belongs.
  const at = hoursAgo => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
  const row = (id, thread_id, hoursAgo, extra = {}) => ({
    ...MESSAGE, id, thread_id, message_id: `<${id}@example.com>`, subject: `Subject ${id}`,
    date: at(hoursAgo), message_count: 1, unread_count: 1, ...extra,
  });
  const settle = () => React.act(async () => { await new Promise(r => setTimeout(r, 30)); });
  const refresh = async rows => {
    SERVED = rows;
    await React.act(async () => { window.dispatchEvent(new dom.window.CustomEvent('mailflow:refresh')); });
    await settle();
  };
  const listedIds = () => [...container.querySelectorAll('[data-msgid]')].map(el => el.getAttribute('data-msgid'));
  const storedIds = () => useStore.getState().messages.map(m => m.id);
  const openUnreadOnly = async rows => {
    await mount({ rows, threadedView: true });
    await React.act(async () => { container.querySelector('button[title="messageList.unreadOnly"]').click(); });
    await settle();
  };
  const read = async id => {
    await React.act(async () => {
      useStore.getState().setSelectedMessage(id);
      useStore.getState().updateMessage(id, { is_read: true, unread_count: 0 });
    });
  };

  test('stays one row, the one being read, where the server lists the conversation', async () => {
    const opened = row('c-5', 'thr-c', 2, { message_count: 5, unread_count: 5 });
    const next = row('c-4', 'thr-c', 3, { message_count: 5, unread_count: 4 });
    const other = row('p', 'thr-p', 30);
    await openUnreadOnly([opened, other]);
    await read('c-5');

    // New mail on top is what refreshes the list while the reader is in the conversation.
    await refresh([row('new', 'thr-new', 0), next, other]);
    assert.deepEqual(storedIds(), ['new', 'c-5', 'p'], 'the open row takes its conversation\'s place');
    assert.deepEqual(listedIds(), ['new', 'c-5', 'p']);
    assert.equal(useStore.getState().selectedMessageId, 'c-5');
  });

  test('a newer message in the conversation takes the row', async () => {
    const opened = row('c-5', 'thr-c', 2, { message_count: 5, unread_count: 5 });
    const other = row('p', 'thr-p', 30);
    await openUnreadOnly([opened, other]);
    await read('c-5');

    await refresh([row('c-6', 'thr-c', 0, { message_count: 6, unread_count: 5 }), other]);
    assert.deepEqual(storedIds(), ['c-6', 'p']);
    assert.deepEqual(listedIds(), ['c-6', 'p']);
  });

  test('a conversation the server no longer lists stays on top while it is read', async () => {
    const opened = row('c-5', 'thr-c', 2, { message_count: 5, unread_count: 1 });
    const other = row('p', 'thr-p', 30);
    await openUnreadOnly([opened, other]);
    await read('c-5');

    await refresh([other]);
    assert.deepEqual(storedIds(), ['c-5', 'p']);
  });
});

describe('MessageList — opening a conversation reads all of it', () => {
  // A conversation row is drawn unread while any message in it is (unread_count). Opening it marked
  // the row's own message read on the server, nothing else, while the row showed 0 unread: the next
  // refresh (the Sent copy of a reply arriving, typically) drew it unread again. With the reader's
  // reply as the row's own message, already read, opening it marked nothing at all.
  const settle = () => React.act(async () => { await new Promise(r => setTimeout(r, 30)); });
  const readIds = () => CALLS.filter(c => /bulk-read/.test(c.path) && c.body.read).flatMap(c => c.body.ids).sort();
  const at = hoursAgo => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
  const openConversation = async (row, thread) => {
    ROUTES[`/mail/thread?id=${row.thread_id}&folder=INBOX`] = [200, { messages: thread.map(m => ({ ...m, is_draft: false })) }];
    await mount({ rows: [row], threadedView: true });
    CALLS = [];
    await React.act(async () => {
      container.querySelector(`[data-msgid="${row.id}"] [draggable]`)
        .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await settle();
  };
  const conversation = (tag, replyRead) => {
    const base = { ...MESSAGE, thread_id: `thr-${tag}` };
    const older = { ...base, id: `${tag}-1`, uid: 71, message_id: `<${tag}-1@example.com>`, date: at(3) };
    const middle = { ...base, id: `${tag}-2`, uid: 72, message_id: `<${tag}-2@example.com>`, date: at(2) };
    const read = { ...base, id: `${tag}-3`, uid: 73, message_id: `<${tag}-3@example.com>`, date: at(1.5), is_read: true };
    const newest = { ...base, id: `${tag}-4`, uid: 74, message_id: `<${tag}-4@example.com>`, date: at(1), folder: replyRead ? 'Sent' : 'INBOX', is_read: replyRead };
    const row = { ...newest, message_count: 4, unread_count: replyRead ? 2 : 3 };
    return { row, thread: [older, middle, read, newest] };
  };

  test('the newest message unread: every unread message in it is read', async () => {
    const { row, thread } = conversation('ca', false);
    await openConversation(row, thread);
    assert.deepEqual(readIds(), ['ca-1', 'ca-2', 'ca-4']);
    assert.equal(useStore.getState().messages[0].unread_count, 0);
    await React.act(async () => { useStore.getState().setSelectedMessage(null); });
  });

  test('the newest message is the reader\'s own reply: the unread ones before it are read', async () => {
    const { row, thread } = conversation('cb', true);
    await openConversation(row, thread);
    assert.deepEqual(readIds(), ['cb-1', 'cb-2']);
    assert.equal(useStore.getState().messages[0].unread_count, 0);
    await React.act(async () => { useStore.getState().setSelectedMessage(null); });
  });
});

// #840: Snooze as a swipe action opens the row's Snooze picker; a time snoozes it, dismissing the
// picker leaves it where it was.
test('a swipe set to Snooze opens the picker, and only a chosen time snoozes the row', async () => {
  const width = window.innerWidth;
  window.innerWidth = 375;
  const swipe = async (dir) => {
    const row = container.querySelector('[data-msgid="msg-1"] .no-callout');
    assert.ok(row, 'the row is listed');
    await React.act(async () => {
      for (const [type, x] of [['touchstart', 200], ['touchmove', dir === 'left' ? 100 : 300], ['touchend', 100]]) {
        const event = new window.Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'touches', { value: [{ clientX: x, clientY: 100 }] });
        row.dispatchEvent(event);
      }
    });
  };
  // The innermost element reading exactly `text` (an option holds its icon beside the label).
  const byText = text => [...container.ownerDocument.querySelectorAll('div, span, button')].filter(el => el.textContent.trim() === text).at(-1);
  try {
    useStore.setState({ swipeActions: { left: 'snooze', right: 'markRead' } });
    await mount({ rows: [{ ...MESSAGE }], threadedView: false });
    CALLS = [];
    await swipe('left');
    assert.ok(byText('contextMenu.snooze.threeHours'), 'the Snooze picker opens');
    // Dismissed: the scrim behind the menu closes it, and nothing is snoozed.
    const scrim = [...container.ownerDocument.querySelectorAll('div[aria-hidden]')].find(el => el.style.zIndex === '3999');
    await React.act(async () => { scrim.click(); });
    assert.equal(byText('contextMenu.snooze.threeHours'), undefined, 'the picker closed');
    assert.ok(container.querySelector('[data-msgid="msg-1"]'), 'the row stays');
    assert.equal(CALLS.some(c => c.path.includes('/snooze')), false);

    await swipe('left');
    await React.act(async () => { byText('contextMenu.snooze.threeHours').click(); });
    const snoozed = CALLS.find(c => c.method === 'POST' && c.path === '/api/mail/messages/msg-1/snooze');
    assert.ok(snoozed, 'a chosen time snoozes the message');
    assert.ok(Date.parse(snoozed.body.until) > Date.now() + 2.9 * 3600_000);
    assert.equal(useStore.getState().messages.some(m => m.id === 'msg-1'), false, 'and takes it out of the list');
  } finally {
    window.innerWidth = width;
    await React.act(async () => { root.unmount(); root = null; useStore.setState({ swipeActions: { left: 'archive', right: 'markRead' }, notifications: [] }); });
  }
});

// #793: the spam shortcut. With rows selected it is the selection bar's Mark as spam; with none it
// is left to the pane showing the open message (markSpamOpen). Unmounting sends a pending action at
// once, so the tests read what reached the server without waiting out the undo window.
describe('MessageList — the spam shortcut (#793)', () => {
  // Each test its own ids: a message reported as spam stays held out of the list for a while.
  let S1, S2, S3;
  let run = 0;
  beforeEach(() => {
    run++;
    [S1, S2, S3] = [1, 2, 3].map(n => ({ ...MESSAGE, id: `sp${run}-${n}`, uid: 30 + run * 3 + n, message_id: `<sp${run}-${n}@example.com>`, subject: `Spam test ${n}` }));
  });
  const FOLDERS = [{ path: 'INBOX', name: 'INBOX' }, { path: 'Junk', name: 'Junk', special_use: '\\Junk' }];
  const CHECK = 'svg[stroke-width="3"] polyline[points="20 6 9 17 4 12"]';
  const select = async (...ids) => {
    await React.act(async () => { useStore.getState().setSelectedMessage(ids[0]); });
    for (const id of ids.slice(1)) {
      const row = container.querySelector(`[data-msgid="${id}"]`);
      await React.act(async () => {
        (row.querySelector('[draggable]') || row).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
      });
    }
    const checked = [...container.querySelectorAll('[data-msgid]')].filter(r => r.querySelector(CHECK)).map(r => r.getAttribute('data-msgid'));
    assert.deepEqual(checked.sort(), [...ids].sort(), 'precondition: the rows are selected');
  };
  const rowIds = () => [...container.querySelectorAll('[data-msgid]')].map(r => r.getAttribute('data-msgid'));
  const spamSent = () => CALLS.filter(c => c.method === 'POST' && /\/mail\/messages\/[^/]+\/spam$/.test(c.path)).map(c => c.path.split('/messages/')[1]).sort();
  // What the page does when it is hidden: sends whatever is still in its undo window.
  async function flush() {
    await React.act(async () => { await flushUndoables(); await new Promise(r => setTimeout(r, 30)); });
    await React.act(async () => root.unmount());
    root = null;
    await React.act(async () => { await new Promise(r => setTimeout(r, 30)); useStore.setState({ selectedMessageId: null, notifications: [] }); });
  }
  let opened;
  const onOpen = () => { opened++; };
  beforeEach(() => { opened = 0; shortcutBus.on('markSpamOpen', onOpen); });
  afterEach(() => { shortcutBus.off('markSpamOpen', onOpen); ROUTES = {}; });

  test('with rows selected, reports exactly those, as the selection bar does', async () => {
    await mount({ rows: [S1, S2, S3], threadedView: false });
    await React.act(async () => { useStore.setState({ folders: { 'acct-1': FOLDERS }, notifications: [] }); });
    await select(S1.id, S3.id);
    CALLS = [];
    await React.act(async () => { shortcutBus.emit('markSpam'); });
    assert.deepEqual(rowIds(), [S2.id], 'the reported rows leave the list');
    assert.ok(useStore.getState().notifications.some(n => typeof n.onUndo === 'function'), 'with an undo');
    assert.equal(opened, 0, 'the open message is not reported as well');
    await flush();
    assert.deepEqual(spamSent(), [`${S1.id}/spam`, `${S3.id}/spam`]);
  });

  test('loads a folder list it does not have yet, then reports the selection', async () => {
    ROUTES['/accounts/acct-1/folders'] = [200, FOLDERS];
    await mount({ rows: [S1, S2, S3], threadedView: false });
    await React.act(async () => { useStore.setState({ folders: {}, notifications: [] }); });
    await select(S1.id, S2.id);
    CALLS = [];
    await React.act(async () => { shortcutBus.emit('markSpam'); await new Promise(r => setTimeout(r, 30)); });
    assert.deepEqual(rowIds(), [S3.id]);
    await flush();
    assert.deepEqual(spamSent(), [`${S1.id}/spam`, `${S2.id}/spam`]);
  });

  test('a selection already in Junk is left alone: the key never means Not spam', async () => {
    const inJunk = [S1, S3].map(m => ({ ...m, folder: 'Junk' }));
    await mount({ rows: inJunk, threadedView: false, folder: 'Junk' });
    await React.act(async () => { useStore.setState({ folders: { 'acct-1': FOLDERS }, notifications: [] }); });
    await select(S1.id, S3.id);
    CALLS = [];
    await React.act(async () => { shortcutBus.emit('markSpam'); await new Promise(r => setTimeout(r, 30)); });
    assert.deepEqual(rowIds().sort(), [S1.id, S3.id]);
    assert.equal(opened, 0);
    await flush();
    assert.deepEqual(CALLS.filter(c => /\/(spam|ham)$/.test(c.path)), []);
  });

  test('with nothing selected, the pane showing the open message takes it', async () => {
    await mount({ rows: [S1, S2], threadedView: false });
    await React.act(async () => { useStore.setState({ folders: { 'acct-1': FOLDERS }, notifications: [] }); useStore.getState().setSelectedMessage(S1.id); });
    CALLS = [];
    await React.act(async () => { shortcutBus.emit('markSpam'); });
    assert.equal(opened, 1);
    assert.deepEqual(rowIds(), [S1.id, S2.id], 'the list itself takes nothing');
    await flush();
    assert.deepEqual(spamSent(), []);
  });
});

// #866: Escape in the search box gives the keyboard back to the app, keeping the search.
describe('MessageList — Escape in the search box', () => {
  const A = { ...MESSAGE, id: 'esc-1', uid: 71, message_id: '<esc1@example.com>' };
  const B = { ...MESSAGE, id: 'esc-2', uid: 72, message_id: '<esc2@example.com>' };
  const searchBox = () => container.querySelector('input[placeholder="messageList.search"]');
  const escapeIn = el => React.act(async () => {
    el.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
  const checked = () => [...container.querySelectorAll('[data-msgid]')].filter(r => r.querySelector('svg[stroke-width="3"] polyline[points="20 6 9 17 4 12"]')).length;

  test('leaves the field and keeps the query', async () => {
    await mount({ rows: [A, B], threadedView: false });
    const search = searchBox();
    await React.act(async () => { search.focus(); useStore.getState().setSearchQuery('from:ann'); });
    assert.equal(document.activeElement, search);
    await escapeIn(search);
    assert.notEqual(document.activeElement, search, 'the field is left');
    assert.equal(useStore.getState().searchQuery, 'from:ann', 'the search stays');
    await React.act(async () => { useStore.getState().setSearchQuery(''); root.unmount(); root = null; });
  });

  test('leaves a selection alone, which Escape in the list clears', async () => {
    await mount({ rows: [A, B], threadedView: false });
    await React.act(async () => { useStore.getState().setSelectedMessage(A.id); });
    const rowB = container.querySelector(`[data-msgid="${B.id}"]`);
    await React.act(async () => {
      (rowB.querySelector('[draggable]') || rowB).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
    });
    assert.equal(checked(), 2, 'precondition: two rows selected');
    const search = searchBox();
    await React.act(async () => { search.focus(); });
    await escapeIn(search);
    assert.notEqual(document.activeElement, search);
    assert.equal(checked(), 2, 'the selection stays');
    await escapeIn(document.body);
    assert.equal(checked(), 0, 'and the next Escape clears it, as before');
    await React.act(async () => { root.unmount(); root = null; });
  });
});

// #849: the move shortcut. With rows selected it opens the selection bar's Move picker; with none
// it is left to the pane showing the open message (moveToFolderOpen).
describe('MessageList — the move shortcut (#849)', () => {
  const R1 = { ...MESSAGE, id: 'mv-1', uid: 81, message_id: '<mv1@example.com>' };
  const R2 = { ...MESSAGE, id: 'mv-2', uid: 82, message_id: '<mv2@example.com>' };
  const filter = () => container.querySelector('input[placeholder="contextMenu.folders.search"]');
  let opened = 0;
  const onOpen = () => { opened++; };
  beforeEach(() => { opened = 0; shortcutBus.on('moveToFolderOpen', onOpen); });
  afterEach(async () => {
    shortcutBus.off('moveToFolderOpen', onOpen);
    ROUTES = {};
    if (root) { await React.act(async () => root.unmount()); root = null; }
  });

  test('with rows selected, opens the selection bar\'s Move picker, once', async () => {
    ROUTES['/accounts/acct-1/folders'] = [200, [{ path: 'INBOX', name: 'INBOX' }, { path: 'Projects', name: 'Projects' }]];
    await mount({ rows: [R1, R2], threadedView: false });
    await React.act(async () => { useStore.getState().setSelectedMessage(R1.id); });
    const row = container.querySelector(`[data-msgid="${R2.id}"]`);
    await React.act(async () => {
      (row.querySelector('[draggable]') || row).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
    });
    assert.equal(filter(), null);
    await React.act(async () => { shortcutBus.emit('moveToFolder'); await new Promise(r => setTimeout(r, 30)); });
    assert.ok(filter(), 'the picker is open');
    await React.act(async () => { shortcutBus.emit('moveToFolder'); await new Promise(r => setTimeout(r, 30)); });
    assert.ok(filter(), 'pressed again it stays open');
    assert.equal(opened, 0);
  });

  test('with nothing selected, the pane takes it', async () => {
    await mount({ rows: [R1, R2], threadedView: false });
    await React.act(async () => { useStore.getState().setSelectedMessage(R1.id); shortcutBus.emit('moveToFolder'); });
    assert.equal(opened, 1);
    assert.equal(filter(), null);
  });
});

describe('MessageList — stars in a conversation (#903)', () => {
  // The row stands for the conversation: it shows a star when any of its messages is starred
  // (others_starred, from the server), not only when its newest is. Expanded, each message shows
  // its own. Each test uses its own thread id: the thread guards are module state.
  const conversation = (n, { olderStarred = false, newestStarred = false, sentStarred = false } = {}) => {
    const t0 = Date.now() - n * 60_000;
    const older = { ...MESSAGE, id: `s-old-${n}`, uid: 300 + n, message_id: `<s-old-${n}@example.com>`, thread_id: `thr-903-${n}`, date: new Date(t0 - 3_600_000).toISOString(), is_starred: olderStarred };
    const sent = { ...MESSAGE, id: `s-sent-${n}`, uid: 500 + n, folder: 'Sent', message_id: `<s-sent-${n}@example.com>`, thread_id: `thr-903-${n}`, date: new Date(t0 - 1_800_000).toISOString(), is_starred: sentStarred };
    const newest = { ...MESSAGE, id: `s-new-${n}`, uid: 400 + n, message_id: `<s-new-${n}@example.com>`, thread_id: `thr-903-${n}`, date: new Date(t0).toISOString(), is_starred: newestStarred };
    ROUTES[`/mail/thread?id=thr-903-${n}&folder=INBOX`] = [200, { messages: [older, sent, newest].map(m => ({ ...m, is_draft: false })) }];
    return { ...newest, message_count: 3, unread_count: 3, others_starred: olderStarred };
  };
  const settle = () => React.act(async () => { await new Promise(r => setTimeout(r, 30)); });
  const click = async (el) => {
    await React.act(async () => { el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await settle();
  };
  const rowStar = id => container.querySelector(`[data-msgid="${id}"] [data-testid="thread-row-star"]`);
  const childStars = id => [...container.querySelectorAll(`[data-msgid="${id}"] [data-testid="thread-message-star"]`)];
  const expand = async (id) => {
    await click(container.querySelector(`[data-msgid="${id}"] button[aria-expanded]`));
  };
  const starCalls = () => CALLS
    .map(c => ({ id: c.path.match(/messages\/([^/]+)\/star$/)?.[1], starred: c.body?.starred }))
    .filter(c => c.id)
    .sort((a, b) => a.id.localeCompare(b.id));
  const start = async (rows) => {
    await mount({ rows, threadedView: true });
    await React.act(async () => { useStore.setState({ hoverQuickActions: true, hoverActionSet: ['markRead', 'star', 'delete', 'move'] }); });
    CALLS = [];
  };

  test('a row shows a star when an older message of it is starred, not only its newest', async () => {
    const starredOlder = conversation(1, { olderStarred: true });
    const none = conversation(2);
    await start([starredOlder, none]);
    assert.ok(rowStar(starredOlder.id), 'the row of a conversation with a starred older message shows a star');
    assert.equal(rowStar(none.id), null, 'a conversation with nothing starred shows none');
  });

  test('its star unstars the whole conversation, rather than starring it again', async () => {
    const row = conversation(3, { olderStarred: true });
    await start([row]);
    await click(rowStar(row.id));
    assert.deepEqual(starCalls(), [
      { id: 's-new-3', starred: false }, { id: 's-old-3', starred: false }, { id: 's-sent-3', starred: false },
    ]);
    assert.equal(rowStar(row.id), null, 'the star is gone');
    const listed = useStore.getState().messages.find(m => m.id === row.id);
    assert.equal(listed.others_starred, false);
  });

  test('the hover and menu say Unstar for such a row', async () => {
    const row = conversation(4, { olderStarred: true });
    await start([row]);
    const header = container.querySelector(`[data-msgid="${row.id}"] [draggable]`);
    await React.act(async () => { header.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true })); });
    assert.ok(container.querySelector(`[data-msgid="${row.id}"] button[title="contextMenu.unstar"]`));
    assert.equal(container.querySelector(`[data-msgid="${row.id}"] button[title="contextMenu.star"]`), null);
  });

  test('expanded, each starred message shows its star, and its star unstars that message alone', async () => {
    const row = conversation(5, { olderStarred: true });
    await start([row]);
    await expand(row.id);
    const stars = childStars(row.id);
    assert.equal(stars.length, 1, 'only the starred message has a star');
    await click(stars[0]);
    assert.deepEqual(starCalls(), [{ id: 's-old-5', starred: false }]);
    assert.equal(childStars(row.id).length, 0);
    assert.equal(rowStar(row.id), null, 'nothing in the conversation is starred any more, so the row loses its star');
  });

  test('a message starred elsewhere (the reading pane, another device) stars its row', async () => {
    const row = conversation(6);
    await start([row]);
    await expand(row.id);
    assert.equal(rowStar(row.id), null);
    await React.act(async () => { useStore.getState().updateMessage('s-old-6', { is_starred: true }); });
    assert.ok(rowStar(row.id), 'starred in the Inbox: the row shows it');
    assert.equal(childStars(row.id).length, 1);
    await React.act(async () => { useStore.getState().updateMessage('s-old-6', { is_starred: false }); });
    assert.equal(rowStar(row.id), null, 'and unstarred, it no longer does');
  });

  test('a reply starred in Sent does not star the Inbox row, as after a reload', async () => {
    const row = conversation(7);
    await start([row]);
    await expand(row.id);
    await React.act(async () => { useStore.getState().updateMessage('s-sent-7', { is_starred: true }); });
    assert.equal(rowStar(row.id), null);
    assert.equal(childStars(row.id).length, 1, 'the expanded list still shows the reply as starred');
  });

  test('a read change of one message leaves the row\'s star as it was', async () => {
    const row = conversation(8, { olderStarred: true });
    await start([row]);
    await expand(row.id);
    await React.act(async () => { useStore.getState().updateMessage('s-old-8', { is_read: true }); });
    assert.ok(rowStar(row.id));
  });
});

describe('Gmail rows on a touch screen at desktop width', () => {
  const desktopMatchMedia = dom.window.matchMedia;
  beforeEach(() => {
    dom.window.matchMedia = (q) => ({ matches: q === '(pointer: coarse)', addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
    globalThis.matchMedia = dom.window.matchMedia;
  });
  afterEach(async () => {
    dom.window.matchMedia = desktopMatchMedia;
    globalThis.matchMedia = desktopMatchMedia;
    await React.act(async () => useStore.setState({ layout: 'comfortable' }));
  });

  for (const [label, rows, threadedView, id] of [
    ['a message row', [{ ...MESSAGE, id: 'gmail-touch-1', uid: 81 }], false, 'gmail-touch-1'],
    ['a conversation row', [{ ...THREAD, id: 'gmail-touch-2', uid: 82, thread_id: 'thr-gmail-touch' }], true, 'gmail-touch-2'],
  ]) {
    test(`${label} is a Gmail row that still swipes and does not drag`, async () => {
      await React.act(async () => useStore.setState({ layout: 'gmail' }));
      await mount({ rows, threadedView });
      const el = draggableIn(id);
      assert.ok(el.classList.contains('mail-list-row'), 'the Gmail skin styles it');
      assert.ok(el.classList.contains('no-callout'), 'the touch callout stays suppressed');
      assert.equal(el.getAttribute('draggable'), 'false');
      assert.equal(el.style.touchAction, 'pan-y', 'the swipe handlers stay attached');
      assert.ok(el.querySelector('.gmail-row-controls'), 'checkbox and star are on the row');
    });
  }
});

describe('Gmail skin keeps existing mailbox actions', () => {
  for (const threadedView of [false, true]) {
    test(`checkbox selection and star use upstream handlers (${threadedView ? 'conversation' : 'message'})`, async () => {
      const row = threadedView ? THREAD : MESSAGE;
      try {
        await React.act(async () => useStore.setState({ layout: 'gmail', selectedMessageId: null }));
        await mount({ rows: [row], threadedView });
        const control = container.querySelector('.gmail-row-controls');
        assert.ok(control, 'Gmail shows persistent checkbox and star controls');
        await React.act(async () => control.querySelector('input').click());
        assert.equal(control.querySelector('input').checked, true);
        assert.equal(useStore.getState().selectedMessageId, null, 'selecting does not open mail');
        assert.ok(container.querySelector('.mail-bulk-toolbar'), 'existing bulk toolbar opens');
        await React.act(async () => control.querySelector('input').click());
        assert.equal(control.querySelector('input').checked, false);
        assert.equal(container.querySelector('.mail-bulk-toolbar'), null);
        CALLS = [];
        await React.act(async () => control.querySelector('button').click());
        assert.ok(CALLS.some(c => c.path.includes('/star')), 'existing star endpoint is used');
        assert.equal(useStore.getState().selectedMessageId, null, 'starring does not open mail');
        await React.act(async () => useStore.setState({ layout: 'comfortable' }));
        assert.equal(container.querySelector('.gmail-row-controls'), null, 'other layouts keep their own row presentation');
      } finally {
        await React.act(async () => useStore.setState({ layout: 'comfortable' }));
      }
    });
  }

  test('a conversation row starred by an older message shows the Gmail star filled, and it unstars them all (#903)', async () => {
    const row = { ...THREAD, id: 'gmail-others-starred', uid: 83, thread_id: 'thr-gmail-others', is_starred: false, others_starred: true };
    try {
      await React.act(async () => useStore.setState({ layout: 'gmail', selectedMessageId: null }));
      await mount({ rows: [row], threadedView: true });
      const star = container.querySelector('.gmail-row-star');
      assert.equal(star.getAttribute('aria-pressed'), 'true');
      assert.equal(container.querySelector('[data-testid="thread-row-star"]'), null, 'the classic star stays hidden');
      CALLS = [];
      await React.act(async () => star.click());
      assert.ok(CALLS.some(c => /\/star$/.test(c.path) && c.body?.starred === false), 'its star unstars rather than starring again');
    } finally {
      await React.act(async () => useStore.setState({ layout: 'comfortable' }));
    }
  });
});

test('Gmail header search stays mounted behind reader navigation and reveals its results', async () => {
  const slot = document.createElement('div');
  document.body.appendChild(slot);
  try {
    await React.act(async () => useStore.setState({ layout: 'gmail', selectedMessageId: null, searchQuery: '' }));
    await mount({ rows: [MESSAGE], threadedView: false });
    const render = hidden => React.act(async () => root.render(React.createElement('div', { style: { display: hidden ? 'none' : 'flex' } },
      React.createElement(MessageList, { searchTarget: slot }))));
    await render(false);
    const input = slot.querySelector('input');
    assert.ok(input, 'same mailbox search is placed in the header');
    for (let i = 0; i < 3; i++) {
      await React.act(async () => useStore.setState({ selectedMessageId: MESSAGE.id, showContacts: true }));
      await render(true);
      assert.equal(slot.querySelector('input'), input, 'reader navigation does not remount the search');
      await React.act(async () => input.focus());
      assert.equal(useStore.getState().selectedMessageId, MESSAGE.id, 'tabbing to header search does not close the reader');
      assert.equal(useStore.getState().showContacts, true, 'focus alone does not navigate');
      await React.act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, `from:friend${i}`);
        input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      });
      assert.equal(useStore.getState().selectedMessageId, null, 'editing header search closes the reader');
      assert.equal(useStore.getState().showContacts, false, 'results are not hidden behind Contacts');
      await render(false);
      assert.equal(slot.querySelector('input'), input);
      await React.act(async () => input.blur());
    }
    await React.act(async () => root.unmount());
    root = null;
    assert.equal(slot.children.length, 0);
  } finally {
    slot.remove();
    await React.act(async () => useStore.setState({ layout: 'comfortable', selectedMessageId: null, showContacts: false, searchQuery: '' }));
  }
});


test('typing in the header search while a message is open goes back in history once', async () => {
  const slot = document.createElement('div');
  document.body.appendChild(slot);
  const realBack = dom.window.history.back;
  const realHistory = globalThis.history;
  let backs = 0;
  try {
    globalThis.history = dom.window.history;
    await React.act(async () => useStore.setState({ layout: 'gmail', selectedMessageId: MESSAGE.id, searchQuery: '' }));
    dom.window.history.replaceState({ mailflow: 'message' }, '');
    dom.window.history.back = () => { backs += 1; };
    await mount({ rows: [MESSAGE], threadedView: false });
    await React.act(async () => root.render(React.createElement(MessageList, { searchTarget: slot })));
    const input = slot.querySelector('input');
    for (const value of ['l', 'la', 'lau']) {
      await React.act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, value);
        input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      });
    }
    assert.equal(backs, 1, 'popstate has not landed yet, and the reader is still closed only once');
    assert.equal(useStore.getState().selectedMessageId, null);
    assert.equal(useStore.getState().searchQuery, 'lau');
  } finally {
    dom.window.history.back = realBack;
    dom.window.history.replaceState(null, '');
    if (realHistory === undefined) delete globalThis.history; else globalThis.history = realHistory;
    slot.remove();
    if (root) { await React.act(async () => root.unmount()); root = null; }
    await React.act(async () => useStore.setState({ layout: 'comfortable', selectedMessageId: null, searchQuery: '' }));
  }
});

test('other layouts render the search where it always was, not in a portal', async () => {
  await mount({ rows: [MESSAGE], threadedView: false });
  assert.ok(container.querySelector('.mail-list-header .mail-search input'));
  assert.equal(container.querySelector('.mail-search-placeholder'), null);
});

test('a phone keeps MailFlow\'s own rows in the Gmail layout: Select and the row menu, no row controls', async () => {
  const previousWidth = window.innerWidth;
  try {
    window.innerWidth = 390;
    await React.act(async () => useStore.setState({ layout: 'gmail' }));
    await mount({ rows: [MESSAGE], threadedView: false });
    assert.equal(container.querySelector('.gmail-row-controls'), null);
    assert.ok(container.querySelector('.mail-mobile-header [aria-label="messageList.selectMessages"]'), 'Select stays');
    assert.ok(container.querySelector('[data-msgid="msg-1"] .no-callout'), 'the touch row stays');
  } finally {
    window.innerWidth = previousWidth;
    if (root) { await React.act(async () => root.unmount()); root = null; }
    await React.act(async () => useStore.setState({ layout: 'comfortable' }));
  }
});

test('Gmail mobile toolbar exposes every existing action at enlarged text', async () => {
  const previousWidth = window.innerWidth;
  const previousFontSize = useStore.getState().fontSize;
  try {
    window.innerWidth = 390;
    await React.act(async () => useStore.setState({ layout: 'gmail', fontSize: 150 }));
    await mount({ rows: [MESSAGE], threadedView: false });
    const header = container.querySelector('.mail-mobile-header');
    assert.ok(header, 'mobile header carries the scoped wrapping hook');
    for (const label of ['Menu', 'messageList.sync', 'contacts.title', 'messageList.selectMessages']) {
      const button = header.querySelector(`[aria-label="${label}"]`);
      assert.ok(button, `${label} remains available`);
      assert.equal(button.style.minWidth, '44px');
      assert.equal(button.style.minHeight, '44px');
    }
    await React.act(async () => header.querySelector('[aria-label="messageList.selectMessages"]').click());
    assert.ok(container.querySelector('.mail-bulk-toolbar'), 'Select keeps its existing handler');
  } finally {
    window.innerWidth = previousWidth;
    if (root) { await React.act(async () => root.unmount()); root = null; }
    await React.act(async () => useStore.setState({ layout: 'comfortable', fontSize: previousFontSize }));
  }
});

test('Superhuman rows are inline only on desktop and retain native row interactions', async () => {
  const originalWidth = window.innerWidth;
  try {
    for (const [row, threadedView] of [[MESSAGE, false], [THREAD, true]]) {
      useStore.setState({ layout: 'superhuman' });
      await mount({ rows: [row], threadedView });
      const draggable = draggableIn(row.id);
      assert.ok(draggable.closest('.mail-inline-rows'));
      for (const part of ['sender', 'subject', 'snippet', 'date']) {
        assert.ok(draggable.querySelector(`.mail-row-${part}`), part);
      }
      assert.ok(container.querySelector('.mail-inline-rows [style*="--layout-row-align"]'), 'the avatar and text share a centre line');
      if (row === THREAD) {
        assert.match(draggable.getAttribute('style'), /padding: var\(--layout-inline-row-padding, 11px 14px\)/);
      } else {
        assert.match(draggable.getAttribute('style'), /padding: var\(--layout-inline-row-padding, var\(--layout-row-py, 11px\) var\(--layout-row-px, 14px\)\)/);
      }
      const scope = readFileSync(new URL('../index.css', import.meta.url), 'utf8')
        .match(/\[data-mailflow-layout="superhuman"\] \.mail-inline-rows \{([^}]*)\}/)[1];
      assert.match(scope, /--layout-inline-row-padding: 6px 14px/);
      assert.doesNotMatch(scope, /--layout-row-p[xy]/, 'one padding mechanism: the inline-row variable alone');
      assert.equal(draggable.draggable, true);
      await React.act(async () => {
        draggable.dispatchEvent(new window.MouseEvent('click', { bubbles: true, ctrlKey: true }));
      });
      assert.ok(container.querySelector('[title="messageList.markReadSelected"]'), 'modifier click opens the selection toolbar');
    }
    window.innerWidth = 500;
    useStore.setState({ layout: 'superhuman' });
    await mount({ rows: [MESSAGE], threadedView: false });
    assert.equal(container.querySelector('.mail-inline-rows'), null);
    assert.equal(draggableIn(MESSAGE.id).draggable, false);
  } finally {
    window.innerWidth = originalWidth;
    if (root) await React.act(async () => root.unmount());
    root = null;
    useStore.setState({ layout: 'comfortable' });
  }
});

test('rapid GTD reader navigation keeps each intent while opens are pending', async (t) => {
  const { api } = await import('../utils/api.js');
  const original = useStore.getState();
  const oldGet = api.getMessage;
  const todo = [1, 2, 3].map(n => ({ ...MESSAGE, id: `rapid-${n}`, message_id: `<rapid-${n}@example.com>`, is_read: true }));
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(async () => {
    release(); api.getMessage = oldGet;
    if (root) await React.act(async () => root.unmount());
    root = null; ROUTES = {};
    useStore.setState({ layout: original.layout, selectedMessageId: null, activeGtdTab: null, gtdSections: null, enabledPlugins: original.enabledPlugins });
  });
  useStore.setState({ layout: 'superhuman', selectedMessageId: null });
  await mount({ rows: [MESSAGE], threadedView: false, accounts: [{ ...ACCOUNT, gtd_enabled: true }] });
  api.getMessage = async id => { await gate; return todo.find(row => row.id === id); };
  await React.act(async () => useStore.setState({ enabledPlugins: ['gtd'], activeGtdTab: 'todo', gtdSections: { todo: { threads: todo } }, selectedMessageId: todo[0].id }));
  await React.act(async () => { shortcutBus.emit('nextMessage'); shortcutBus.emit('nextMessage'); });
  await React.act(async () => { release(); });
  assert.equal(useStore.getState().selectedMessageId, todo[2].id);
});

test('failed GTD navigation clears the pending destination', async (t) => {
  const { api } = await import('../utils/api.js');
  const original = useStore.getState();
  const oldGet = api.getMessage;
  const todo = [1, 2, 3].map(n => ({ ...MESSAGE, id: `fail-nav-${n}`, message_id: `<fail-nav-${n}@example.com>`, is_read: true }));
  const requested = [];
  const refetches = [];
  t.after(async () => {
    api.getMessage = oldGet;
    if (root) await React.act(async () => root.unmount());
    root = null; ROUTES = {};
    useStore.setState({ layout: original.layout, selectedMessageId: null, activeGtdTab: null, gtdSections: null, enabledPlugins: original.enabledPlugins, scheduleGtdSectionsFetch: original.scheduleGtdSectionsFetch });
  });
  // A miss refetches the sections on a 400 ms debounce. Left real, that timer outlives this test and
  // replaces the sections of whichever test is running when it fires.
  useStore.setState({ layout: 'superhuman', selectedMessageId: null, scheduleGtdSectionsFetch: () => refetches.push(true) });
  await mount({ rows: [MESSAGE], threadedView: false, accounts: [{ ...ACCOUNT, gtd_enabled: true }] });
  api.getMessage = async id => { requested.push(id); return requested.length === 1 ? null : todo.find(row => row.id === id); };
  await React.act(async () => useStore.setState({ enabledPlugins: ['gtd'], activeGtdTab: 'todo', gtdSections: { todo: { threads: todo } }, selectedMessageId: todo[0].id }));
  await React.act(async () => { shortcutBus.emit('nextMessage'); });
  await React.act(async () => { shortcutBus.emit('nextMessage'); });
  assert.deepEqual(requested, [todo[1].id, todo[1].id]);
  assert.equal(useStore.getState().selectedMessageId, todo[1].id);
  assert.equal(refetches.length, 1, 'the miss asked for fresh sections once');
});

test('pending GTD navigation cannot select over a clear or a changed reader, or into a changed folder', async (t) => {
  const { api } = await import('../utils/api.js');
  const original = useStore.getState();
  const oldGet = api.getMessage;
  const todo = [1, 2].map(n => ({ ...MESSAGE, id: `scope-nav-${n}`, message_id: `<scope-nav-${n}@example.com>`, is_read: true }));
  const requested = [];
  let release;
  let gate;
  const hold = () => { gate = new Promise(resolve => { release = resolve; }); requested.length = 0; };
  hold();
  t.after(async () => {
    release(); api.getMessage = oldGet;
    if (root) await React.act(async () => root.unmount());
    root = null; ROUTES = {};
    useStore.setState({ layout: original.layout, selectedFolder: original.selectedFolder, selectedMessageId: null, activeGtdTab: null, gtdSections: null, enabledPlugins: original.enabledPlugins });
  });
  useStore.setState({ layout: 'superhuman', selectedMessageId: null });
  await mount({ rows: [MESSAGE], threadedView: false, accounts: [{ ...ACCOUNT, gtd_enabled: true }] });
  api.getMessage = async id => { requested.push(id); await gate; return todo.find(row => row.id === id); };
  await React.act(async () => useStore.setState({ enabledPlugins: ['gtd'], activeGtdTab: 'todo', gtdSections: { todo: { threads: todo } }, selectedMessageId: todo[0].id }));

  // An explicit clear in the same folder while the open is pending stays cleared after the fetch.
  await React.act(async () => shortcutBus.emit('nextMessage'));
  assert.deepEqual(requested, [todo[1].id], 'the open is pending on its gate');
  await React.act(async () => useStore.setState({ selectedMessageId: null }));
  await React.act(async () => { release(); });
  assert.equal(useStore.getState().selectedMessageId, null, 'a cleared selection stays cleared after the fetch');

  // A reader that took over while the open was pending keeps its own selection.
  hold();
  await React.act(async () => useStore.setState({ selectedMessageId: todo[0].id }));
  await React.act(async () => shortcutBus.emit('nextMessage'));
  assert.deepEqual(requested, [todo[1].id], 'the open is pending again');
  await React.act(async () => useStore.setState({ selectedMessageId: MESSAGE.id }));
  await React.act(async () => { release(); });
  assert.equal(useStore.getState().selectedMessageId, MESSAGE.id, 'the reader that took over stays selected');

  hold();
  await React.act(async () => useStore.setState({ selectedMessageId: todo[0].id }));
  await React.act(async () => shortcutBus.emit('nextMessage'));
  assert.deepEqual(requested, [todo[1].id], 'the open is pending once more');
  await React.act(async () => useStore.setState({ selectedFolder: 'Archive', selectedMessageId: null }));
  await React.act(async () => { release(); });
  assert.equal(useStore.getState().selectedMessageId, null);
});

test('a pending GTD Enter does not open after the tab changes', async (t) => {
  const { api } = await import('../utils/api.js');
  const original = useStore.getState();
  const oldGet = api.getMessage;
  const todo = [{ ...MESSAGE, id: 'enter-race-1', message_id: '<enter-race-1@example.com>', is_read: true }];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(async () => {
    release(); api.getMessage = oldGet;
    if (root) await React.act(async () => root.unmount());
    root = null; ROUTES = {};
    useStore.setState({ layout: original.layout, selectedMessageId: null, activeGtdTab: null, gtdSections: null, enabledPlugins: original.enabledPlugins });
  });
  useStore.setState({ layout: 'superhuman', selectedMessageId: null });
  await mount({ rows: [MESSAGE], threadedView: false, accounts: [{ ...ACCOUNT, gtd_enabled: true }] });
  api.getMessage = async id => { await gate; return todo.find(row => row.id === id); };
  await React.act(async () => useStore.setState({ enabledPlugins: ['gtd'], activeGtdTab: 'todo', gtdSections: { todo: { threads: todo } } }));
  await React.act(async () => shortcutBus.emit('openMessage'));
  await React.act(async () => useStore.setState({ activeGtdTab: null }));
  await React.act(async () => { release(); });
  assert.equal(useStore.getState().selectedMessageId, null);
});


test('Escape cancels a pending GTD Enter, and a later Enter still opens', async (t) => {
  const { api } = await import('../utils/api.js');
  const original = useStore.getState();
  const oldGet = api.getMessage;
  const todo = [{ ...MESSAGE, id: 'enter-esc-1', message_id: '<enter-esc-1@example.com>', is_read: true }];
  const gates = [];
  t.after(async () => {
    gates.forEach(release => release()); api.getMessage = oldGet;
    if (root) await React.act(async () => root.unmount());
    root = null; ROUTES = {};
    useStore.setState({ layout: original.layout, selectedMessageId: null, activeGtdTab: null, gtdSections: null, enabledPlugins: original.enabledPlugins });
  });
  useStore.setState({ layout: 'superhuman', selectedMessageId: null });
  await mount({ rows: [MESSAGE], threadedView: false, accounts: [{ ...ACCOUNT, gtd_enabled: true }] });
  api.getMessage = async id => { await new Promise(resolve => gates.push(resolve)); return todo.find(row => row.id === id); };
  await React.act(async () => useStore.setState({ enabledPlugins: ['gtd'], activeGtdTab: 'todo', gtdSections: { todo: { threads: todo } } }));
  await React.act(async () => shortcutBus.emit('openMessage'));
  await React.act(async () => { document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  await React.act(async () => { gates[0](); });
  assert.equal(useStore.getState().selectedMessageId, null);
  await React.act(async () => shortcutBus.emit('openMessage'));
  await React.act(async () => { gates[1](); });
  assert.equal(useStore.getState().selectedMessageId, todo[0].id);
});

test('reader navigation opens the adjacent inbox row', async (t) => {
  const original = useStore.getState();
  const rows = [1, 2].map(n => ({ ...MESSAGE, id: `draft-nav-${n}`, message_id: `<draft-nav-${n}@example.com>`, folder: 'INBOX', uid: n, is_read: true }));
  const opened = [];
  t.after(async () => { if (root) await React.act(async () => root.unmount()); root = null; ROUTES = {}; useStore.setState({ layout: original.layout, openCompose: original.openCompose, selectedMessageId: null }); });
  useStore.setState({ layout: 'superhuman', selectedMessageId: null, openCompose: data => opened.push(data) });
  await mount({ rows, threadedView: false, pane: true });
  ROUTES['/mail/messages/draft-nav-2/body?remoteImages=1'] = [200, { html: '<p>draft</p>' }];
  ROUTES['/mail/messages/draft-nav-2/bcc'] = [200, { bcc: [] }];
  await React.act(async () => useStore.getState().setSelectedMessage(rows[0].id));
  CALLS = [];
  await React.act(async () => { shortcutBus.emit('nextMessage'); });
  assert.equal(opened.length, 0);
  assert.equal(useStore.getState().selectedMessageId, rows[1].id);
  assert.ok(CALLS.some(c => c.path.includes('/mail/messages/draft-nav-2/body')));
  await React.act(async () => shortcutBus.emit('prevMessage'));
  assert.equal(opened.length, 0);
  assert.equal(useStore.getState().selectedMessageId, rows[0].id);
});

test('removing a GTD reader advances in the displayed section only', async (t) => {
  const original = useStore.getState();
  const rows = [1, 2, 3].map(n => ({ ...MESSAGE, id: `gtd-remove-${n}`, message_id: `<gtd-remove-${n}@example.com>`, uid: n, is_read: true }));
  t.after(async () => { if (root) await React.act(async () => root.unmount()); root = null; ROUTES = {}; useStore.setState({ layout: original.layout, selectedMessageId: null, activeGtdTab: null, gtdSections: null, enabledPlugins: original.enabledPlugins, afterRemove: original.afterRemove }); });
  useStore.setState({ layout: 'superhuman', selectedMessageId: null, afterRemove: 'next' });
  await mount({ rows: [MESSAGE], threadedView: false, accounts: [{ ...ACCOUNT, gtd_enabled: true }] });
  for (const row of rows) ROUTES[`/mail/messages/${row.id}`] = [200, row];
  await React.act(async () => useStore.setState({ enabledPlugins: ['gtd'], activeGtdTab: 'todo', gtdSections: { todo: { threads: rows } }, selectedMessageId: rows[1].id }));
  await React.act(async () => { advanceSelectionAfterRemoval(rows[1].id); });
  assert.equal(useStore.getState().selectedMessageId, rows[2].id);
  await React.act(async () => useStore.setState({ selectedMessageId: rows[1].id, afterRemove: 'previous' }));
  await React.act(async () => { advanceSelectionAfterRemoval(rows[1].id); });
  assert.equal(useStore.getState().selectedMessageId, rows[0].id);
  await React.act(async () => useStore.setState({ selectedMessageId: rows[1].id, afterRemove: 'list' }));
  await React.act(async () => advanceSelectionAfterRemoval(rows[1].id));
  assert.equal(useStore.getState().selectedMessageId, null);
  await React.act(async () => useStore.setState({ selectedMessageId: MESSAGE.id, afterRemove: 'next' }));
  await React.act(async () => advanceSelectionAfterRemoval(MESSAGE.id));
  assert.equal(useStore.getState().selectedMessageId, MESSAGE.id);
});


// The command palette's Archive entry, as a user would pick it.
const paletteArchive = () => [...container.querySelectorAll('div')].find(el => el.style.cursor === 'pointer' && el.textContent === 'message.archive');

test('GTD archive carries rapid reader navigation across a cleared selection', async (t) => {
  const { api } = await import('../utils/api.js');
  const { flushUndoables } = await import('../utils/undoableAction.js');
  const original = useStore.getState();
  const { getMessage, bulkArchive, getGtdSections } = api;
  const rows = [1, 2, 3, 4].map(n => ({ ...MESSAGE, id: `gtd-chain-${n}`, message_id: `<gtd-chain-${n}@example.com>`, uid: n, is_read: true }));
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const requested = [];
  api.bulkArchive = async () => ({ archived: [] });
  api.getGtdSections = async () => ({ sections: { todo: { threads: rows } } });
  t.after(async () => {
    release();
    await React.act(async () => { flushUndoables(); });
    Object.assign(api, { getMessage, bulkArchive, getGtdSections });
    if (root) await React.act(async () => root.unmount());
    root = null; ROUTES = {};
    useStore.setState({ layout: original.layout, selectedMessageId: null, activeGtdTab: null, gtdSections: null, enabledPlugins: original.enabledPlugins, markReadBehavior: original.markReadBehavior, afterRemove: original.afterRemove, notifications: [] });
  });
  useStore.setState({ layout: 'superhuman', selectedMessageId: null, afterRemove: 'next', notifications: [], markReadBehavior: 'manual' });
  await mount({ rows: [MESSAGE], threadedView: false, accounts: [{ ...ACCOUNT, gtd_enabled: true }], pane: true, palette: true });
  for (const row of rows) ROUTES[`/mail/messages/${row.id}`] = [200, row];
  await React.act(async () => useStore.setState({ enabledPlugins: ['gtd'], activeGtdTab: 'todo', gtdSections: { todo: { threads: rows } } }));
  await React.act(async () => { container.querySelector('[data-gtd-rowid="gtd-chain-2"]').click(); });
  api.getMessage = async id => { requested.push(id); await gate; return rows.find(row => row.id === id); };
  await React.act(async () => paletteArchive().click());
  assert.equal(useStore.getState().selectedMessageId, null);
  await React.act(async () => { shortcutBus.emit('nextMessage'); shortcutBus.emit('nextMessage'); shortcutBus.emit('prevMessage'); });
  assert.deepEqual(requested, [rows[2].id, rows[3].id, rows[0].id, rows[3].id]);
  await React.act(async () => { release(); });
  assert.equal(useStore.getState().selectedMessageId, rows[3].id);
});

test('GTD reader archive advances and respects changed folder or reader', async (t) => {
  const { api } = await import('../utils/api.js');
  const { flushUndoables } = await import('../utils/undoableAction.js');
  const original = useStore.getState();
  const archive = api.bulkArchive;
  api.bulkArchive = async () => ({ archived: [] });
  const getSections = api.getGtdSections;
  const rows = [1, 2, 3].map(n => ({ ...MESSAGE, id: `gtd-action-${n}`, message_id: `<gtd-action-${n}@example.com>`, uid: n, is_read: true }));
  api.getGtdSections = async () => ({ sections: { todo: { threads: rows } } });
  t.after(async () => { await React.act(async () => { flushUndoables(); }); api.bulkArchive = archive; api.getGtdSections = getSections; if (root) await React.act(async () => root.unmount()); root = null; ROUTES = {}; useStore.setState({ layout: original.layout, selectedMessageId: null, activeGtdTab: null, gtdSections: null, enabledPlugins: original.enabledPlugins, markReadBehavior: original.markReadBehavior, afterRemove: original.afterRemove, notifications: [] }); });
  useStore.setState({ layout: 'superhuman', selectedMessageId: null, afterRemove: 'next', notifications: [], markReadBehavior: 'manual' });
  await mount({ rows: [MESSAGE], threadedView: false, accounts: [{ ...ACCOUNT, gtd_enabled: true }], pane: true, palette: true });
  for (const row of rows) ROUTES[`/mail/messages/${row.id}`] = [200, row];
  await React.act(async () => useStore.setState({ enabledPlugins: ['gtd'], activeGtdTab: 'todo', gtdSections: { todo: { threads: rows } } }));
  const getMessage = api.getMessage;
  t.after(() => { api.getMessage = getMessage; });
  for (const change of ['folder', 'reader']) {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    api.getMessage = getMessage;
    await React.act(async () => { useStore.setState({ selectedFolder: 'INBOX' }); });
    await React.act(async () => useStore.setState({ activeGtdTab: 'todo', gtdSections: { todo: { threads: rows } } }));
    await React.act(async () => { container.querySelector('[data-gtd-rowid="gtd-action-2"]').click(); });
    api.getMessage = async id => { await gate; return rows.find(row => row.id === id); };
    await React.act(async () => paletteArchive().click());
    await React.act(async () => useStore.setState(change === 'folder'
      ? { selectedFolder: 'Archive', selectedMessageId: null }
      : { selectedMessageId: MESSAGE.id }));
    await React.act(async () => { release(); });
    assert.equal(useStore.getState().selectedMessageId, change === 'folder' ? null : MESSAGE.id);
    await React.act(async () => useStore.getState().notifications.find(n => n.title === 'message.archived.title').onUndo());
  }
  api.getMessage = getMessage;
  await React.act(async () => { useStore.setState({ selectedFolder: 'INBOX', activeGtdTab: 'todo', gtdSections: { todo: { threads: rows } } }); });
  await React.act(async () => { container.querySelector('[data-gtd-rowid="gtd-action-2"]').click(); });
  await React.act(async () => { paletteArchive().click(); });
  assert.equal(useStore.getState().selectedMessageId, rows[2].id);
  await React.act(async () => useStore.getState().notifications.find(n => n.title === 'message.archived.title').onUndo());
});
