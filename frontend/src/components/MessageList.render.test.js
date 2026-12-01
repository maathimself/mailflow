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

import { test, describe, beforeEach } from 'node:test';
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
const { shortcutBus } = await import('../utils/shortcutBus.js');
const { applyMarkRead } = await import('../utils/markRead.js');
const { api } = await import('../utils/api.js');
const { resolveConversationSelection } = await import('../utils/conversation.js');
const { openAdjacentRow, adjacentRow, advanceSelectionAfterRemoval } = await import('../utils/listSelection.js');
const MessageList = (await import('./MessageList.jsx')).default;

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
async function mount({ rows, threadedView, folder = 'INBOX', accountId = 'acct-1', accounts = [ACCOUNT], folders = null }) {
  SERVED = rows;
  if (root) await React.act(async () => root.unmount());
  container = dom.window.document.getElementById('root');
  useStore.setState({
    accounts, accountsReady: true,
    selectedAccountId: accountId, selectedFolder: folder,
    messages: rows, messagesTotal: rows.length, hasMoreMessages: false, loadingMessages: false,
    searchQuery: '', threadedView,
    folders: folders || { 'acct-1': [{ path: 'INBOX', name: 'INBOX' }, { path: 'Archive', name: 'Archive' }, { path: 'Drafts', name: 'Drafts', special_use: '\\Drafts' }] },
  });
  await React.act(async () => {
    root = createRoot(container);
    root.render(React.createElement(MessageList));
  });
}

const draggableIn = (msgid) => {
  const row = container.querySelector(`[data-msgid="${msgid}"]`);
  assert.ok(row, `expected a row for ${msgid}`);
  return row.querySelector('[draggable]');
};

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

  const openDraft = async ({ bcc, body = { html: '<p>hello</p>', text: 'hello' }, draft = DRAFT, view = {} }) => {
    ROUTES = { '/mail/messages/draft-1/body?remoteImages=1': [200, body], '/mail/messages/draft-1/bcc': bcc };
    const opened = [];
    await React.act(async () => { useStore.setState({ openCompose: d => opened.push(d), notifications: [], selectedMessageId: null }); });
    await mount({ rows: [draft], threadedView: false, folder: 'Drafts', ...view });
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

  // The same open, from the rows Gmail's views list: the draft opens for its own account and folder.
  const B = { id: 'acct-2', email_address: 'b@example.com', name: 'B', color: '#10b981', include_in_unified_inbox: true };
  const INBOX = { path: 'INBOX' };

  test('Drafts across accounts opens a row in Compose for its own account and folder', async () => {
    const opened = await openDraft({ bcc: [200, { bcc: [] }],
      draft: { ...DRAFT, account_id: 'acct-2', folder: '[Gmail]/Drafts', uid: 77 },
      view: { threadedView: true, accountId: null, folder: '\u0000role:drafts', accounts: [ACCOUNT, B], folders: {
        'acct-1': [INBOX, { path: 'Drafts', special_use: '\\Drafts' }],
        'acct-2': [INBOX, { path: '[Gmail]/Drafts', special_use: '\\Drafts' }],
      } } });
    assert.equal(opened.length, 1, 'the draft opens in Compose');
    assert.deepEqual({ accountId: opened[0].accountId, draftFolder: opened[0].draftFolder, draftUid: opened[0].draftUid },
      { accountId: 'acct-2', draftFolder: '[Gmail]/Drafts', draftUid: 77 });
  });

  test('a fallback Drafts folder opens Compose in a single account', async () => {
    const opened = await openDraft({ bcc: [200, { bcc: [] }],
      draft: { ...DRAFT, account_id: 'acct-2', folder: 'Drafts', uid: 77 },
      view: { accountId: 'acct-2', accounts: [ACCOUNT, B], folders: { 'acct-1': [INBOX], 'acct-2': [{ path: 'Drafts', drafts_rule: true }] } } });
    assert.equal(opened[0]?.draftFolder, 'Drafts');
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
  const openBulkPicker = async ({ phone = false, aggregate = false } = {}) => {
    const listeners = new Set();
    const desktopMatchMedia = dom.window.matchMedia;
    dom.window.matchMedia = () => ({ matches: false, addEventListener: (_, h) => listeners.add(h), removeEventListener: (_, h) => listeners.delete(h), addListener() {}, removeListener() {} });
    try {
      const rows = aggregate ? [{ ...MESSAGE, folder: 'Archive' }, { ...M2, folder: 'Archive' }] : [MESSAGE, M2];
      await mount({ rows, threadedView: false, ...(aggregate ? { folder: '\u0000label:Archive', accountId: null, folders: { 'acct-1': FOLDERS } } : {}) });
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

  test('an aggregate selection excludes the messages\' real folder', async () => {
    await openBulkPicker({ aggregate: true });
    assert.ok(!pickerLines().includes('Archive'));
    assert.ok(pickerLines().includes('Clients'));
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
test('the Gmail layout\'s inline rows opt in only on desktop and retain native row interactions', async () => {
  try {
    for (const [row, threadedView] of [[MESSAGE, false], [THREAD, true]]) {
      useStore.setState({ layout: 'gmail' });
      await mount({ rows: [row], threadedView });
      const draggable = draggableIn(row.id);
      assert.ok(draggable.closest('.mail-inline-rows'));
      for (const part of ['sender', 'subject', 'snippet', 'date']) {
        assert.ok(draggable.querySelector(`.mail-row-${part}`), part);
      }
      assert.equal(draggable.draggable, true);
    }
  } finally {
    if (root) await React.act(async () => root.unmount());
    root = null;
    useStore.setState({ layout: 'comfortable' });
  }
});

describe('Gmail layout rows keep the checkbox and star (#781)', () => {
  for (const threadedView of [false, true]) {
    test(`checkbox selection and star use the list's own handlers (${threadedView ? 'conversation' : 'message'})`, async () => {
      const row = threadedView ? THREAD : MESSAGE;
      try {
        await React.act(async () => useStore.setState({ layout: 'gmail', selectedMessageId: null }));
        await mount({ rows: [row], threadedView });
        const control = container.querySelector('.gmail-row-controls');
        assert.ok(control, 'Gmail shows persistent checkbox and star controls');
        await React.act(async () => control.querySelector('input').click());
        assert.equal(control.querySelector('input').checked, true);
        assert.equal(useStore.getState().selectedMessageId, null, 'selecting does not open mail');
        assert.ok(container.querySelector('.mail-bulk-toolbar'), 'the existing bulk toolbar opens');
        await React.act(async () => control.querySelector('input').click());
        assert.equal(control.querySelector('input').checked, false);
        assert.equal(container.querySelector('.mail-bulk-toolbar'), null);
        CALLS = [];
        await React.act(async () => control.querySelector('button').click());
        assert.ok(CALLS.some(c => c.path.includes('/star')), 'the existing star endpoint is used');
        assert.equal(useStore.getState().selectedMessageId, null, 'starring does not open mail');
        await React.act(async () => useStore.setState({ layout: 'comfortable' }));
        assert.equal(container.querySelector('.gmail-row-controls'), null, 'other layouts keep their own row presentation');
      } finally {
        await React.act(async () => useStore.setState({ layout: 'comfortable' }));
      }
    });
  }

  test('a phone keeps both controls on every row', async () => {
    const previousWidth = window.innerWidth;
    try {
      for (const width of [500, 390]) {
        window.innerWidth = width;
        await React.act(async () => useStore.setState({ layout: 'gmail', selectedMessageId: null }));
        await mount({ rows: [MESSAGE], threadedView: false });
        const control = container.querySelector('.no-callout.mail-list-row > .gmail-row-controls');
        assert.ok(control, 'the mobile row carries the controls');
        assert.equal(container.querySelector('.mail-inline-rows'), null, 'phone widths keep the stacked row layout');
        assert.equal(draggableIn(MESSAGE.id).draggable, false, 'phone rows are not draggable');
        await React.act(async () => control.querySelector('input').click());
        assert.equal(control.querySelector('input').checked, true);
        assert.equal(useStore.getState().selectedMessageId, null);
        CALLS = [];
        await React.act(async () => control.querySelector('button').click());
        assert.ok(CALLS.some(c => c.path.includes('/star')));
      }
    } finally {
      window.innerWidth = previousWidth;
      if (root) { await React.act(async () => root.unmount()); root = null; }
      await React.act(async () => useStore.setState({ layout: 'comfortable' }));
    }
  });
});

test('Gmail header search stays mounted behind the reader and shows its results', async () => {
  const slot = document.createElement('div');
  document.body.appendChild(slot);
  try {
    await React.act(async () => useStore.setState({ layout: 'gmail', selectedMessageId: null, searchQuery: '' }));
    await mount({ rows: [MESSAGE], threadedView: false });
    const initialValue = 'from:friend subject:hello';
    await React.act(async () => useStore.setState({ searchQuery: initialValue }));
    const render = hidden => React.act(async () => root.render(React.createElement('div', { style: { display: hidden ? 'none' : 'flex' } },
      React.createElement(MessageList, { searchTarget: slot }))));
    await render(false);
    const input = slot.querySelector('input');
    assert.ok(input, 'the mailbox search is placed in the header');
    await React.act(async () => {
      input.focus();
      input.setSelectionRange(5, 11);
    });
    await React.act(async () => useStore.setState({ selectedMessageId: MESSAGE.id, showContacts: true }));
    await render(true);
    assert.ok(slot.querySelector('input') === input, 'opening a message does not remount the search');
    assert.ok(document.activeElement === input, 'opening a message preserves search focus');
    assert.equal(input.selectionStart, 5);
    assert.equal(input.selectionEnd, 11);
    assert.equal(input.value, initialValue);
    assert.equal(useStore.getState().selectedMessageId, MESSAGE.id, 'focus alone does not close the reader');
    await React.act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, 'from:friend');
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    assert.equal(useStore.getState().selectedMessageId, null, 'typing closes the reader');
    assert.equal(useStore.getState().showContacts, false, 'results are not hidden behind Contacts');
    await React.act(async () => root.unmount());
    root = null;
    assert.equal(slot.children.length, 0);
  } finally {
    slot.remove();
    await React.act(async () => useStore.setState({ layout: 'comfortable', selectedMessageId: null, showContacts: false, searchQuery: '' }));
  }
});

// All accounts in the Gmail sidebar (#781): a mailbox named by role or label lists each All
// Inboxes account's own folder of that kind. Synthetic accounts with differing mapped Sent.
describe('Gmail mailbox views across accounts', () => {
  const A = { id: 'acct-1', email_address: 'a@example.com', name: 'A', color: '#6366f1', enabled: true, include_in_unified_inbox: true };
  const B = { id: 'acct-2', email_address: 'b@example.com', name: 'B', color: '#10b981', enabled: true, include_in_unified_inbox: true, folder_mappings: { sent: 'Sent Items' } };
  const OUT = { id: 'acct-3', email_address: 'c@example.com', name: 'C', color: '#f59e0b', enabled: true, include_in_unified_inbox: false };
  const FOLDERS = {
    'acct-1': [{ path: 'INBOX' }, { path: 'Sent', special_use: '\\Sent' }, { path: 'Drafts', special_use: '\\Drafts' }],
    'acct-2': [{ path: 'INBOX' }, { path: 'Sent Items' }, { path: '[Gmail]/Drafts', special_use: '\\Drafts' }],
    'acct-3': [{ path: 'INBOX' }, { path: 'Sent', special_use: '\\Sent' }],
  };
  // A conversation row from B's Sent, served while the threaded preference is on.
  const SENT_ROW = { ...THREAD, id: 'sent-b', account_id: 'acct-2', folder: 'Sent Items', thread_id: 'thr-9', message_count: 4 };
  const listCalls = () => CALLS.filter(c => c.method === 'GET' && c.path.includes('/mail/messages?'))
    .map(c => Object.fromEntries(new URL(c.path, 'https://mail.example.invalid').searchParams));
  const after = async () => {
    if (root) { await React.act(async () => root.unmount()); root = null; }
    ROUTES = {};
    await React.act(async () => useStore.setState({ layout: 'comfortable', selectedAccountId: 'acct-1', selectedFolder: 'INBOX', openCompose: original.openCompose }));
  };
  const original = { openCompose: useStore.getState().openCompose };

  test('Sent asks for each account\'s own folder, flat, from every entry point', async () => {
    try {
      CALLS = [];
      await React.act(async () => useStore.setState({ layout: 'gmail', scrollMode: 'infinite' }));
      await mount({ rows: [SENT_ROW], threadedView: true, accountId: null, folder: '\u0000role:sent', accounts: [A, B, OUT], folders: FOLDERS });
      const [first] = listCalls();
      assert.deepEqual(JSON.parse(first.targets), [['acct-1', 'Sent'], ['acct-2', 'Sent Items']], 'the opted-out account is not listed');
      assert.equal(first.threaded, undefined, 'the view is flat whatever the conversation setting');
      assert.equal(first.accountId, undefined);
      assert.equal(first.folder, undefined);
      assert.ok(container.querySelector('[data-msgid="sent-b"]'), 'the row is listed');
      assert.equal(container.textContent.includes('folders.sent'), true, 'the header names the view');
      // Refresh carries the same scope.
      CALLS = [];
      await React.act(async () => { window.dispatchEvent(new CustomEvent('mailflow:refresh')); await new Promise(r => setTimeout(r, 20)); });
      const refresh = listCalls();
      assert.ok(refresh.length > 0, 'the refresh reloads the list');
      assert.ok(refresh.every(p => p.targets === first.targets && p.threaded === undefined));
      // The row stands for its own message: starring it stars that message, not a conversation.
      CALLS = [];
      await React.act(async () => useStore.setState({ layout: 'gmail' }));
      const star = container.querySelector('[data-msgid="sent-b"] .gmail-row-star');
      await React.act(async () => star.click());
      assert.ok(CALLS.some(c => c.path.includes('/messages/sent-b/star')), 'the row\'s own message is starred');
      assert.ok(!CALLS.some(c => c.path.includes('/thread')), 'no conversation is fetched for it');
    } finally { await after(); }
  });

  test('settled folder failures release an empty aggregate', async () => {
    try {
      CALLS = [];
      useStore.setState({ folderLoadErrors: { 'acct-1': 'failed', 'acct-2': 'failed' } });
      await mount({ rows: [], threadedView: false, accountId: null, folder: '\u0000role:sent', accounts: [A, B], folders: {} });
      assert.deepEqual(listCalls().map(call => JSON.parse(call.targets)), [[]]);
      assert.equal(container.querySelector('.skeleton-line'), null);
    } finally { useStore.setState({ folderLoadErrors: {} }); await after(); }
  });

  test('an aggregate mailbox lists available folders and adds the rest after recovery', async () => {
    try {
      CALLS = [];
      await mount({ rows: [MESSAGE], threadedView: false, accountId: null, folder: '\u0000role:sent', accounts: [A, B], folders: {} });
      SERVED = [];
      assert.equal(container.querySelector('[data-msgid="msg-1"]'), null, 'the previous mailbox is cleared');
      assert.equal(listCalls().length, 0);
      assert.ok(container.querySelector('.skeleton-line'));
      const { refreshListAndWait } = await import('../utils/listRefreshClaims.js');
      await React.act(async () => { await refreshListAndWait(window); });
      assert.equal(listCalls().length, 0, 'refresh does not request until a target is known');
      await React.act(async () => useStore.setState({ folders: { 'acct-1': FOLDERS['acct-1'] } }));
      assert.deepEqual(listCalls().map(call => JSON.parse(call.targets)), [[['acct-1', 'Sent']]]);
      assert.equal(useStore.getState().loadingMessages, false);
      await React.act(async () => useStore.setState({ folders: FOLDERS }));
      assert.deepEqual(JSON.parse(listCalls().at(-1).targets), [['acct-1', 'Sent'], ['acct-2', 'Sent Items']]);
    } finally { await after(); }
  });

  test('unstar in Starred refreshes the server window and total for row and bulk actions', async () => {
    try {
      for (const bulk of [false, true]) {
        const starred = { ...MESSAGE, is_starred: true };
        await React.act(async () => useStore.setState({ layout: 'gmail', scrollMode: 'infinite' }));
        await mount({ rows: [starred], threadedView: false, accountId: null, folder: '\u0000starred', accounts: [A, B], folders: FOLDERS });
        SERVED = [];
        if (bulk) {
          await React.act(async () => container.querySelector('.gmail-row-controls input').click());
          await React.act(async () => container.querySelector('[title="messageList.unstarSelected"]').click());
        } else {
          await React.act(async () => container.querySelector('.gmail-row-star').click());
        }
        await React.act(async () => { await new Promise(r => setTimeout(r, 40)); });
        assert.equal(useStore.getState().messages.length, 0);
        assert.equal(useStore.getState().messagesTotal, 0);
      }
    } finally { await after(); }
  });

  test('Starred asks for the starred flag, across accounts or in the picked one', async () => {
    try {
      CALLS = [];
      await mount({ rows: [], threadedView: true, accountId: null, folder: '\u0000starred', accounts: [A, B], folders: FOLDERS });
      let [call] = listCalls();
      assert.equal(call.starred, 'true');
      assert.equal(call.targets, undefined);
      assert.equal(call.threaded, undefined);
      CALLS = [];
      await mount({ rows: [], threadedView: false, accountId: 'acct-2', folder: '\u0000starred', accounts: [A, B], folders: FOLDERS });
      [call] = listCalls();
      assert.deepEqual({ accountId: call.accountId, starred: call.starred, folder: call.folder }, { accountId: 'acct-2', starred: 'true', folder: undefined });
      assert.ok(!CALLS.some(c => c.path.includes('/mail/sync-folder')), 'a flag view syncs no folder');
    } finally { await after(); }
  });
});

test('bulk read refreshes unread Inbox only when changed scope can affect it', async () => {
  const plain = globalThis.fetch;
  const before = { layout: useStore.getState().layout, listSort: useStore.getState().listSort };
  let changes;
  const listCalls = () => CALLS.filter(c => c.method === 'GET' && c.path.includes('/mail/messages?'));
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).includes('/bulk-read')) return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ updated: ['outside'], changes }), text: async () => '' };
    return plain(url, opts);
  };
  try {
    useStore.setState({ layout: 'gmail', listSort: { 'acct-1:INBOX': { sort: 'date', dir: 'desc', unreadFirst: true } } });
    await mount({ rows: [MESSAGE], threadedView: false });
    CALLS = [];
    changes = [{ id: 'outside', accountId: 'acct-2', folder: 'INBOX', is_read: true }, { id: 'other', accountId: 'acct-1', folder: 'Sent', is_read: true }];
    await React.act(async () => { await api.bulkRead(['outside'], true); await new Promise(r => setTimeout(r, 80)); });
    assert.equal(listCalls().length, 0, 'unrelated account and folder do not reload');
    changes = [{ id: 'outside', accountId: 'acct-1', folder: 'Watch', is_read: true }, { id: 'sibling', accountId: 'acct-1', folder: 'INBOX', is_read: true }];
    await React.act(async () => { await api.bulkRead(['outside'], true); await new Promise(r => setTimeout(r, 80)); });
    assert.equal(listCalls().length, 1, 'a changed Inbox sibling reloads');
    changes = undefined;
    await React.act(async () => { await api.bulkRead(['outside'], true); await new Promise(r => setTimeout(r, 80)); });
    assert.equal(listCalls().length, 2, 'missing scope reloads conservatively');
    changes = [{ id: 'outside', is_read: true }];
    await React.act(async () => { await api.bulkRead(['outside'], true); await new Promise(r => setTimeout(r, 80)); });
    assert.equal(listCalls().length, 3, 'missing row metadata reloads conservatively');
  } finally {
    globalThis.fetch = plain;
    await React.act(async () => { if (root) { root.unmount(); root = null; } useStore.setState(before); });
  }
});

test('unread first refills the window before loading more after marking a row read', async () => {
  const plain = globalThis.fetch;
  const before = { layout: useStore.getState().layout, listSort: useStore.getState().listSort, pageSize: useStore.getState().pageSize, scrollMode: useStore.getState().scrollMode, hoverQuickActions: useStore.getState().hoverQuickActions, hoverActionSet: useStore.getState().hoverActionSet };
  let rows = ['a', 'b', 'c'].map((id, i) => ({ ...MESSAGE, id, message_id: `<${id}@example.invalid>`, subject: id, date: `2026-01-0${3 - i}`, is_read: false }));
  globalThis.fetch = async (url, opts = {}) => {
    const path = String(url);
    if (path.includes('/mail/messages?')) {
      const params = new URL(path, 'https://mail.example.invalid').searchParams;
      const sorted = [...rows].sort((a, b) => Number(a.is_read) - Number(b.is_read) || b.date.localeCompare(a.date));
      const body = { messages: sorted.slice(Number(params.get('offset') || 0), Number(params.get('offset') || 0) + Number(params.get('limit') || 50)), total: sorted.length };
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => '' };
    }
    if (path.includes('/bulk-read')) {
      const { ids, read } = JSON.parse(opts.body);
      rows = rows.map(row => ids.includes(row.id) ? { ...row, is_read: read } : row);
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ ok: true, updated: ids, changes: ids.map(id => ({ id, accountId: 'acct-1', folder: 'INBOX', is_read: read })) }), text: async () => '' };
    }
    return plain(url, opts);
  };
  try {
    useStore.setState({ layout: 'gmail', listSort: { 'acct-1:INBOX': { sort: 'date', dir: 'desc', starredFirst: false, unreadFirst: true } }, pageSize: 1, scrollMode: 'infinite', hoverQuickActions: true, hoverActionSet: ['markRead'] });
    await mount({ rows, threadedView: false });
    await React.act(async () => { applyMarkRead(useStore.getState().messages[0]); });
    await React.act(async () => { await new Promise(r => setTimeout(r, 80)); });
    assert.deepEqual(useStore.getState().messages.map(m => m.id), ['b']);
    const more = [...container.querySelectorAll('button')].find(b => b.textContent === 'messageList.loadMore');
    assert.equal(Boolean(more), true);
    await React.act(async () => { more.click(); await new Promise(r => setTimeout(r, 30)); });
    assert.deepEqual(useStore.getState().messages.filter(m => !m.is_read).map(m => m.id), ['b', 'c']);
    await React.act(async () => { useStore.setState({ selectedMessageId: 'b' }); });
    await React.act(async () => { applyMarkRead(useStore.getState().messages.find(m => m.id === 'b')); await new Promise(r => setTimeout(r, 80)); });
    assert.deepEqual(useStore.getState().messages.map(m => m.id), ['b', 'c'], 'the bounded refill retains the open row and first page');
    await React.act(async () => { useStore.setState({ selectedMessageId: null }); });
    assert.deepEqual(useStore.getState().messages.map(m => m.id), ['c'], 'the retained row leaves with the reader');
    const moreAgain = [...container.querySelectorAll('button')].find(b => b.textContent === 'messageList.loadMore');
    await React.act(async () => { moreAgain.click(); await new Promise(r => setTimeout(r, 30)); });
    assert.deepEqual(useStore.getState().messages.map(m => m.id), ['c', 'a'], 'paging resumes from the reconciled first page');

    rows = rows.map(row => ({ ...row, is_read: false }));
    await React.act(async () => { useStore.setState({ selectedMessageId: null }); });
    await mount({ rows, threadedView: false });
    await React.act(async () => { useStore.setState({ selectedMessageId: 'a' }); });
    await React.act(async () => { applyMarkRead(useStore.getState().messages[0]); await new Promise(r => setTimeout(r, 80)); });
    assert.equal(useStore.getState().messagesOffset, 1, 'the retained row does not advance the server offset');
    for (let i = 0; i < 2; i++) {
      const nextPage = [...container.querySelectorAll('button')].find(b => b.textContent === 'messageList.loadMore');
      await React.act(async () => { nextPage.click(); await new Promise(r => setTimeout(r, 30)); });
    }
    assert.equal(useStore.getState().messagesOffset, 3);
    assert.equal(useStore.getState().messages.filter(m => m.id === 'a').length, 1, 'the server copy is not duplicated');
    await React.act(async () => { useStore.setState({ selectedMessageId: null }); });
    assert.equal(useStore.getState().messages.filter(m => m.id === 'a').length, 1, 'the now-loaded row remains after deselection');
  } finally {
    globalThis.fetch = plain;
    await React.act(async () => { if (root) { root.unmount(); root = null; } useStore.setState(before); });
  }
});

test('a selected unread row moves to the read section while j continues to the next unread', async () => {
  const old = { layout: useStore.getState().layout, listSort: useStore.getState().listSort, selectedMessageId: useStore.getState().selectedMessageId, markReadBehavior: useStore.getState().markReadBehavior, pageSize: useStore.getState().pageSize, scrollMode: useStore.getState().scrollMode };
  const row = (id, date, is_read) => ({ ...MESSAGE, id, message_id: `<${id}@example.invalid>`, subject: id, date, is_read });
  try {
    useStore.setState({ layout: 'gmail', selectedMessageId: null, markReadBehavior: 'manual', pageSize: 50, scrollMode: 'infinite', listSort: { 'acct-1:INBOX': { sort: 'date', dir: 'desc', unreadFirst: true } } });
    await mount({ rows: [row('selected', '2026-01-03', false), row('next', '2026-01-02', false), row('read', '2026-01-01', true)], threadedView: false });
    await React.act(async () => { useStore.setState({ selectedMessageId: 'selected' }); });
    await React.act(async () => { useStore.getState().updateMessage('selected', { is_read: true }); });
    const order = [...container.querySelectorAll('.gmail-list-section, [data-msgid]')].map(el => el.dataset.msgid || el.textContent);
    assert.deepEqual(order, ['messageList.sectionUnread', 'next', 'messageList.sectionEverythingElse', 'selected', 'read']);
    await React.act(async () => { shortcutBus.emit('nextMessage'); });
    assert.equal(useStore.getState().selectedMessageId, 'next');
  } finally { await React.act(async () => { if (root) { root.unmount(); root = null; } useStore.setState(old); }); }
});

test('Gmail Inbox type sections follow read state and stay hidden in other layouts', async () => {
  const old = { layout: useStore.getState().layout, listSort: useStore.getState().listSort, selectedMessageId: useStore.getState().selectedMessageId, markReadBehavior: useStore.getState().markReadBehavior, pageSize: useStore.getState().pageSize, scrollMode: useStore.getState().scrollMode };
  const unread = { ...MESSAGE, id: 'unread', message_id: '<unread@example.invalid>', subject: 'Unread row', date: '2025-01-01', is_read: false };
  const read = { ...MESSAGE, id: 'read', message_id: '<read@example.invalid>', subject: 'Read row', date: '2026-01-01', is_read: true };
  try {
    useStore.setState({ layout: 'gmail', selectedMessageId: null, pageSize: 50, scrollMode: 'infinite', listSort: { 'acct-1:INBOX': { sort: 'date', dir: 'desc', starredFirst: false, unreadFirst: true } } });
    await mount({ rows: [read, unread], threadedView: false });
    assert.deepEqual([...container.querySelectorAll('.gmail-list-section')].map(el => el.textContent), ['messageList.sectionUnread', 'messageList.sectionEverythingElse']);
    assert.deepEqual([...container.querySelectorAll('[data-msgid]')].map(el => el.dataset.msgid), ['unread', 'read']);
    await React.act(async () => { useStore.setState({ selectedMessageId: 'unread', markReadBehavior: 'manual' }); });
    await React.act(async () => { shortcutBus.emit('nextMessage'); });
    assert.equal(useStore.getState().selectedMessageId, 'read');
    await React.act(async () => { useStore.setState({ selectedMessageId: 'read' }); });
    assert.deepEqual([...container.querySelectorAll('[data-msgid]')].map(el => el.dataset.msgid), ['unread', 'read']);
    await React.act(async () => { useStore.setState({ layout: 'comfortable' }); await new Promise(r => setTimeout(r, 0)); });
    assert.equal(container.querySelectorAll('.gmail-list-section').length, 0);
    assert.equal(useStore.getState().listSort['acct-1:INBOX'].unreadFirst, true);
  } finally { await React.act(async () => { if (root) { root.unmount(); root = null; } useStore.setState(old); }); }
});

test('Gmail Inbox type is saved separately and survives changing sort in another layout', async () => {
  const old = { layout: useStore.getState().layout, listSort: useStore.getState().listSort };
  try {
    useStore.setState({ layout: 'gmail', listSort: {} });
    await mount({ rows: [MESSAGE], threadedView: false });
    const sortButton = () => [...container.querySelectorAll('button[aria-haspopup="menu"]')].find(b => /^messageList\.sort/.test(b.getAttribute('aria-label') || ''));
    const click = async el => { assert.equal(Boolean(el), true); await React.act(async () => { el.click(); await new Promise(r => setTimeout(r, 0)); }); };
    const item = key => [...container.querySelectorAll('[role="menu"] button')].find(b => b.textContent.trim() === key);
    await click(sortButton());
    await click(item('messageList.unreadFirst'));
    assert.equal(useStore.getState().listSort['acct-1:INBOX'].unreadFirst, true);
    await React.act(async () => { useStore.setState({ layout: 'comfortable' }); await new Promise(r => setTimeout(r, 0)); });
    assert.equal(Boolean(item('messageList.unreadFirst')), false);
    if (!container.querySelector('[role="menu"]')) await click(sortButton());
    await click(item('messageList.sortSender'));
    assert.equal(useStore.getState().listSort['acct-1:INBOX'].unreadFirst, true);
    assert.equal(useStore.getState().listSort['acct-1:INBOX'].sort, 'from');
  } finally { await React.act(async () => { if (root) { root.unmount(); root = null; } useStore.setState(old); }); }
});

test('unread refill blocks stale paging until a successful first page', async () => {
  const plain = globalThis.fetch;
  const before = { layout: useStore.getState().layout, listSort: useStore.getState().listSort, pageSize: useStore.getState().pageSize, scrollMode: useStore.getState().scrollMode };
  let fail = false;
  const offsets = [];
  const rows = ['a', 'b', 'c'].map(id => ({ ...MESSAGE, id, subject: id }));
  globalThis.fetch = async (url, opts = {}) => {
    const path = String(url);
    if (path.includes('/mail/messages?')) {
      const p = new URL(path, 'https://mail.example.invalid').searchParams;
      const offset = Number(p.get('offset'));
      offsets.push(offset);
      if (fail) throw new Error('offline');
      const body = { messages: rows.slice(offset, offset + Number(p.get('limit'))), total: rows.length };
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => '' };
    }
    return plain(url, opts);
  };
  try {
    useStore.setState({ layout: 'gmail', listSort: { 'acct-1:INBOX': { sort: 'date', dir: 'desc', unreadFirst: true } }, pageSize: 1, scrollMode: 'infinite', selectedMessageId: null });
    await mount({ rows, threadedView: false });
    fail = true;
    await React.act(async () => { window.dispatchEvent(new CustomEvent('mailflow:read-committed', { detail: { updated: ['a'], changes: [{ id: 'a', accountId: 'acct-1', folder: 'INBOX', is_read: true }] } })); await new Promise(r => setTimeout(r, 150)); });
    assert.ok(container.textContent.includes('messageList.loadMoreFailed'));
    assert.equal(offsets.includes(1), false);
    fail = false;
    const retry = [...container.querySelectorAll('button')].find(b => b.textContent === 'common.retry');
    assert.ok(retry);
    await React.act(async () => { retry.click(); await new Promise(r => setTimeout(r, 100)); });
    assert.equal(offsets.at(-1), 0);
  } finally {
    globalThis.fetch = plain;
    await React.act(async () => { if (root) { root.unmount(); root = null; } useStore.setState(before); });
  }
});

test('unread refill discards an earlier append and bounds a burst of reads', async () => {
  const plain = globalThis.fetch;
  const before = { layout: useStore.getState().layout, listSort: useStore.getState().listSort, pageSize: useStore.getState().pageSize, scrollMode: useStore.getState().scrollMode };
  const calls = [];
  let release;
  const response = messages => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ messages, total: 1200 }), text: async () => '' });
  globalThis.fetch = async (url, opts = {}) => {
    const path = String(url);
    if (path.includes('/mail/messages?')) {
      const p = new URL(path, 'https://mail.example.invalid').searchParams;
      const offset = Number(p.get('offset'));
      calls.push({ offset, limit: Number(p.get('limit')) });
      if (offset) return new Promise(resolve => { release = () => resolve(response([{ ...MESSAGE, id: 'stale' }])); });
      return response([{ ...MESSAGE, id: 'first' }]);
    }
    return plain(url, opts);
  };
  try {
    useStore.setState({ layout: 'gmail', listSort: { 'acct-1:INBOX': { sort: 'date', dir: 'desc', unreadFirst: true } }, pageSize: 1, scrollMode: 'infinite', selectedMessageId: null });
    await mount({ rows: [MESSAGE], threadedView: false });
    await React.act(async () => { useStore.setState({ messagesOffset: 1200, hasMoreMessages: true }); });
    const more = [...container.querySelectorAll('button')].find(b => b.textContent === 'messageList.loadMore');
    await React.act(async () => { more.click(); });
    assert.ok(release);
    const event = () => new CustomEvent('mailflow:read-committed', { detail: { updated: ['x'], changes: [{ id: 'x', accountId: 'acct-1', folder: 'INBOX', is_read: true }] } });
    await React.act(async () => { window.dispatchEvent(event()); window.dispatchEvent(event()); release(); await new Promise(r => setTimeout(r, 100)); });
    assert.equal(useStore.getState().messages.some(m => m.id === 'stale'), false);
    assert.deepEqual(calls.slice(1), [{ offset: 1200, limit: 1 }, { offset: 0, limit: 1 }]);
  } finally {
    globalThis.fetch = plain;
    await React.act(async () => { if (root) { root.unmount(); root = null; } useStore.setState(before); });
  }
});

test('unread-first click and expand preserves the full multi-account conversation', async () => {
  const before = { layout: useStore.getState().layout, listSort: useStore.getState().listSort, markReadBehavior: useStore.getState().markReadBehavior, threadMessages: useStore.getState().threadMessages };
  const row = { ...MESSAGE, id: 'cache-row', thread_id: 'cache-thread', message_count: 2, unread_count: 2 };
  const sibling = { ...MESSAGE, id: 'cache-sibling', thread_id: row.thread_id };
  const copy = { ...MESSAGE, id: 'cache-copy', account_id: 'acct-2', thread_id: row.thread_id };
  ROUTES['/mail/thread?id=cache-thread&folder=INBOX'] = [200, { messages: [row, sibling, copy] }];
  try {
    useStore.setState({ layout: 'gmail', listSort: { 'acct-1:INBOX': { sort: 'date', dir: 'desc', unreadFirst: true } }, markReadBehavior: 'instant', selectedMessageId: null, threadMessages: {} });
    await mount({ rows: [row], threadedView: true, accounts: [ACCOUNT, { ...ACCOUNT, id: 'acct-2' }] });
    CALLS = [];
    await React.act(async () => { container.querySelector(`[data-msgid="${row.id}"] [draggable]`).click(); });
    assert.deepEqual(CALLS.filter(c => c.path.includes('/bulk-read')).flatMap(c => c.body.ids), [row.id]);
    assert.equal(CALLS.filter(c => c.path.includes('/mail/thread?')).length, 0, 'opening does not fetch siblings');
    await React.act(async () => { container.querySelector(`[data-msgid="${row.id}"] button[aria-expanded]`).click(); });
    assert.deepEqual(useStore.getState().threadMessages[row.thread_id].map(m => m.id), [row.id, sibling.id, copy.id]);
  } finally {
    delete ROUTES['/mail/thread?id=cache-thread&folder=INBOX'];
    await React.act(async () => { if (root) { root.unmount(); root = null; } useStore.setState(before); });
  }
});

for (const action of ['click', 'keyboard', 'detached']) {
  test(`unread-first ${action} reads one representative and rolls its count back on failure`, async () => {
    const plain = globalThis.fetch;
    const before = { layout: useStore.getState().layout, listSort: useStore.getState().listSort, markReadBehavior: useStore.getState().markReadBehavior, threadMessages: useStore.getState().threadMessages, messageWindows: useStore.getState().messageWindows };
    const row = { ...MESSAGE, id: `count-${action}`, thread_id: `thread-${action}`, message_count: 2, unread_count: 2 };
    const threadRoute = `/mail/thread?id=${row.thread_id}&folder=INBOX`;
    ROUTES[threadRoute] = [200, { messages: [row, { ...MESSAGE, id: `sibling-${action}`, thread_id: row.thread_id }] }];
    let rejectRead;
    const readIds = [];
    globalThis.fetch = async (url, opts = {}) => {
      if (String(url).includes('/bulk-read')) {
        readIds.push(...JSON.parse(opts.body).ids);
        return new Promise((resolve, reject) => { rejectRead = reject; });
      }
      return plain(url, opts);
    };
    try {
      useStore.setState({ layout: 'gmail', listSort: { 'acct-1:INBOX': { sort: 'date', dir: 'desc', unreadFirst: true } }, markReadBehavior: 'instant', selectedMessageId: null, threadMessages: {} });
      await mount({ rows: [row], threadedView: true });
      await React.act(async () => {
        if (action === 'click') container.querySelector(`[data-msgid="${row.id}"] [draggable]`).click();
        else if (action === 'keyboard') shortcutBus.emit('nextMessage');
        else container.querySelector(`[data-msgid="${row.id}"] [draggable]`).dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      });
      if (action === 'detached') {
        const item = [...document.querySelectorAll('div, button')].filter(el => el.textContent === 'contextMenu.openInNewWindow').pop();
        assert.ok(item);
        await React.act(async () => { item.click(); });
      }
      assert.equal(useStore.getState().messages.find(m => m.id === row.id)?.unread_count, 1);
      assert.ok(rejectRead);
      assert.deepEqual(readIds, [row.id]);
      await React.act(async () => { rejectRead(new Error('offline')); await new Promise(r => setTimeout(r, 10)); });
      if (action !== 'keyboard') await React.act(async () => { rejectRead(new Error('offline')); await new Promise(r => setTimeout(r, 10)); });
      assert.equal(useStore.getState().messages.find(m => m.id === row.id)?.unread_count, 2);
    } finally {
      globalThis.fetch = plain;
      delete ROUTES[threadRoute];
      await React.act(async () => { if (root) { root.unmount(); root = null; } useStore.setState(before); });
    }
  });
}

test('a queued unread refill carries refresh claims across search', async () => {
  const plain = globalThis.fetch;
  const before = { layout: useStore.getState().layout, listSort: useStore.getState().listSort, pageSize: useStore.getState().pageSize, scrollMode: useStore.getState().scrollMode };
  let listCalls = 0;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).includes('/mail/messages?')) listCalls++;
    return plain(url, opts);
  };
  try {
    useStore.setState({ layout: 'gmail', listSort: { 'acct-1:INBOX': { sort: 'date', dir: 'desc', unreadFirst: true } }, pageSize: 1, scrollMode: 'infinite', selectedMessageId: null });
    await mount({ rows: [MESSAGE], threadedView: false });
    let done = false;
    await React.act(async () => {
      window.dispatchEvent(new CustomEvent('mailflow:read-committed', { detail: { updated: ['x'], changes: [{ id: 'x', accountId: 'acct-1', folder: 'INBOX', is_read: true }] } }));
      window.dispatchEvent(new CustomEvent('mailflow:refresh', { detail: { claim: () => ({ done: () => { done = true; }, fail: () => {} }) } }));
      useStore.setState({ searchQuery: 'example' });
    });
    assert.equal(done, false);
    await React.act(async () => { useStore.setState({ searchQuery: '' }); });
    await React.act(async () => { await new Promise(r => setTimeout(r, 150)); });
    assert.equal(done, true);
    assert.equal(listCalls, 2);
  } finally {
    globalThis.fetch = plain;
    await React.act(async () => { if (root) { root.unmount(); root = null; } useStore.setState(before); });
  }
});

describe('MessageList — the shared selection owner follows the rendered Unread first order', () => {
  const rowOf = (id, date, is_read) => ({ ...MESSAGE, id, message_id: `<${id}@example.com>`, subject: id, date, is_read });
  const shown = () => [...container.querySelectorAll('[data-msgid]')].map(el => el.dataset.msgid);
  async function mountReadMoved(selected) {
    useStore.setState({ layout: 'gmail', selectedMessageId: null, markReadBehavior: 'manual', pageSize: 50, scrollMode: 'infinite', afterRemove: 'next', listSort: { 'acct-1:INBOX': { sort: 'date', dir: 'desc', unreadFirst: true } } });
    await mount({ rows: [rowOf('ord-a', '2026-01-03', false), rowOf('ord-b', '2026-01-02', false), rowOf('ord-c', '2026-01-01', true)], threadedView: false });
    await React.act(async () => { useStore.setState({ markReadBehavior: 'manual', selectedMessageId: selected }); });
    await React.act(async () => useStore.getState().updateMessage('ord-a', { is_read: true }));
    // The store keeps a, b, c; the list shows b, then a at the top of Everything else, then c.
    assert.deepEqual(shown(), ['ord-b', 'ord-a', 'ord-c']);
  }
  const old = () => { const st = useStore.getState(); return { layout: st.layout, listSort: st.listSort, selectedMessageId: st.selectedMessageId, markReadBehavior: st.markReadBehavior, pageSize: st.pageSize, scrollMode: st.scrollMode, afterRemove: st.afterRemove }; };
  let saved;
  beforeEach(() => { saved = old(); });
  const cleanup = async () => { await React.act(async () => { if (root) { root.unmount(); root = null; } useStore.setState(saved); }); };

  test('removing the open row opens the next row as shown, not as stored', async () => {
    try {
      await mountReadMoved('ord-b');
      await React.act(async () => { advanceSelectionAfterRemoval('ord-b'); });
      assert.equal(useStore.getState().selectedMessageId, 'ord-a');
    } finally { await cleanup(); }
  });

  test('a phone swipe from the open row goes to the row shown after it', async () => {
    try {
      await mountReadMoved('ord-b');
      assert.equal(adjacentRow('next')?.id, 'ord-a');
      assert.equal(adjacentRow('prev'), null);
    } finally { await cleanup(); }
  });

  test('j still continues through the open row\'s old neighbors', async () => {
    try {
      await mountReadMoved('ord-a');
      await React.act(async () => { shortcutBus.emit('nextMessage'); });
      assert.equal(useStore.getState().selectedMessageId, 'ord-b');
    } finally { await cleanup(); }
  });
});

test('a failed paginated read refresh warns, then retries the current page and succeeds', async () => {
  const plain = globalThis.fetch;
  const before = { layout: useStore.getState().layout, listSort: useStore.getState().listSort, pageSize: useStore.getState().pageSize, scrollMode: useStore.getState().scrollMode };
  let fail = false;
  const offsets = [];
  const rows = ['pg-x', 'pg-y', 'pg-z', 'pg-u', 'pg-v'].map(id => ({ ...MESSAGE, id, message_id: `<${id}@example.com>`, subject: id }));
  globalThis.fetch = async (url, opts = {}) => {
    const path = String(url);
    if (!path.includes('/mail/messages?')) return plain(url, opts);
    const p = new URL(path, 'https://mail.example.invalid').searchParams;
    const offset = Number(p.get('offset'));
    offsets.push(offset);
    if (fail) throw new Error('offline');
    const body = { messages: rows.slice(offset, offset + Number(p.get('limit'))), total: rows.length };
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => '' };
  };
  const readCommitted = () => window.dispatchEvent(new CustomEvent('mailflow:read-committed', { detail: { updated: ['pg-x'], changes: [{ id: 'pg-x', accountId: 'acct-1', folder: 'INBOX', is_read: true }] } }));
  try {
    useStore.setState({ layout: 'gmail', listSort: { 'acct-1:INBOX': { sort: 'date', dir: 'desc', unreadFirst: true } }, pageSize: 2, scrollMode: 'paginated', selectedMessageId: null });
    await mount({ rows, threadedView: false });
    const next = [...container.querySelectorAll('button')].find(b => b.textContent.includes('messageList.nextPage'));
    await React.act(async () => { next.click(); await new Promise(r => setTimeout(r, 50)); });
    assert.equal(offsets.at(-1), 2, 'page 2 is on screen');
    fail = true;
    await React.act(async () => { readCommitted(); await new Promise(r => setTimeout(r, 100)); });
    assert.ok(container.querySelector('[role="alert"]'), 'the failed reload says so');
    const pager = () => [...container.querySelectorAll('button')].filter(b => /messageList\.(prev|next)Page/.test(b.textContent));
    assert.deepEqual(pager().map(b => b.disabled), [true, true], 'Prev and Next wait for the retry');
    assert.ok(container.textContent.includes('messageList.pageOf'), 'the page number stays');
    fail = false;
    const retry = [...container.querySelectorAll('button')].find(b => b.textContent === 'common.retry');
    assert.ok(retry, 'and offers a retry');
    await React.act(async () => { retry.click(); await new Promise(r => setTimeout(r, 100)); });
    assert.equal(offsets.at(-1), 2, 'the retry asks for the same numbered page');
    assert.equal(container.querySelector('[role="alert"]'), null, 'and the warning clears once it lands');
    assert.deepEqual(pager().map(b => b.disabled), [false, false], 'Prev and Next work again');
    await React.act(async () => { pager()[0].click(); await new Promise(r => setTimeout(r, 50)); });
    assert.equal(offsets.at(-1), 0, 'Prev goes to page 1');
  } finally {
    globalThis.fetch = plain;
    await React.act(async () => { if (root) { root.unmount(); root = null; } useStore.setState(before); });
  }
});

test('unread first range follows the selected row after it moves', async () => {
  const before = { layout: useStore.getState().layout, listSort: useStore.getState().listSort };
  const rows = ['range-a', 'range-b', 'range-c', 'range-d'].map((id, i) => ({ ...MESSAGE, id, message_id: `<${id}@example.com>`, subject: id, date: `2026-01-0${4-i}`, is_read: false }));
  try {
    useStore.setState({ layout: 'gmail', selectedMessageId: null, listSort: { 'acct-1:INBOX': { sort: 'date', dir: 'desc', unreadFirst: true } } });
    await mount({ rows, threadedView: false });
    const checkbox = id => container.querySelector(`[data-msgid="${id}"] .gmail-row-controls input`);
    assert.deepEqual([...container.querySelectorAll('[data-msgid]')].map(el => el.getAttribute('data-msgid')), ['range-a', 'range-b', 'range-c', 'range-d']);
    await React.act(async () => { checkbox('range-b').click(); });
    assert.deepEqual(rows.filter(m => checkbox(m.id).checked).map(m => m.id), ['range-b']);
    await React.act(async () => { useStore.getState().updateMessage('range-b', { is_read: true }); });
    assert.deepEqual([...container.querySelectorAll('[data-msgid]')].map(el => el.getAttribute('data-msgid')), ['range-a', 'range-c', 'range-d', 'range-b']);
    await React.act(async () => { checkbox('range-c').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, shiftKey: true })); });
    assert.deepEqual(rows.filter(m => checkbox(m.id).checked).map(m => m.id), ['range-b', 'range-c', 'range-d']);
  } finally { await React.act(async () => { if (root) { root.unmount(); root = null; } useStore.setState(before); }); }
});

for (const scrollMode of ['infinite', 'paginated']) {
  test(`empty ${scrollMode} unread refill offers retry`, async () => {
    const plain = globalThis.fetch;
    const before = { layout: useStore.getState().layout, listSort: useStore.getState().listSort, scrollMode: useStore.getState().scrollMode };
    let fail = false;
    globalThis.fetch = async (url, opts) => { if (fail && String(url).includes('/mail/messages?')) throw new Error('offline'); return plain(url, opts); };
    try {
      useStore.setState({ layout: 'gmail', selectedMessageId: null, scrollMode, listSort: { 'acct-1:INBOX': { sort: 'date', dir: 'desc', unreadFirst: true } } });
      await mount({ rows: [], threadedView: false });
      fail = true;
      await React.act(async () => { window.dispatchEvent(new CustomEvent('mailflow:read-committed')); await new Promise(r => setTimeout(r, 150)); });
      assert.ok([...container.querySelectorAll('button')].find(b => b.textContent === 'common.retry'));
    } finally { globalThis.fetch = plain; await React.act(async () => { if (root) { root.unmount(); root = null; } useStore.setState(before); }); }
  });
}

test('local removal during unread refill retries without settling newer claims early', async () => {
  const plain = globalThis.fetch;
  const before = { layout: useStore.getState().layout, listSort: useStore.getState().listSort, pageSize: useStore.getState().pageSize, scrollMode: useStore.getState().scrollMode, notifications: useStore.getState().notifications };
  const rows = ['a', 'b'].map(id => ({ ...MESSAGE, id, message_id: `<${id}@example.com>`, subject: id }));
  const pending = [];
  let hold = false;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('/mail/messages?') && hold) return new Promise(resolve => pending.push(resolve));
    return plain(url, opts);
  };
  const response = () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ messages: [rows[1]], total: 2 }), text: async () => '' });
  try {
    useStore.setState({ layout: 'gmail', selectedMessageId: null, pageSize: 1, scrollMode: 'infinite', listSort: { 'acct-1:INBOX': { sort: 'date', dir: 'desc', unreadFirst: true } } });
    await mount({ rows, threadedView: false });
    hold = true;
    await React.act(async () => { window.dispatchEvent(new CustomEvent('mailflow:read-committed')); await new Promise(r => setTimeout(r, 100)); });
    assert.equal(pending.length, 1);
    await React.act(async () => { useStore.getState().setSelectedMessage('a'); });
    await React.act(async () => { shortcutBus.emit('archive'); await new Promise(r => setTimeout(r, 100)); });
    assert.ok(pending.length >= 2, 'removal starts a replacement refill');
    let settled = false;
    await React.act(async () => { window.dispatchEvent(new CustomEvent('mailflow:refresh', { detail: { claim: () => ({ done: () => { settled = true; }, fail: () => { settled = true; } }) } })); await new Promise(r => setTimeout(r, 100)); });
    assert.ok(pending.length >= 2);
    await React.act(async () => { pending[0](response()); await new Promise(r => setTimeout(r, 20)); });
    assert.equal(settled, false);
    await React.act(async () => { pending.at(-1)(response()); await new Promise(r => setTimeout(r, 30)); });
    assert.equal(settled, true);
    const more = [...container.querySelectorAll('button')].find(b => b.textContent === 'messageList.loadMore');
    assert.ok(more);
  } finally { globalThis.fetch = plain; await React.act(async () => { if (root) { root.unmount(); root = null; } useStore.setState(before); }); }
});
