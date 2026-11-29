// Render test for how a long conversation reads in the Gmail layout, each behavior checked to be
// absent in the other layouts too.
//
// Same loader hooks as ConversationPane.render.test.js. Synthetic accounts and mail only.

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('react-i18next/dist/es/index.js') || url.endsWith('/react-i18next')) {
      return { format: 'module', shortCircuit: true, source: [
        'export const useTranslation = () => ({ t: (k, o) => (o && "count" in o ? `${k}:${o.count}` : k), i18n: { language: "en", changeLanguage: () => {} } });',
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
      const out = transform(readFileSync(new URL(url), 'utf8'), { transforms: ['jsx'], jsxRuntime: 'automatic', filePath: url });
      return { format: 'module', shortCircuit: true, source: shimViteEnv(out.code) };
    }
    if (url.startsWith('file:') && url.endsWith('.js')) {
      const code = readFileSync(new URL(url), 'utf8');
      if (code.includes('import.meta.env')) return { format: 'module', shortCircuit: true, source: shimViteEnv(code) };
    }
    return nextLoad(url, context);
  },
});

const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid', pretendToBeVisual: true });
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage,
  CustomEvent: dom.window.CustomEvent, Node: dom.window.Node, Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement, getComputedStyle: dom.window.getComputedStyle,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
dom.window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globalThis.requestAnimationFrame ??= cb => setTimeout(() => cb(Date.now()), 0);
globalThis.cancelAnimationFrame ??= id => clearTimeout(id);
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };

// Two accounts, as the thread route returns them: each account's copy of the same email is its own
// card (#476).
const ACCOUNTS = [
  { id: 'acct', email_address: 'me@x.z', aliases: [] },
  { id: 'other', email_address: 'me@other.z', aliases: [] },
];
const ME = { email: 'me@x.z', name: 'Me' };
const ME_OTHER = { email: 'me@other.z', name: 'Me' };
const ANA = { email: 'a@x.z', name: 'Ana' };
const BO = { email: 'bo@x.z', name: 'Bo' };
const message = (n, extra = {}) => ({
  id: `m${n}`, account_id: 'acct', folder: 'INBOX', message_id: `<${n}@x>`, subject: n === 1 ? 'Plans' : 'Re: Plans',
  from_email: ANA.email, from_name: ANA.name, to_addresses: JSON.stringify([ME]), cc_addresses: '[]',
  date: `2026-01-0${n}T10:00:00Z`, is_read: true, snippet: `snippet ${n}`, ...extra,
});
const threadOf = (count, extra = {}) => Array.from({ length: count }, (_, i) => message(i + 1, extra[i + 1]));

let thread = threadOf(7);
// What a body request serves, by message id; the rest get a short HTML body.
let bodies = {};
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/mail/thread?')) return { ok: true, status: 200, json: async () => ({ messages: thread }) };
  const id = /\/messages\/([^/]+)\/body/.exec(u)?.[1];
  if (id) return { ok: true, status: 200, json: async () => (bodies[id] ?? { html: `<p>body of ${id}</p>`, text: `body of ${id}`, attachments: [] }) };
  return { ok: true, status: 200, json: async () => ({}) };
};

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const ConversationPane = (await import('./ConversationPane.jsx')).default;
const { useStore } = await import('../store/index.js');
const { bodyCache } = await import('../utils/bodyCache.js');
const { formatDateTime, formatMessageDateTime } = await import('../utils/formatDate.js');
const { senderColor } = await import('../themes.js');

let root;
let mounts = 0;
before(() => {
  root = createRoot(document.getElementById('root'));
  useStore.setState({ darkEmailBodies: false, accounts: ACCOUNTS, folders: {} });
});
after(async () => { await React.act(async () => root.unmount()); });
beforeEach(() => {
  bodyCache.clear();
  bodies = {};
  thread = threadOf(7);
  // The store keeps a known layout; setState stands in for the Gmail entry the layout coder adds.
  useStore.setState({ layout: 'gmail', messages: [], searchQuery: '', composing: false, composeData: null });
});

const settle = () => React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
async function open(props = {}) {
  await React.act(async () => {
    root.render(React.createElement(ConversationPane, { key: `pane-${++mounts}`, threadId: '<1@x>', folder: 'INBOX', ...props }));
  });
  await settle();
}
const click = async (el) => { await React.act(async () => { el.click(); }); await settle(); };

const shownIds = () => [...document.querySelectorAll('[data-message-id]')].map(card => card.dataset.messageId);
const openIds = () => [...document.querySelectorAll('[data-message-id] > button[aria-expanded="true"]')]
  .map(button => button.closest('[data-message-id]').dataset.messageId);
const folds = () => [...document.querySelectorAll('.mail-conversation-fold')];
const foldCounts = () => folds().map(f => f.querySelector('.mail-conversation-fold-count').textContent);
const toolbarButton = label => document.querySelector(`.mail-reader-toolbar button[aria-label="${label}"]`);
const replyButtons = () => [...document.querySelectorAll('.mail-conversation-replies button')];
const cardHeader = id => document.querySelector(`[data-message-id="${id}"] > button`);
const closeCompose = () => useStore.setState({ composing: false, composeData: null });
// A reply landing while the conversation is open: its list row changes, and the pane reads the
// thread again in place.
async function replyArrives(row, n) {
  thread = [...thread, message(n)];
  await React.act(async () => {
    useStore.setState({ messages: [{ ...row, id: `m${n}`, message_count: n, date: thread.at(-1).date }] });
  });
  await settle();
}
const ROW = { id: 'm7', thread_id: '<1@x>', account_id: 'acct', folder: 'INBOX', message_count: 7, date: '2026-01-07T10:00:00Z' };

describe('older messages fold', () => {
  test('with 5 or more, the closed ones between the first and the last are one row', async () => {
    await open();
    assert.deepEqual(shownIds(), ['m1', 'm7']);
    assert.deepEqual(foldCounts(), ['5']);
    assert.match(folds()[0].textContent, /message\.olderMessages:5/);
  });

  test('opening the row shows them as the usual closed cards', async () => {
    await open();
    await click(folds()[0]);
    assert.equal(folds().length, 0);
    assert.deepEqual(shownIds(), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7']);
    assert.deepEqual(openIds(), ['m7']);
  });

  test('fewer than 5 messages fold nothing', async () => {
    thread = threadOf(4);
    await open();
    assert.equal(folds().length, 0);
    assert.deepEqual(shownIds(), ['m1', 'm2', 'm3', 'm4']);
  });

  test('an open message is never folded, and splits the fold around it', async () => {
    thread = threadOf(8, { 4: { is_read: false } });
    await open();
    assert.deepEqual(shownIds(), ['m1', 'm4', 'm8']);
    assert.deepEqual(foldCounts(), ['2', '3']);
  });

  test('a reply that arrives folds nothing the reader opened', async () => {
    useStore.setState({ messages: [ROW] });
    await open({ accountId: 'acct', selectedMessageId: 'm7', openedFromRow: true });
    await click(folds()[0]);
    await replyArrives(ROW, 8);
    assert.equal(folds().length, 0, 'the opened fold stays open');
    assert.deepEqual(shownIds(), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8']);
  });

  test('outside the Gmail layout nothing folds', async () => {
    useStore.setState({ layout: 'comfortable' });
    await open();
    assert.equal(folds().length, 0);
    assert.deepEqual(shownIds(), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7']);
  });
});

describe('which messages open', () => {
  test('the newest and every unread message open, of the row\'s account only', async () => {
    thread = threadOf(5, { 2: { is_read: false }, 3: { is_read: false, account_id: 'other' } });
    await open({ accountId: 'acct' });
    assert.deepEqual(openIds(), ['m2', 'm5']);
  });

  test('outside the Gmail layout only the newest opens', async () => {
    useStore.setState({ layout: 'comfortable' });
    thread = threadOf(5, { 2: { is_read: false } });
    await open();
    assert.deepEqual(openIds(), ['m5']);
  });
});

describe('Expand all and Collapse all', () => {
  test('Expand all opens every message, folded ones too; Collapse all closes every one and folds again', async () => {
    thread = threadOf(7, { 6: { account_id: 'other' } });
    await open({ accountId: 'acct', flatView: true, unified: true });
    assert.equal(toolbarButton('message.collapseAll') === null, true);
    await click(toolbarButton('message.expandAll'));
    assert.equal(folds().length, 0);
    assert.deepEqual(openIds(), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7']);
    assert.equal(toolbarButton('message.expandAll') === null, true);
    await click(toolbarButton('message.collapseAll'));
    assert.deepEqual(openIds(), [], 'the newest closes too');
    assert.deepEqual(shownIds(), ['m1', 'm7']);
    assert.deepEqual(foldCounts(), ['5']);
    assert.ok(toolbarButton('message.expandAll'));
  });

  test('an opened fold, collapsed, folds again; a card opened by hand then closes with the rest', async () => {
    await open();
    await click(folds()[0]);
    await click(cardHeader('m3'));
    assert.deepEqual(openIds(), ['m3', 'm7']);
    await click(toolbarButton('message.expandAll'));
    await click(toolbarButton('message.collapseAll'));
    assert.deepEqual(openIds(), []);
    assert.deepEqual(foldCounts(), ['5']);
    await click(folds()[0]);
    await click(cardHeader('m4'));
    assert.deepEqual(openIds(), ['m4'], 'opening one card after Collapse all opens that card alone');
  });

  test('the picked card stays closed after Collapse all, when a reply arrives and when another card changes', async () => {
    useStore.setState({ messages: [ROW] });
    thread = threadOf(7, { 6: { is_read: false } });
    await open({ accountId: 'acct', selectedMessageId: 'm7', openedFromRow: true });
    assert.deepEqual(openIds(), ['m6', 'm7']);
    await click(toolbarButton('message.expandAll'));
    await click(toolbarButton('message.collapseAll'));
    assert.deepEqual(openIds(), []);
    // Opening m1 and closing it again marks it read and changes the conversation's copy of it.
    await click(cardHeader('m1'));
    await click(cardHeader('m1'));
    assert.deepEqual(openIds(), []);
    await replyArrives(ROW, 8);
    assert.deepEqual(openIds(), [], 'nothing reopens by itself');
  });

  test('outside the Gmail layout, or for a single message, there is neither', async () => {
    useStore.setState({ layout: 'comfortable' });
    await open();
    assert.equal(toolbarButton('message.expandAll') === null, true);
    assert.equal(toolbarButton('message.collapseAll') === null, true);
    useStore.setState({ layout: 'gmail' });
    thread = threadOf(1);
    await open();
    assert.equal(toolbarButton('message.expandAll') === null, true);
    assert.equal(toolbarButton('message.collapseAll') === null, true);
  });
});

describe('Reply, Reply all and Forward under the last message', () => {
  test('sit under the last card; no Reply all for a message to the reader alone', async () => {
    await open();
    assert.deepEqual(replyButtons().map(b => b.textContent), ['message.reply', 'message.forward']);
    assert.equal(document.querySelector('.mail-conversation-stack').lastElementChild.className, 'mail-conversation-replies');
  });

  test('each answers the last message, from its account, with its body quoted', async () => {
    thread = threadOf(5, { 5: { cc_addresses: JSON.stringify([BO]) } });
    bodies.m5 = { html: '', text: 'See you at noon', attachments: [] };
    await open({ accountId: 'acct' });
    const [reply, replyAll, forward] = replyButtons();
    assert.deepEqual(replyButtons().map(b => b.textContent), ['message.reply', 'message.replyAll', 'message.forward']);
    await click(reply);
    let data = useStore.getState().composeData;
    assert.equal(data.accountId, 'acct');
    assert.equal(data.inReplyTo, '<5@x>');
    assert.deepEqual(data.to.map(a => a.email), [ANA.email]);
    assert.deepEqual(data.cc, []);
    assert.match(data.quotedBody, /> See you at noon/);
    closeCompose();
    await click(replyAll);
    data = useStore.getState().composeData;
    assert.equal(data.inReplyTo, '<5@x>');
    assert.deepEqual(data.to.map(a => a.email), [ANA.email]);
    assert.deepEqual(data.cc.map(a => a.email), [BO.email]);
    closeCompose();
    await click(forward);
    data = useStore.getState().composeData;
    assert.equal(data.accountId, 'acct');
    assert.match(data.subject, /^Fwd: Re: Plans/);
    assert.match(data.quotedBody, /See you at noon/);
  });

  test('two accounts: footer actions answer from the selected conversation account', async () => {
    // Ana wrote to both of the reader's addresses; each account holds its own copy.
    const both = { to_addresses: JSON.stringify([ME, ME_OTHER]) };
    thread = [
      ...threadOf(3),
      message(4, { ...both }),
      message(4, { ...both, id: 'm4-other', account_id: 'other' }),
    ];
    bodies.m4 = { html: '', text: 'Both of you?', attachments: [] };
    await open({ accountId: 'acct' });
    assert.equal(shownIds().at(-1), 'm4-other');
    assert.deepEqual(openIds(), ['m4'], 'the row\'s account\'s copy is the one opened');
    const [reply, replyAll, forward] = replyButtons();
    await click(reply);
    let data = useStore.getState().composeData;
    assert.equal(data.accountId, 'acct');
    assert.equal(data.inReplyTo, '<4@x>');
    assert.deepEqual(data.to.map(a => a.email), [ANA.email]);
    assert.match(data.quotedBody, /> Both of you\?/);
    closeCompose();
    await click(replyAll);
    data = useStore.getState().composeData;
    assert.equal(data.accountId, 'acct');
    assert.deepEqual(data.cc.map(a => a.email), [ME_OTHER.email]);
    closeCompose();
    await click(forward);
    assert.equal(useStore.getState().composeData.accountId, 'acct');
  });

  test('a last message the reader sent answers its recipients, not the reader', async () => {
    thread = threadOf(3, { 3: {
      folder: 'Sent', from_email: ME.email, from_name: ME.name,
      to_addresses: JSON.stringify([ANA]), cc_addresses: JSON.stringify([BO]),
    } });
    await open({ accountId: 'acct' });
    const [reply, replyAll] = replyButtons();
    await click(reply);
    let data = useStore.getState().composeData;
    assert.deepEqual(data.to.map(a => a.email), [ANA.email]);
    closeCompose();
    await click(replyAll);
    data = useStore.getState().composeData;
    assert.deepEqual(data.cc.map(a => a.email), [BO.email]);
  });

  test('outside the Gmail layout there is no reply row', async () => {
    useStore.setState({ layout: 'comfortable' });
    await open();
    assert.equal(document.querySelector('.mail-conversation-replies') === null, true);
  });
});

describe('quoted history', () => {
  const REPLY = '<div>Sure</div><div class="gmail_quote"><div class="gmail_attr">On 6 Jan 2026, Ana wrote:</div><blockquote>Lunch?</blockquote></div>';
  const frameDoc = id => new JSDOM(document.querySelector(`[data-message-id="${id}"] iframe`).getAttribute('srcdoc')).window.document;

  test('an HTML body\'s trailing quote is behind a closed toggle in its frame, whole', async () => {
    bodies.m7 = { html: REPLY, text: '', attachments: [] };
    await open();
    const details = frameDoc('m7').querySelector('#mf-scale-wrapper details.mf-quoted-history');
    assert.ok(details);
    assert.equal(details.open, false);
    assert.match(details.textContent, /On 6 Jan 2026, Ana wrote:Lunch\?/);
    assert.equal(details.querySelector('.mf-quoted-history-show').title, 'message.showTrimmed');
  });

  test('a forward is shown whole', async () => {
    thread = threadOf(7, { 7: { subject: 'Fwd: Plans' } });
    bodies.m7 = { html: REPLY, text: '', attachments: [] };
    await open();
    assert.equal(frameDoc('m7').querySelector('details') === null, true);
  });

  test('a plain-text body\'s attributed "> " lines are behind a toggle whose title follows it', async () => {
    bodies.m7 = { html: '', text: 'Sure\n\nOn 6 Jan 2026, Ana <a@x.z> wrote:\n> Lunch?', attachments: [] };
    await open();
    const card = document.querySelector('[data-message-id="m7"]');
    const details = card.querySelector('details.mail-trimmed-text');
    assert.match(details.textContent, /On 6 Jan 2026[\s\S]*> Lunch\?/);
    assert.doesNotMatch(card.textContent.replace(details.textContent, ''), /Lunch/);
    const summary = details.querySelector('summary');
    assert.equal(summary.textContent, '•••');
    assert.equal(summary.title, 'message.showTrimmed');
    await React.act(async () => {
      details.open = true;
      details.dispatchEvent(new window.Event('toggle'));
    });
    assert.equal(summary.title, 'message.hideTrimmed');
  });

  test('a bare quotation is not history: it stays in view', async () => {
    bodies.m7 = { html: '', text: 'As the saying goes:\n> Simplicity is key', attachments: [] };
    await open();
    const card = document.querySelector('[data-message-id="m7"]');
    assert.equal(card.querySelector('details') === null, true, 'a standalone quotation stays visible');
    assert.match(card.textContent, /> Simplicity is key/);
  });

  test('outside the Gmail layout both bodies are shown whole', async () => {
    useStore.setState({ layout: 'comfortable' });
    bodies.m7 = { html: REPLY, text: '', attachments: [] };
    bodies.m6 = { html: '', text: 'Sure\n\nOn 6 Jan 2026, Ana <a@x.z> wrote:\n> Lunch?', attachments: [] };
    thread = threadOf(7, { 6: { is_read: false } });
    // Outside the Gmail layout only the newest opens; open m6 by hand.
    await open();
    await click(cardHeader('m6'));
    assert.equal(frameDoc('m7').querySelector('details') === null, true);
    assert.equal(document.querySelector('[data-message-id="m6"] details') === null, true);
    assert.match(document.querySelector('[data-message-id="m6"]').textContent, /> Lunch\?/);
  });
});

describe('cards', () => {
  test('are dated as the reader\'s header dates a message, and lead with the sender\'s avatar', async () => {
    thread = threadOf(3, { 2: { from_email: BO.email, from_name: BO.name } });
    await open();
    const dates = [...document.querySelectorAll('.mail-conversation-date')].map(el => el.textContent);
    assert.deepEqual(dates, thread.map(m => formatMessageDateTime(m.date)));
    const colorOf = value => { const el = document.createElement('div'); el.style.background = value; return el.style.background; };
    for (const [id, letter, email] of [['m1', 'A', ANA.email], ['m2', 'B', BO.email], ['m3', 'A', ANA.email]]) {
      const avatar = document.querySelector(`[data-message-id="${id}"] > .mail-conversation-sender > .mail-conversation-avatar`);
      assert.equal(avatar?.parentElement.firstElementChild === avatar, true, `${id}: at the left of the header`);
      assert.equal(avatar.textContent, letter);
      assert.equal(avatar.style.background, colorOf(senderColor(email)));
      assert.equal(avatar.getAttribute('aria-hidden'), 'true', 'the name beside it is what is read out');
    }
  });

  test('outside the Gmail layout keep the full date and no avatar', async () => {
    useStore.setState({ layout: 'comfortable' });
    thread = threadOf(3);
    await open();
    const dates = [...document.querySelectorAll('.mail-conversation-date')].map(el => el.textContent);
    assert.deepEqual(dates, thread.map(m => formatDateTime(m.date)));
    assert.equal(document.querySelector('.mail-conversation-avatar') === null, true);
    assert.equal(document.querySelector('.mail-conversation-subject') === null, true);
  });
});
