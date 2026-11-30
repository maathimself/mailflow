// Render test for the conversation pane.
//
// The behavior that matters, and that a util test cannot show, is that a thread renders one
// card per message with only the newest open, and that opening another card mounts a second
// body. That is the whole point of the Gmail-style view: bodies are expensive, so only what
// the reader has opened is rendered.
//
// Same loader hooks as MessagePane.render.test.js: node --test cannot parse JSX, and
// react-i18next is stubbed because a real i18n instance would test i18next.

import { test, describe, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('react-i18next/dist/es/index.js') || url.endsWith('/react-i18next')) {
      return { format: 'module', shortCircuit: true, source: [
        'export const useTranslation = () => ({ t: (k) => k, i18n: { language: "en", changeLanguage: () => {} } });',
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

const THREAD = [
  { id: 'm1', account_id: 'acct', folder: 'INBOX', message_id: '<1@x>', subject: 'Welcome', from_email: 'a@x.z', from_name: 'Ana', date: '2026-01-01T10:00:00Z', is_read: true, snippet: 'first' },
  { id: 'm2', account_id: 'acct', folder: '[Gmail]/Sent Mail', message_id: '<2@x>', subject: 'Re: Welcome', from_email: 'me@x.z', from_name: 'Me', date: '2026-01-02T10:00:00Z', is_read: true, snippet: 'my reply' },
  { id: 'm3', account_id: 'acct', folder: 'INBOX', message_id: '<3@x>', subject: 'Re: Welcome', from_email: 'a@x.z', from_name: 'Ana', date: '2026-01-03T10:00:00Z', is_read: false, snippet: 'newest' },
];
const bodyRequests = [];
const bulkReads = [];
let blockImages = false;
let textOnly = false;
// What every fetched body carries as its attachment list; a test fills it to see the strip.
const bodyAttachments = [];
const remoteBodyRequests = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.includes('/mail/thread?')) return { ok: true, status: 200, json: async () => ({ messages: THREAD }) };
  if (u.includes('/mail/messages/bulk-read')) {
    bulkReads.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({}) };
  }
  const id = /\/messages\/([^/]+)\/body/.exec(u)?.[1];
  if (id) {
    bodyRequests.push(id);
    const remote = u.includes('remoteImages=1');
    if (remote) remoteBodyRequests.push(id);
    if (textOnly) return { ok: true, status: 200, json: async () => ({ html: '', text: `plain body of ${id}`, attachments: [] }) };
    return { ok: true, status: 200, json: async () => ({ html: `<p>body of ${id}</p>`, text: '', attachments: bodyAttachments, hasBlockedRemoteImages: blockImages && !remote }) };
  }
  return { ok: true, status: 200, json: async () => ({}) };
};

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const ConversationPane = (await import('./ConversationPane.jsx')).default;
const ReadingPane = (await import('./ReadingPane.jsx')).default;
const { useStore } = await import('../store/index.js');
const { registerCollector } = await import('../plugins/registry.js');
const { bodyCache } = await import('../utils/bodyCache.js');
// Each test serves its own body for the same message ids: start each without the last one's.
beforeEach(() => bodyCache.clear());
const { shortcutBus } = await import('../utils/shortcutBus.js');
const { api } = await import('../utils/api.js');
const { useGtdTriage } = await import('../hooks/useGtdTriage.js');

let root;
before(() => { root = createRoot(document.getElementById('root')); });
after(async () => { await React.act(async () => root.unmount()); });

// A card's header is the button that opens it; menu buttons inside a card carry aria-expanded too.
const CARD_TOGGLE = '[data-message-id] > button[aria-expanded]';
const cards = () => document.querySelectorAll(CARD_TOGGLE);
const openCards = () => document.querySelectorAll(`${CARD_TOGGLE.slice(0, -1)}="true"]`);

describe('conversation pane', () => {
  // These cards show HTML emails as sent. Dark email bodies (#228), on by default, are covered
  // by the plain-text card below and by MessagePane's tests.
  before(async () => {
    const { useStore } = await import('../store/index.js');
    useStore.setState({ darkEmailBodies: false });
  });

  test('renders one card per message with only the newest open', async () => {
    await React.act(async () => {
      root.render(React.createElement(ConversationPane, { threadId: '<1@x>', folder: 'INBOX' }));
    });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });

    assert.equal(cards().length, 3, 'every message in the thread gets a card');
    assert.equal(openCards().length, 1, 'only one card opens, so only one body is rendered');
    // Sent replies belong in the conversation, which is why the thread endpoint crosses folders.
    assert.match(document.getElementById('root').innerHTML, /Me/, 'the sent reply appears in the thread');
  });

  test('fills the reading area instead of shrinking to fit its contents', async () => {
    // The reading area is a flex row. Without flex:1 the pane is sized shrink-to-fit, so
    // it was as narrow as whatever was open: a sliver for collapsed headers, the width of
    // the newsletter for an expanded one, resizing as the reader clicked. minWidth:0 stops
    // a wide email pushing it past its share. jsdom does no layout, so this asserts the
    // properties themselves, which is what a regression would remove.
    const pane = document.querySelector('#root > div');
    // flexGrow rather than the flex shorthand, which is stored expanded ("1 1 0%").
    assert.equal(pane.style.flexGrow, '1', 'the pane grows to fill the reading area');
    assert.equal(pane.style.minWidth, '0px', 'and a wide email cannot stretch it');
    assert.equal(pane.style.overflow, 'hidden', 'and it shrinks to its share of a column');
  });

  test('the opened message actually renders its body, not a permanent skeleton', async () => {
    // The request going out is not enough. An earlier version listed the loading flag in
    // the fetch effect's dependencies, so setLoading re-ran the effect and its cleanup
    // cancelled the request it had just started: the body arrived and was thrown away,
    // and every card sat on the skeleton forever. Only asserting the rendered body catches
    // that, which is why this asserts the frame and not the fetch.
    const html = document.getElementById('root').innerHTML;
    assert.ok(/<iframe/.test(html), 'the opened message rendered a body frame');
    assert.ok(!/skeleton-line/.test(html), 'and is no longer showing the loading skeleton');
  });

  test('the body frame sits in the same white padded card the reading pane uses', async () => {
    // The frame's stylesheet zeroes body margin and padding, so an email's only gutter is
    // whatever the surrounding card provides. The reading pane wraps its frame in a white
    // .msg-card with a 16px gutter; the conversation card put the frame straight on the
    // dark card, and hand-typed mail (no margins of its own) rendered flush against the
    // frame edge. Asserting the wrapper — not just the frame — is what makes this fail if
    // the card or its padding is removed again.
    const frame = document.querySelector('iframe');
    const card = frame?.closest('.msg-card');
    assert.ok(card, 'the body frame is wrapped in a message card');
    assert.equal(card.style.padding, '14px 16px 12px', 'with the reading pane gutter');
    assert.equal(card.style.background, 'white', 'on the same white card');
  });

  test('only the opened message fetches a body', async () => {
    // A collapsed card must cost nothing: no request, no frame, no document.
    assert.deepEqual(bodyRequests, ['m3'], 'exactly the newest message was fetched');
  });

  test('the message that opens is marked read', async () => {
    // m3 is the unread one, and it is the card that opens on arrival. Opening a
    // conversation has to clear its unread state the same way opening a single
    // message does, or the badge never goes down.
    assert.deepEqual(bulkReads, [{ ids: ['m3'], read: true }], 'the newest, unread message was marked read');
  });

  test('opening another card renders a second body', async () => {
    const collapsed = document.querySelector(`${CARD_TOGGLE.slice(0, -1)}="false"]`);
    await React.act(async () => { collapsed.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });

    assert.equal(openCards().length, 2, 'two messages can be open at once');
    assert.equal(bodyRequests.length, 2, 'the newly opened message fetched its own body');
    // The card that just opened was already read, so it must not send a second
    // mark-read and decrement a badge that was never counting it.
    assert.equal(bulkReads.length, 1, 'expanding an already-read message marks nothing');
  });

  test('picking a different message in the same thread opens that message', async () => {
    // Selecting another message in an open thread does not change threadId, so the pane
    // re-rendered with identical props and nothing happened: clicking a message in the
    // list looked like a dead click. m2 is the one still collapsed at this point.
    const opened = () => [...openCards()].map(c => c.closest('[data-message-id]')?.dataset.messageId);
    assert.ok(!opened().includes('m2'), 'm2 starts collapsed');

    await React.act(async () => {
      root.render(React.createElement(ConversationPane, {
        threadId: '<1@x>', folder: 'INBOX', selectedMessageId: 'm2',
      }));
    });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });

    assert.ok(opened().includes('m2'), 'the message the reader picked is now open');
  });

  test('a list row opens its conversation on the newest message, not on the row\'s own (#707)', async () => {
    // The row's message is the newest in the listed folder; a newer reply can sit in Sent.
    const opened = () => [...openCards()].map(c => c.closest('[data-message-id]')?.dataset.messageId);
    await React.act(async () => {
      root.render(React.createElement(ConversationPane, {
        key: 'row-707', threadId: '<1@x>', folder: 'INBOX', selectedMessageId: 'm1', openedFromRow: true,
      }));
    });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
    assert.deepEqual(opened(), ['m3'], 'only the newest message opens');
    const outlined = [...document.querySelectorAll('[data-message-id]')]
      .filter(card => /var\(--accent\)/.test(card.getAttribute('style') || ''))
      .map(card => card.dataset.messageId);
    assert.deepEqual(outlined, ['m3'], 'and it is the selected card, which the shortcuts act on');

    await React.act(async () => {
      root.render(React.createElement(ConversationPane, {
        key: 'pick-707', threadId: '<1@x>', folder: 'INBOX', selectedMessageId: 'm1',
      }));
    });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
    assert.deepEqual(opened().sort(), ['m1', 'm3'], 'a message picked on its own still opens beside the newest');
  });

  test('a reply that lands while the conversation is open is added, and stays closed until opened', async () => {
    const opened = () => [...openCards()].map(c => c.closest('[data-message-id]')?.dataset.messageId);
    const row = { id: 'm3', thread_id: '<1@x>', account_id: 'acct', folder: 'INBOX', message_count: 3, date: THREAD[2].date, is_read: false };
    useStore.setState({ messages: [row], searchQuery: '' });
    await React.act(async () => {
      root.render(React.createElement(ConversationPane, {
        key: 'live-reply', threadId: '<1@x>', folder: 'INBOX', accountId: 'acct', selectedMessageId: 'm3', openedFromRow: true,
      }));
    });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
    assert.equal(cards().length, 3);
    const reads = bulkReads.length;
    const reply = { id: 'm4', account_id: 'acct', folder: 'INBOX', message_id: '<4@x>', subject: 'Re: Welcome', from_email: 'a@x.z', from_name: 'Ana', date: '2026-01-04T10:00:00Z', is_read: false, snippet: 'arrived while open' };
    THREAD.push(reply);
    try {
      await React.act(async () => {
        useStore.setState({ messages: [{ ...row, id: 'm4', message_count: 4, date: reply.date }] });
        await new Promise(r => setTimeout(r, 50));
      });
      assert.equal(cards().length, 4, 'the new reply is in the conversation');
      assert.deepEqual(opened(), ['m3'], 'the card the reader had open stays open, the new one stays closed');
      assert.ok(!bulkReads.slice(reads).some(b => JSON.stringify(b).includes('m4')), 'the new reply is not marked read');
    } finally {
      THREAD.pop();
      useStore.setState({ messages: [] });
    }
  });

  // The stack was keyed by the conversation's membership, so a reply read in remounted every card:
  // each open card ran its mark-read again, and a message the reader had just marked unread was
  // read again behind their back.
  test('a reply that lands keeps the cards mounted, and an open card marked unread stays unread', async () => {
    const card = id => document.querySelector(`[data-message-id="${id}"]`);
    const row = { id: 'm3', thread_id: '<1@x>', account_id: 'acct', folder: 'INBOX', message_count: 3, date: THREAD[2].date, is_read: false };
    useStore.setState({ messages: [row], searchQuery: '' });
    await React.act(async () => {
      root.render(React.createElement(ConversationPane, {
        key: 'live-unread', threadId: '<1@x>', folder: 'INBOX', accountId: 'acct', selectedMessageId: 'm3', openedFromRow: true,
      }));
    });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
    const unread = card('m3').querySelector('button[aria-label="contextMenu.markUnread"]');
    assert.ok(unread, 'the open card was read and offers Mark unread');
    await React.act(async () => { unread.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
    const mounted = card('m3');
    const reads = bulkReads.length;
    const reply = { id: 'm4', account_id: 'acct', folder: 'INBOX', message_id: '<4@x>', subject: 'Re: Welcome', from_email: 'a@x.z', from_name: 'Ana', date: '2026-01-04T10:00:00Z', is_read: false, snippet: 'arrived while open' };
    THREAD.push(reply);
    try {
      await React.act(async () => {
        useStore.setState({ messages: [{ ...row, id: 'm4', message_count: 4, date: reply.date }] });
        await new Promise(r => setTimeout(r, 50));
      });
      assert.equal(cards().length, 4, 'the new reply is in the conversation');
      assert.equal(card('m3'), mounted, 'the open card was not remounted');
      assert.deepEqual(bulkReads.slice(reads).filter(b => b.read && b.ids.includes('m3')), [], 'the card marked unread is not read again');
      assert.ok(card('m3').querySelector('button[aria-label="contextMenu.markRead"]'), 'and still offers Mark read');
    } finally {
      THREAD.pop();
      useStore.setState({ messages: [] });
    }
  });

  test('collapsing and reopening does not refetch', async () => {
    const before = bodyRequests.length;
    const open = document.querySelector(`${CARD_TOGGLE.slice(0, -1)}="true"]`);
    await React.act(async () => { open.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await React.act(async () => { open.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
    assert.equal(bodyRequests.length, before, 'a body already loaded is kept');
  });

  test('an opened card renders the attachments its body carries (#634)', async (t) => {
    // The body response already lists the files; before the strip the card dropped that
    // list, so a grouped thread gave no way to see or download an attachment at all.
    bodyAttachments.push(
      { part: '2', filename: 'invoice.pdf', type: 'application/pdf', size: 12345 },
      { part: '3', filename: 'notes.txt', type: 'text/plain', size: 678 },
    );
    t.after(() => { bodyAttachments.length = 0; });
    await React.act(async () => {
      root.render(React.createElement(ConversationPane, { key: 'attachments', threadId: '<1@x>', folder: 'INBOX', selectedMessageId: 'm1' }));
    });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
    const opened = document.querySelector('[data-message-id="m1"]');
    assert.match(opened.textContent, /message\.attachment/, 'the strip renders under its heading');
    assert.match(opened.textContent, /invoice\.pdf/, 'the first file shows as a chip');
    assert.match(opened.textContent, /notes\.txt/, 'and so does the second');
    assert.match(opened.textContent, /12 KB/, 'with its size');
    assert.match(opened.textContent, /message\.downloadAll/, 'and "Download all" for more than one');
    assert.ok(
      !document.querySelector('[data-message-id="m2"]').textContent.includes('invoice.pdf'),
      'a collapsed card, whose body was never fetched, shows none');
  });

  test('a plain-text message stays translatable under the translate="no" UI', async (t) => {
    // See index.html: <body> is translate="no", and a plain-text body renders in the main
    // document, so it has to opt back in or the browser cannot translate it.
    textOnly = true;
    t.after(() => { textOnly = false; });
    await React.act(async () => {
      root.render(React.createElement(ConversationPane, { key: 'text-only', threadId: '<1@x>', folder: 'INBOX', selectedMessageId: 'm1' }));
    });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
    const body = [...document.querySelectorAll('div')].filter(el => el.textContent === 'plain body of m1').at(-1);
    assert.ok(body, 'the plain-text body is rendered');
    assert.equal(body.getAttribute('translate'), 'yes');
  });

  test('an HTML message stays translatable under the translate="no" UI', async () => {
    // Chrome's translator carries the page's translate="no" into the same-origin frame an HTML
    // body renders in, so the email has to opt back in inside its own document.
    await React.act(async () => {
      root.render(React.createElement(ConversationPane, { key: 'html-body', threadId: '<1@x>', folder: 'INBOX', selectedMessageId: 'm1' }));
    });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
    const frame = [...document.querySelectorAll('iframe')].find(f => /body of m1/.test(f.getAttribute('srcdoc') ?? ''));
    assert.ok(frame, 'the HTML body is rendered in a frame');
    const text = new dom.window.DOMParser().parseFromString(frame.getAttribute('srcdoc'), 'text/html').querySelector('p');
    assert.ok(text, 'the HTML body reaches the frame');
    assert.equal(text.closest('[translate]')?.getAttribute('translate'), 'yes');
  });

  // A card has no right-click menu of its own, so a right-click on the email shows the browser's.
  // The card handed the frame `false` for the reading pane's check of which targets keep the
  // browser's menu, and the frame called it: every right-click threw instead.
  test("a right-click on an HTML message leaves the browser's menu, without an error", async (t) => {
    await React.act(async () => {
      root.render(React.createElement(ConversationPane, { key: 'right-click', threadId: '<1@x>', folder: 'INBOX', selectedMessageId: 'm1' }));
    });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
    const frame = [...document.querySelectorAll('iframe')].find(f => /body of m1/.test(f.getAttribute('srcdoc') ?? ''));
    assert.ok(frame, 'the HTML body is rendered in a frame');
    // jsdom does not load srcdoc, so the email goes into the frame's document as parsing leaves it,
    // and the frame is set up once it is there.
    const doc = frame.contentDocument;
    const listening = [];
    const listen = doc.addEventListener;
    doc.addEventListener = function (type, ...rest) { listening.push(type); return listen.call(this, type, ...rest); };
    t.after(() => { delete doc.addEventListener; });
    const wrapper = doc.createElement('div');
    wrapper.id = 'mf-scale-wrapper';
    wrapper.setAttribute('data-mf-doc', /data-mf-doc="(\d+)"/.exec(frame.getAttribute('srcdoc'))[1]);
    wrapper.innerHTML = '<p>body of m1</p>';
    doc.body.appendChild(wrapper);
    for (let i = 0; i < 20 && !listening.includes('contextmenu'); i += 1) await new Promise(r => setTimeout(r, 0));
    assert.ok(listening.includes('contextmenu'), 'the frame listens for right-clicks');

    // A listener's exception is reported to the frame's window, not thrown at the dispatch.
    const errors = [];
    frame.contentWindow.addEventListener('error', e => { errors.push(e.message); e.preventDefault(); });
    const rightClick = new frame.contentWindow.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    wrapper.querySelector('p').dispatchEvent(rightClick);
    assert.deepEqual(errors, []);
    assert.equal(rightClick.defaultPrevented, false, "the browser's menu is left to show");
  });

  // #228: plain text follows a dark theme, and each card can switch back to its original colors.
  test('a plain-text card in a dark theme can be switched to its original colors and back', async (t) => {
    const { useStore } = await import('../store/index.js');
    textOnly = true;
    useStore.setState({ theme: 'dark' });
    t.after(() => { textOnly = false; });
    await React.act(async () => {
      root.render(React.createElement(ConversationPane, { key: 'text-dark', threadId: '<1@x>', folder: 'INBOX', selectedMessageId: 'm1' }));
    });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
    const body = () => [...document.querySelectorAll('div')].filter(el => el.textContent === 'plain body of m1').at(-1);
    const button = label => document.querySelector(`button[aria-label="${label}"]`);
    assert.equal(body().style.background, '', 'themed, as before');
    await React.act(async () => { button('message.showOriginal').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    assert.equal(body().style.background, 'white');
    await React.act(async () => { button('message.showDark').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    assert.equal(body().style.background, '');
  });

  test('selected conversation card handles image and unsubscribe shortcuts', async (t) => {
    blockImages = true;
    THREAD[2].list_unsubscribe = '<https://example.invalid/unsubscribe>';
    const unsubscribed = [];
    const oldUnsubscribe = api.unsubscribeMessage;
    api.unsubscribeMessage = async id => { unsubscribed.push(id); return { type: 'one-click' }; };
    t.after(() => { api.unsubscribeMessage = oldUnsubscribe; blockImages = false; delete THREAD[2].list_unsubscribe; });
    await React.act(async () => {
      root.render(React.createElement(ConversationPane, { key: 'hotkey-card', threadId: '<1@x>', folder: 'INBOX', selectedMessageId: 'm3' }));
    });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
    await React.act(async () => { shortcutBus.emit('loadRemoteImages'); shortcutBus.emit('unsubscribe'); await new Promise(r => setTimeout(r, 50)); });
    assert.deepEqual(remoteBodyRequests, ['m3']);
    assert.deepEqual(unsubscribed, ['m3']);
  });

  // The reading pane's notices, which a card did not show at all: remote images were blocked with
  // no way to load them but the shortcut (#650).
  test('a plain-text newsletter gets the unsubscribe notice in a card too', async (t) => {
    textOnly = true;
    THREAD[2].list_unsubscribe = '<https://example.invalid/unsubscribe>';
    t.after(() => { textOnly = false; delete THREAD[2].list_unsubscribe; });
    await React.act(async () => {
      root.render(React.createElement(ConversationPane, { key: 'text-newsletter', threadId: '<1@x>', folder: 'INBOX', selectedMessageId: 'm3' }));
    });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
    assert.match(document.querySelector('[data-message-id="m3"]').textContent, /message\.unsubscribe\.info/);
  });

  test('an open card shows the reading pane\'s notices, and their buttons work', async (t) => {
    blockImages = true;
    THREAD[2].list_unsubscribe = '<https://example.invalid/unsubscribe>';
    const unsubscribed = [];
    const oldUnsubscribe = api.unsubscribeMessage;
    api.unsubscribeMessage = async id => { unsubscribed.push(id); return { type: 'one-click' }; };
    t.after(() => { api.unsubscribeMessage = oldUnsubscribe; blockImages = false; delete THREAD[2].list_unsubscribe; });
    await React.act(async () => {
      root.render(React.createElement(ConversationPane, { key: 'notices-card', threadId: '<1@x>', folder: 'INBOX', selectedMessageId: 'm3' }));
    });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
    const card = document.querySelector('[data-message-id="m3"]');
    const byText = text => [...card.querySelectorAll('button')].find(b => b.textContent === text);
    assert.match(card.textContent, /message\.remoteImagesBlocked/);
    assert.ok(byText('message.allowSender'), 'images can be allowed from the sender');
    assert.ok(byText('message.allowDomain'), 'and from its domain');
    const remoteBefore = remoteBodyRequests.length;
    await React.act(async () => { byText('message.loadImages').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
    assert.deepEqual(remoteBodyRequests.slice(remoteBefore), ['m3'], 'Load images fetches the body with them');
    assert.doesNotMatch(card.textContent, /message\.remoteImagesBlocked/, 'and the notice goes');
    assert.match(card.textContent, /message\.unsubscribe\.info/);
    await React.act(async () => { byText('message.unsubscribe.button').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
    assert.deepEqual(unsubscribed, ['m3']);
    assert.doesNotMatch(card.textContent, /message\.unsubscribe\.info/, 'unsubscribed, the notice goes');
  });
});

// Per-message actions and printing in the conversation view (#521).
describe('conversation actions', () => {
  const requests = [];
  let realFetch;
  let printWin;
  // Set by a test to hold the next star request until it says how the server answers.
  let starAnswer = null;
  before(() => {
    realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      requests.push({ url: String(url), method: opts.method || 'GET', body: opts.body });
      if (starAnswer && String(url).endsWith('/star')) {
        const ok = await starAnswer;
        return ok
          ? { ok: true, status: 200, json: async () => ({ ok: true }) }
          : { ok: false, status: 500, json: async () => ({ error: 'IMAP store failed' }) };
      }
      if (String(url).includes('/ai/status')) return { ok: true, status: 200, json: async () => ({ enabled: true, features: { summarize: true, compose: true } }) };
      if (String(url).includes('/ai/chat')) {
        const sse = 'data: {"choices":[{"delta":{"content":"Short "}}]}\n\ndata: {"choices":[{"delta":{"content":"summary."}}]}\n\ndata: [DONE]\n\n';
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return realFetch(url, opts);
    };
    dom.window.open = () => {
      printWin = {
        writes: [], closed: false, printed: 0,
        document: { open() { printWin.writes.length = 0; }, write(h) { printWin.writes.push(h); }, close() {} },
        focus() {}, print() { printWin.printed++; },
      };
      return printWin;
    };
    globalThis.window.open = dom.window.open;
  });
  after(() => { globalThis.fetch = realFetch; });

  const card = id => document.querySelector(`[data-message-id="${id}"]`);
  const button = (id, label) => card(id).querySelector(`button[aria-label="${label}"]`) ?? undefined;
  const starred = id => button(id, 'message.star').getAttribute('aria-pressed') === 'true';
  const click = async el => {
    await React.act(async () => { el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
  };

  // The reading pane's buttons, in its order (#650): what the conversation does for all of it
  // (archive, move, spam, delete) is the conversation's own bar.
  test('an open message offers the reading pane\'s buttons, in its order', async () => {
    await React.act(async () => {
      root.render(React.createElement(ConversationPane, { key: 'actions', threadId: '<1@x>', folder: 'INBOX', selectedMessageId: 'm1' }));
    });
    await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
    const toolbar = card('m1').querySelector('[role="group"]');
    assert.equal(toolbar.getAttribute('aria-label'), 'shortcuts.groups.messageActions');
    assert.deepEqual([...toolbar.querySelectorAll('button')].map(b => b.getAttribute('aria-label')), [
      'message.reply', 'message.replyOptions', 'compose.toolbar.aiReply', 'message.forward', 'contextMenu.markUnread', 'contextMenu.viewHeaders',
      // The dark toggle: a theme test before this one leaves the theme dark.
      'message.downloadEml', 'message.print', 'message.showDark', 'message.aiActions', 'message.star',
    ]);
    for (const b of toolbar.querySelectorAll('button')) assert.equal(b.textContent.trim(), '', `${b.getAttribute('aria-label')} is an icon`);
  });

  test('the reply menu closes when the pointer leaves it, and focus goes back to its button', async () => {
    const options = button('m1', 'message.replyOptions');
    await click(options);
    const menu = card('m1').querySelector('[role="menu"]');
    assert.ok(menu, 'the reply menu is open');
    assert.equal(document.activeElement, menu.querySelector('[role="menuitem"]'), 'on its item');
    await React.act(async () => {
      menu.dispatchEvent(new dom.window.MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
    });
    assert.equal(card('m1').querySelector('[role="menu"]'), null, 'it closed');
    assert.equal(document.activeElement, options, 'focus is back on the arrow that opened it');
  });

  test('star goes through the server and the button is pressed', async () => {
    assert.equal(starred('m1'), false);
    await click(button('m1', 'message.star'));
    const star = requests.find(r => r.url.includes('/mail/messages/m1/star'));
    assert.ok(star, 'the star was sent to the server');
    assert.equal(star.method, 'PATCH');
    assert.deepEqual(JSON.parse(star.body), { starred: true });
    assert.equal(starred('m1'), true, 'the button now shows the message starred');
  });

  // The server answers only once the mail server has the flag, which takes seconds on Gmail.
  test('the star changes at once, and is put back when the server refuses it', async (t) => {
    let answer;
    starAnswer = new Promise(resolve => { answer = resolve; });
    t.after(() => { starAnswer = null; });
    await click(button('m1', 'message.star'));
    assert.equal(starred('m1'), false, 'unstarred before the server answered');
    await React.act(async () => { answer(false); await new Promise(r => setTimeout(r, 20)); });
    assert.equal(starred('m1'), true, 'starred again once the server refused');
  });

  test('mark unread sends the unread change and the button offers mark read', async () => {
    await click(button('m1', 'contextMenu.markUnread'));
    assert.deepEqual(bulkReads.at(-1), { ids: ['m1'], read: false });
    assert.equal(button('m1', 'contextMenu.markUnread'), undefined, 'an unread message offers no mark unread');
    assert.ok(button('m1', 'contextMenu.markRead'), 'but it can be marked read again (#650)');
  });

  test('mark read sends the read change once and the button offers mark unread again', async () => {
    const { useStore } = await import('../store/index.js');
    const before = bulkReads.length;
    await click(button('m1', 'contextMenu.markRead'));
    assert.deepEqual(bulkReads.slice(before), [{ ids: ['m1'], read: true }]);
    assert.ok(button('m1', 'contextMenu.markUnread'));
    assert.notEqual(useStore.getState().messages.find(m => m.id === 'm1')?.is_read, false, 'the list copy is not left unread');
  });

  test('mark read on a card behind the list, read elsewhere meanwhile, only catches up', async () => {
    const { useStore } = await import('../store/index.js');
    const { clearReadGuard } = await import('../utils/pendingReads.js');
    await click(button('m1', 'contextMenu.markUnread'));
    assert.ok(button('m1', 'contextMenu.markRead'));
    // Read again from the list (or another device) long enough ago that its guard is gone.
    clearReadGuard('m1');
    const saved = useStore.getState();
    const decremented = [];
    await React.act(async () => {
      useStore.setState({
        messages: [...saved.messages.filter(m => m.id !== 'm1'), { ...THREAD[0], is_read: true }],
        decrementUnread: id => decremented.push(id),
      });
    });
    const before = bulkReads.length;
    try {
      await click(button('m1', 'contextMenu.markRead'));
      assert.deepEqual(bulkReads.slice(before), [], 'nothing sent again');
      assert.deepEqual(decremented, [], 'not counted off the unread badge a second time');
      assert.ok(button('m1', 'contextMenu.markUnread'), 'the card now shows it read');
    } finally {
      await React.act(async () => { useStore.setState({ messages: saved.messages, decrementUnread: saved.decrementUnread }); });
    }
  });

  test('a card\'s toolbar wraps in a narrow pane instead of scrolling the conversation sideways', () => {
    const group = card('m1').querySelector('[role="group"]');
    assert.equal(group.style.flexWrap, 'wrap');
  });

  test('the headers dialog opens from a card and its close button has a name', async () => {
    await click(button('m1', 'contextMenu.viewHeaders'));
    assert.match(document.body.textContent, /contextMenu\.headers\.title/, 'the headers dialog is open');
    const close = document.querySelector('button[aria-label="window.close"]');
    assert.ok(close, 'its close button is named');
    await click(close);
    assert.doesNotMatch(document.body.textContent, /contextMenu\.headers\.title/, 'and closes it');
  });

  test('print conversation loads every body in order and prints once', async () => {
    const printAll = document.querySelector('button[aria-label="message.printConversation"]');
    await click(printAll);
    await React.act(async () => { await new Promise(r => setTimeout(r, 100)); });
    assert.equal(printWin.printed, 1);
    const doc = printWin.writes.join('');
    const at = ['m1', 'm2', 'm3'].map(id => doc.indexOf(`body of ${id}`));
    assert.ok(at.every(i => i > 0), 'every message, including collapsed ones, is in the printout');
    assert.deepEqual([...at].sort((a, b) => a - b), at, 'in reading order');
  });

  test('AI actions run on the message and pin the result above it', async () => {
    const aiButton = button('m1', 'message.aiActions');
    assert.ok(aiButton, 'an open message offers AI actions when AI is enabled');
    await click(aiButton);
    const summarize = [...card('m1').querySelectorAll('[role="menuitem"]')].find(b => b.textContent === 'message.summarize');
    assert.ok(summarize, 'the menu lists Summarize');
    await click(summarize);
    await React.act(async () => { await new Promise(r => setTimeout(r, 100)); });
    const chat = requests.find(r => r.url.includes('/ai/chat'));
    assert.ok(chat, 'the action went to the AI endpoint');
    assert.match(JSON.parse(chat.body).messages[0].content, /body of m1/, 'with this message\'s text');
    assert.equal(JSON.parse(chat.body).purpose, 'summarize', 'under the summaries switch (#644)');
    assert.match(card('m1').textContent, /Short summary\./, 'the result is pinned on this message');
    assert.doesNotMatch(card('m3').textContent, /Short summary/, 'and only on this message');
  });

  test('Reply with AI opens the reply to this message with the instruction panel', async () => {
    const aiReply = button('m1', 'compose.toolbar.aiReply');
    assert.ok(aiReply, 'an open message offers it when the AI can write replies');
    await click(aiReply);
    const data = useStore.getState().composeData;
    assert.equal(data?.aiReply, true);
    assert.equal(data.inReplyTo, '<1@x>');
    assert.equal(data.isReplyAll, false, 'a plain reply, the reply default');
    await React.act(async () => { useStore.getState().closeCompose(); });
  });

  // As the reading pane's does (#577 review).
  test('Reply with AI answers all when that is the user\'s reply default', async (t) => {
    await React.act(async () => { useStore.setState({ replyDefault: 'replyAll' }); });
    t.after(() => React.act(async () => { useStore.setState({ replyDefault: 'reply' }); }));
    await click(button('m1', 'compose.toolbar.aiReply'));
    assert.equal(useStore.getState().composeData?.isReplyAll, true);
    await React.act(async () => { useStore.getState().closeCompose(); });
  });

  // A phone's toolbar only just fits its buttons (#650), so there it is in More.
  test('Reply with AI is in More on a phone', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    dom.window.innerWidth = 375;
    const mobileRoot = createRoot(container);
    try {
      await React.act(async () => {
        mobileRoot.render(React.createElement(ConversationPane, { threadId: '<1@x>', folder: 'INBOX', selectedMessageId: 'm1' }));
      });
      await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
      const toolbar = container.querySelector('[data-message-id="m1"] [role="group"]');
      assert.deepEqual([...toolbar.querySelectorAll('button')].map(b => b.getAttribute('aria-label')),
        ['message.reply', 'message.replyOptions', 'message.forward', 'message.more', 'message.star']);
      await click(toolbar.querySelector('button[aria-label="message.more"]'));
      const items = [...toolbar.querySelectorAll('[role="menuitem"]')];
      assert.equal(items[1]?.textContent, 'compose.toolbar.aiReply', 'after the read toggle');
      await click(items[1]);
      assert.equal(useStore.getState().composeData?.aiReply, true);
      assert.equal(useStore.getState().composeData.inReplyTo, '<1@x>');
    } finally {
      await React.act(async () => { useStore.getState().closeCompose(); });
      await React.act(async () => mobileRoot.unmount());
      container.remove();
      dom.window.innerWidth = 1024;
    }
  });

  test('Reply with AI is not offered to a user who writes in plain text', async () => {
    await React.act(async () => { useStore.setState({ plaintextEmail: true }); });
    assert.equal(button('m1', 'compose.toolbar.aiReply'), undefined);
    await React.act(async () => { useStore.setState({ plaintextEmail: false }); });
    assert.ok(button('m1', 'compose.toolbar.aiReply'));
  });

  test('the print shortcut prints the selected message', async () => {
    printWin = null;
    await React.act(async () => { shortcutBus.emit('printMessage'); });
    assert.ok(printWin, 'a print window opened');
    assert.equal(printWin.printed, 1);
    assert.match(printWin.writes.join(''), /body of m1/);
    assert.doesNotMatch(printWin.writes.join(''), /body of m3/);
  });

  // Archive takes the conversation out of the folder it is shown from, as the list's archive does:
  // the reply in Sent stays put.
  test('archive moves the Inbox copies and leaves the Sent reply', async () => {
    const archiveButton = document.querySelector('button[aria-label="message.archive"]');
    assert.ok(archiveButton, 'the pane offers Archive');
    await click(archiveButton);
    await React.act(async () => { await new Promise(r => setTimeout(r, 4700)); });
    const archive = requests.find(r => r.url.includes('/mail/messages/bulk-archive'));
    assert.ok(archive, 'the archive was sent after the undo window');
    assert.deepEqual(JSON.parse(archive.body).ids.sort(), ['m1', 'm3']);
  });

  // #572: removing the conversation opens the next row in the list, not an empty pane.
  test('delete opens the next conversation in the list', async () => {
    const { useStore } = await import('../store/index.js');
    useStore.setState({ afterRemove: 'next', searchQuery: '' });
    useStore.getState().setMessages([
      { id: 'm3', thread_id: '<1@x>', account_id: 'acct', folder: 'INBOX', is_read: true },
      { id: 'n1', thread_id: '<9@x>', account_id: 'acct', folder: 'INBOX', is_read: true },
    ]);
    useStore.getState().setSelectedMessage('m1');
    const deleteButton = document.querySelector('button[aria-label="message.delete"]');
    await click(deleteButton);
    assert.equal(useStore.getState().selectedMessageId, 'n1');
  });
});

describe('conversation pane on a phone', () => {
  // The reading pane's phone toolbar (#650): the tools in a More menu, every button a 44 px target.
  test('a card has the reading pane\'s phone toolbar, with 44 px touch targets', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    dom.window.innerWidth = 375;
    const mobileRoot = createRoot(container);
    try {
      await React.act(async () => {
        mobileRoot.render(React.createElement(ConversationPane, { threadId: '<1@x>', folder: 'INBOX', selectedMessageId: 'm1' }));
      });
      await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });
      const toolbar = container.querySelector('[data-message-id="m1"] [role="group"]');
      const buttons = [...toolbar.querySelectorAll('button')];
      assert.deepEqual(buttons.map(b => b.getAttribute('aria-label')),
        ['message.reply', 'message.replyOptions', 'message.forward', 'message.more', 'message.star']);
      for (const b of buttons) assert.equal(b.style.minHeight, '44px', `${b.getAttribute('aria-label')} is 44 px tall`);
      for (const b of buttons.filter(b => b.getAttribute('aria-label') !== 'message.replyOptions')) {
        assert.equal(b.style.width, '44px', `${b.getAttribute('aria-label')} is 44 px wide`);
        // Where a larger font size leaves the row too narrow, it gives way rather than push the
        // last buttons off screen.
        assert.equal(b.style.minWidth, '32px');
        assert.equal(b.style.flexShrink, '1');
      }
      // A wrapper says its minimum outright: its automatic one would count the button's 44 px.
      const moreButton = buttons.find(b => b.getAttribute('aria-label') === 'message.more');
      assert.equal(moreButton.parentElement.style.minWidth, '32px');
      assert.equal(buttons[0].parentElement.style.minWidth, '54px', 'the reply split, both halves');
      const threadBar = container.querySelector('[role="group"][aria-label="message.conversationActions"]');
      assert.deepEqual([...threadBar.querySelectorAll('button')].map(b => b.getAttribute('aria-label')), [
        'message.archive', 'contextMenu.moveToFolder', 'contextMenu.snooze.label',
        'contextMenu.markAsSpam', 'message.printConversation', 'message.delete',
      ]);
      const more = buttons.find(b => b.getAttribute('aria-label') === 'message.more');
      assert.equal(more.getAttribute('aria-expanded'), 'false');
      await React.act(async () => { more.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
      assert.equal(more.getAttribute('aria-expanded'), 'true');
      const items = [...toolbar.querySelectorAll('[role="menuitem"]')];
      assert.deepEqual(items.map(i => i.textContent),
        // The reading pane's phone order, the dark toggle too: an earlier test leaves the theme dark.
        ['contextMenu.markUnread', 'contextMenu.viewHeaders', 'message.print', 'message.showDark', 'message.downloadEml']);
      for (const i of items) assert.equal(i.style.minHeight, '44px');
      // The role="menu" keyboard contract.
      const key = async (k, el = document.activeElement) => {
        await React.act(async () => { el.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true })); });
      };
      const menuItems = () => [...toolbar.querySelectorAll('[role="menuitem"]')];
      const focused = () => menuItems().indexOf(document.activeElement);
      assert.equal(focused(), 0, 'opening focuses the first item');
      await key('ArrowDown');
      assert.equal(focused(), 1);
      await key('End');
      assert.equal(focused(), 4);
      await key('ArrowDown');
      assert.equal(focused(), 0, 'Arrow Down wraps');
      await key('ArrowUp');
      assert.equal(focused(), 4, 'Arrow Up wraps');
      await key('Home');
      assert.equal(focused(), 0);
      // Escape closes the menu and hands focus back to its button.
      await key('Escape');
      assert.equal(menuItems().length, 0);
      assert.equal(document.activeElement, more);
      const reopen = async () => {
        await React.act(async () => { more.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
        assert.equal(menuItems().length, 5);
      };
      // So does a click outside it.
      await reopen();
      const backdrop = toolbar.querySelector('[role="menu"]').previousElementSibling;
      await React.act(async () => { backdrop.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
      assert.equal(menuItems().length, 0);
      assert.equal(document.activeElement, more);
      // Tab closes it and leaves focus to move on.
      await reopen();
      await key('Tab');
      assert.equal(menuItems().length, 0);
      // Picking an item closes it, runs it and puts focus back on the button.
      await reopen();
      await React.act(async () => { menuItems()[3].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
      assert.equal(menuItems().length, 0);
      assert.equal(document.activeElement, more);
    } finally {
      await React.act(async () => mobileRoot.unmount());
      container.remove();
      dom.window.innerWidth = 1024;
    }
  });

  test('the thread actions sit below a back bar with safe-area padding', async () => {
    // jsdom does no layout, so "a phone" is stated the way useMobile reads it:
    // innerWidth. A root of its own, because the shared one never remounts, so its
    // isMobile would never be recomputed. The bar this asserts is the whole fix: on a
    // phone this pane is the entire screen with no header of its own, so the thread
    // actions sat under the status bar a standalone PWA draws its content behind, and
    // there was no way back to the list at all.
    const container = document.createElement('div');
    document.body.appendChild(container);
    dom.window.innerWidth = 375;
    const mobileRoot = createRoot(container);
    try {
      await React.act(async () => {
        mobileRoot.render(React.createElement(ConversationPane, { threadId: '<1@x>', folder: 'INBOX' }));
      });
      await React.act(async () => { await new Promise(r => setTimeout(r, 50)); });

      const back = [...container.querySelectorAll('button')]
        .find(b => b.textContent.includes('common.back'));
      assert.ok(back, 'the conversation can be left on a phone');
      assert.equal(
        back.parentElement.style.paddingTop, 'calc(var(--sat) + 10px)',
        'the bar clears the status bar drawn over a standalone PWA');
      const actionsRow = container.querySelector('button[aria-label="message.archive"]');
      assert.ok(actionsRow, 'the thread actions still render');
      assert.ok(
        back.parentElement.compareDocumentPosition(actionsRow) & Node.DOCUMENT_POSITION_FOLLOWING,
        'and they sit below the bar, not under the status bar');
    } finally {
      await React.act(async () => mobileRoot.unmount());
      container.remove();
      dom.window.innerWidth = 1024;
    }
  });
});

// One email delivered to two of the reader's accounts (#476). The pane keeps showing both
// copies, but what it does to the conversation, and the card it opens, belong to the account
// of the row it was opened from. Mounted through ReadingPane, which is what decides that.
describe('a conversation another account also received', () => {
  // acct-b's copy of m3: same Message-ID and Date, listed after m3 as the thread route breaks
  // the tie (date, account_id, id), so it is the newest message on screen.
  const B3 = { ...THREAD[2], id: 'b3', account_id: 'acct-b', thread_id: '<1@x>' };
  const ROW = { ...THREAD[2], thread_id: '<1@x>', message_count: 2, unread_count: 1 };
  // The list's cache of the row's conversation once the reader has expanded it.
  const EXPANDED = { '<1@x>': [...THREAD.map(m => ({ ...m, thread_id: '<1@x>' })), B3] };
  // A link can open a message whose account the thread route does not cover (a disabled
  // account), so the pane shows only other accounts' copies of its conversation.
  const ORPHAN = { ...B3, id: 'c3', account_id: 'acct-c' };
  const requests = [];
  // The thread route serves [...THREAD, B3] unless a test serves a thread id of its own, and
  // answers only once a promise a test holds there resolves. It marks every message is_draft.
  const served = {};
  const held = {};
  let realFetch;
  before(async () => {
    // 'delete opens the next conversation in the list' leaves its delete inside the undo window.
    // Committed during these tests, it would re-read the thread through the stub below and add its
    // ids to their requests, so whatever is still pending is taken back first.
    await React.act(async () => { useStore.getState().notifications.forEach(n => n.onUndo?.()); });
    realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      requests.push({ url: u, body: opts.body ? JSON.parse(opts.body) : null });
      if (u.includes('/mail/thread?')) {
        const id = new URLSearchParams(u.split('?')[1]).get('id');
        if (held[id]) await held[id];
        return { ok: true, status: 200, json: async () => ({ messages: (served[id] || [...THREAD, B3]).map(m => ({ is_draft: false, ...m })) }) };
      }
      if (/\/accounts\/[^/]+\/folders/.test(u)) return { ok: true, status: 200, json: async () => [{ path: 'INBOX', name: 'INBOX' }, { path: 'Projects', name: 'Projects' }] };
      return realFetch(url, opts);
    };
  });
  after(() => { globalThis.fetch = realFetch; });

  const wait = ms => React.act(async () => { await new Promise(r => setTimeout(r, ms)); });
  const click = async el => {
    await React.act(async () => { el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await wait(50);
  };
  // Clicks an action and runs out its undo window on a mocked clock. These tests are about which
  // copies an action takes, not when, and waiting out the real window in each of them made this
  // one of the slowest files in the suite.
  const commitWindow = async el => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      await React.act(async () => { el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
      await React.act(async () => { mock.timers.tick(4600); await new Promise(r => setImmediate(r)); });
    } finally {
      // What the window left behind (the delete guards' expiry, a recent-folder save) runs now.
      // A module still holding a mocked timer would clear an unrelated one in a later window. A
      // minute rather than runAll(), which ticks only to the last timer in its queue, not the latest.
      await React.act(async () => { mock.timers.tick(60_000); await new Promise(r => setImmediate(r)); });
      mock.timers.reset();
    }
  };
  const open = async ({ selectedAccountId = 'acct', selected = ROW, threadMessages = {}, rows = [ROW], folder = 'INBOX' } = {}) => {
    requests.length = 0;
    await React.act(async () => {
      useStore.setState({
        conversationMode: 'pane', selectedAccountId, selectedFolder: folder, searchQuery: '',
        searchResults: [], messages: rows, threadMessages, selectedMessageId: selected.id,
        markReadBehavior: 'immediate', recentFolders: [], notifications: [],
      });
      root.render(React.createElement(ReadingPane, { key: `${selectedAccountId}-${selected.id}-${Math.random()}` }));
    });
    await wait(50);
  };
  // Every request to the endpoint, so ids sent in a second request are not missed.
  const sentIds = pattern => requests.filter(r => pattern.test(r.url)).flatMap(r => r.body?.ids || []).sort();
  const threadFetches = () => requests.filter(r => r.url.includes('/mail/thread?'));
  const button = label => document.querySelector(`button[aria-label="${label}"]`);
  const openIds = () => [...openCards()].map(c => c.closest('[data-message-id]')?.dataset.messageId).sort();
  const cardIds = () => [...document.querySelectorAll('[data-message-id]')].map(c => c.dataset.messageId).sort();
  // A boolean, not the element: a failing assertion on a jsdom node makes assert diff the whole
  // document, which runs the test out of memory instead of reporting the failure.
  const pickerOpen = () => Boolean(document.querySelector('input[placeholder="contextMenu.folders.search"]'));
  const textShown = text => [...document.querySelectorAll('span, div')].some(el => el.textContent === text);
  const menuEntry = name => [...document.querySelectorAll('span, div')].filter(el => el.textContent === name).at(-1);
  // The titles of the notices on screen; the i18n stub renders each as its key.
  const notices = () => useStore.getState().notifications.map(n => n.title);

  // A conversation row stands for its newest message: a reply that arrives gives the row a new id,
  // and the conversation the reader had open used to close under them.
  test('a reply that arrives keeps the conversation open, and comes in closed and unread', async () => {
    await open();
    assert.deepEqual(openIds(), ['m3']);
    const M4 = { ...THREAD[2], id: 'm4', message_id: '<4@x>', thread_id: '<1@x>', date: '2026-01-04T10:00:00Z', is_read: false, snippet: 'arrived while open' };
    served['<1@x>'] = [...THREAD, B3, M4];
    requests.length = 0;
    try {
      await React.act(async () => {
        useStore.setState({ messages: [{ ...ROW, id: 'm4', date: M4.date, message_count: 3, unread_count: 1 }] });
      });
      await wait(50);
      assert.ok(cardIds().includes('m4'), 'the reply is in the open conversation');
      assert.deepEqual(openIds(), ['m3'], 'the card the reader had open stays open, the reply stays closed');
      assert.ok(!sentIds(/bulk-read/).includes('m4'), 'and the reply is not marked read');
    } finally {
      delete served['<1@x>'];
    }
  });

  test('mailflow:thread_refresh silently refreshes the open conversation in place for matching accounts', async () => {
    await open();
    await click(document.querySelector('[data-message-id="m1"] > button[aria-expanded]'));
    assert.deepEqual(openIds(), ['m1', 'm3']);
    const SENT_EXT = { ...THREAD[1], id: 'm5', message_id: '<5@x>', thread_id: '<1@x>', date: '2026-01-05T10:00:00Z', is_read: true, snippet: 'external sent reply' };
    served['<1@x>'] = [...THREAD, B3, SENT_EXT];
    requests.length = 0;
    try {
      await React.act(async () => {
        window.dispatchEvent(new dom.window.CustomEvent('mailflow:thread_refresh', { detail: { accountId: 'other-account' } }));
      });
      await wait(50);
      assert.equal(threadFetches().length, 0, 'ignores thread_refresh for a different account');

      await React.act(async () => {
        window.dispatchEvent(new dom.window.CustomEvent('mailflow:thread_refresh', { detail: { accountId: 'acct' } }));
      });
      await wait(50);
      assert.equal(threadFetches().length, 1, 'refetches open thread for matching account');
      assert.ok(cardIds().includes('m5'), 'external sent reply appears in open conversation');
      assert.deepEqual(openIds(), ['m1', 'm3'], 'preserves existing open/collapsed card state');
    } finally {
      delete served['<1@x>'];
    }
  });

  test('a reply sent from here opens and scrolls into view once its Sent copy lands', async () => {
    await open();
    const SENT = { ...THREAD[1], id: 'm6', message_id: '<6@x>', thread_id: '<1@x>', date: '2026-01-06T10:00:00Z', snippet: 'sent just now' };
    const scrolled = [];
    const realScroll = dom.window.HTMLElement.prototype.scrollIntoView;
    dom.window.HTMLElement.prototype.scrollIntoView = function () { scrolled.push(this.dataset.messageId); };
    try {
      // Delivered, but its Sent copy is not in yet: it opens on whichever later refresh brings it.
      await React.act(async () => {
        window.dispatchEvent(new dom.window.CustomEvent('mailflow:thread_refresh', { detail: { accountId: 'acct', sentMessageId: '<6@x>' } }));
      });
      await wait(50);
      assert.ok(!cardIds().includes('m6'));
      served['<1@x>'] = [...THREAD, B3, SENT];
      await React.act(async () => {
        window.dispatchEvent(new dom.window.CustomEvent('mailflow:thread_refresh', { detail: { accountId: 'acct' } }));
      });
      await wait(50);
      assert.deepEqual(openIds(), ['m3', 'm6'], 'the sent reply opens beside the card that was open');
      assert.ok(scrolled.includes('m6'), 'and is scrolled into view');
    } finally {
      dom.window.HTMLElement.prototype.scrollIntoView = realScroll;
      delete served['<1@x>'];
    }
  });

  test('opening it marks the row account\'s copy read, not the other account\'s', async () => {
    await open();
    const read = requests.filter(r => r.url.includes('/bulk-read')).flatMap(r => r.body.ids);
    assert.ok(read.includes('m3'), 'the row\'s own copy is marked read');
    assert.ok(!read.includes('b3'), 'the other account\'s copy is left unread');
  });

  test('Delete sends only the row account\'s copies', async () => {
    await open();
    await commitWindow(button('message.delete'));
    assert.deepEqual(sentIds(/bulk-delete/), ['m1', 'm2', 'm3']);
  });

  test('picking the other account\'s copy under the row still acts on the row\'s account', async () => {
    // The list expands the row with both copies, which look the same there and in the cards,
    // so which of the two the reader clicked must not decide whose mail is deleted.
    await open({ selected: B3, threadMessages: EXPANDED });
    await commitWindow(button('message.delete'));
    assert.deepEqual(sentIds(/bulk-delete/), ['m1', 'm2', 'm3']);
  });

  // acct's row of a conversation with a draft saved in each account, and a second one in acct-b's,
  // opened on the message picked under the row.
  const DRAFTED = [
    { ...THREAD[0], id: 'a50', message_id: '<50@x>', thread_id: '<50@x>' },
    { ...THREAD[2], id: 'a51', message_id: '<51@x>', thread_id: '<50@x>' },
    { ...THREAD[2], id: 'b51', account_id: 'acct-b', message_id: '<51@x>', thread_id: '<50@x>' },
    { ...THREAD[1], id: 'ad', folder: 'Drafts', message_id: '<52@x>', thread_id: '<50@x>', date: '2026-01-04T10:00:00Z', is_draft: true },
    { ...THREAD[1], id: 'bd', account_id: 'acct-b', folder: 'Drafts', message_id: '<53@x>', thread_id: '<50@x>', date: '2026-01-05T10:00:00Z', is_draft: true },
    { ...THREAD[1], id: 'bd2', account_id: 'acct-b', folder: 'Drafts', message_id: '<54@x>', thread_id: '<50@x>', date: '2026-01-06T10:00:00Z', is_draft: true },
  ];
  const openDrafted = id => {
    served['<50@x>'] = DRAFTED;
    return open({
      selected: DRAFTED.find(m => m.id === id),
      rows: [{ ...DRAFTED[1], message_count: 3, unread_count: 1 }],
      threadMessages: { '<50@x>': DRAFTED },
    });
  };

  test('Delete with the other account\'s draft picked under the row deletes that draft alone', async () => {
    // The reader opened acct-b's draft under acct's row and asked to delete it, the one message
    // outside acct that the pane takes. A deleted draft is expunged, so it goes alone: neither
    // acct-b's other draft nor acct's, which taking the conversation's drafts (keepDraftsApart)
    // would expunge with it.
    await openDrafted('bd');
    await commitWindow(button('message.delete'));
    assert.deepEqual(sentIds(/bulk-delete/), ['bd']);
    assert.deepEqual(notices(), ['messageList.deleted.conversationTitle'], 'with no notice that nothing was taken');
    await openDrafted('ad');
    await commitWindow(button('message.delete'));
    assert.deepEqual(sentIds(/bulk-delete/), ['ad'], 'acct\'s own draft picked takes acct\'s drafts, none of acct-b\'s');
  });

  test('Archive and Move with the other account\'s draft picked under the row take nothing and say so', async () => {
    // acct-b's draft stands for none of acct's mail, and acct's drafts were not picked. acct has
    // mail here, so the notice names the draft; and Move says so before a folder is picked.
    await openDrafted('bd');
    await commitWindow(button('message.archive'));
    await click(button('contextMenu.moveToFolder'));
    assert.equal(pickerOpen(), false, 'no move picker opens');
    assert.ok(!requests.some(r => /\/accounts\/[^/]+\/folders/.test(r.url)), 'no account\'s folders are listed');
    assert.ok(!requests.some(r => /bulk-archive|bulk-move/.test(r.url)), 'nothing is archived or moved');
    assert.equal(useStore.getState().selectedMessageId, 'bd', 'the pane stays on the draft');
    assert.deepEqual(notices(), ['message.moved.otherAccountDraft', 'message.archived.otherAccountDraft']);
  });

  test('picking the other account\'s copy under the row opens that copy alone', async () => {
    // Opening the row's own copy beside it marked that copy read, while the list row, whose
    // unread count follows the list's own mark-read and not a card's, stayed bold. acct-b's copy of
    // the first message, so the card that opens is not the newest one anyway.
    const B1 = { ...THREAD[0], id: 'b1', account_id: 'acct-b', thread_id: '<1@x>' };
    served['<1@x>'] = [...THREAD, B1, B3];
    try {
      await open({ selected: B1, threadMessages: { '<1@x>': [...EXPANDED['<1@x>'], B1] } });
      assert.deepEqual(openIds(), ['b1']);
      const read = requests.filter(r => r.url.includes('/bulk-read')).flatMap(r => r.body.ids);
      assert.ok(!read.includes('m3') && !read.includes('b3'), 'the newest copies are left as they were');
    } finally {
      delete served['<1@x>'];
    }
  });

  test('with the pane kept from one conversation to the next, the other account\'s copy picked under the next row opens alone', async () => {
    // ReadingPane keeps the same pane when the reader moves on, so the pick read when the next
    // conversation lands has to be the current one, not the one the pane was first opened on.
    const TWO = [
      { ...THREAD[0], id: 'y1', message_id: '<60@x>', thread_id: '<60@x>', subject: 'Two', is_read: false },
      { ...THREAD[0], id: 'yb1', account_id: 'acct-b', message_id: '<60@x>', thread_id: '<60@x>', subject: 'Two', is_read: false },
      { ...THREAD[2], id: 'y2', message_id: '<61@x>', thread_id: '<60@x>', subject: 'Re: Two' },
    ];
    served['<60@x>'] = TWO;
    await open({ rows: [ROW, { ...TWO[2], message_count: 2, unread_count: 2 }], threadMessages: { '<60@x>': TWO } });
    requests.length = 0;
    await React.act(async () => { useStore.setState({ selectedMessageId: 'yb1' }); });
    await wait(50);
    assert.deepEqual(openIds(), ['yb1']);
    const read = requests.filter(r => r.url.includes('/bulk-read')).flatMap(r => r.body.ids);
    assert.deepEqual(read, ['yb1'], 'acct\'s newest copy is left unread');
  });

  test('picking another message of the conversation neither fetches it again nor closes what the reader opened', async () => {
    // Which message was picked decides the card that opens when the conversation arrives, but a
    // pick within it is not a reason to fetch it again.
    await open({ threadMessages: EXPANDED });
    await click(document.querySelector('[data-message-id="m1"] > button[aria-expanded]'));
    assert.deepEqual(openIds(), ['m1', 'm3'], 'the reader opened m1 beside m3');
    const fetched = threadFetches().length;
    await React.act(async () => { useStore.setState({ selectedMessageId: 'm2' }); });
    await wait(50);
    assert.equal(threadFetches().length, fetched, 'the conversation is not fetched again');
    assert.deepEqual(openIds(), ['m1', 'm2', 'm3'], 'the cards the reader opened stay open');
  });

  test('Archive with the other account\'s copy picked under the row archives the row account\'s copies', async () => {
    // Archive took one account's copies already, but the account of the copy picked: here acct-b's,
    // whose copy sits in an INBOX too.
    await open({ selected: B3, threadMessages: EXPANDED });
    await commitWindow(button('message.archive'));
    assert.deepEqual(sentIds(/bulk-archive/), ['m1', 'm3']);
  });

  test('Archive from a label whose copy the thread does not list takes none of the other account\'s copies', async () => {
    // The thread route keeps one copy per account and Message-ID, the INBOX one first, so a label
    // folder's row is not in the conversation. Taken from the selected message, the account was
    // then none, and Archive fell back to the newest message on screen: acct-b's copy. The fallback
    // now keeps to the row's account; that it still lands outside the label is a folder question,
    // not pinned here.
    const LABELLED = { ...ROW, id: 'w3', folder: 'Work' };
    await open({ selected: LABELLED, rows: [LABELLED], folder: 'Work' });
    await commitWindow(button('message.archive'));
    const archived = sentIds(/bulk-archive/);
    assert.ok(archived.length > 0, 'something is archived');
    assert.ok(!archived.includes('b3'), 'and none of it is acct-b\'s');
  });

  test('the next conversation opens only once an action has taken something', async () => {
    // #572 opens the row after this one when the conversation leaves the list. An action that takes
    // nothing leaves it there, so nothing opens in its place, and says so; one that takes the row
    // account's copies opens the next row, whichever copy the reader picked, and shows only its
    // undo toast.
    await React.act(async () => { useStore.setState({ afterRemove: 'next' }); });
    const NEXT = { ...ROW, id: 'n1', message_id: '<40@x>', thread_id: '<40@x>' };
    // In acct's Sent view the row's copies are the reader's own, which Spam spares.
    served['<41@x>'] = [
      { ...THREAD[1], id: 's41', folder: 'Sent', message_id: '<41@x>', thread_id: '<41@x>' },
      { ...THREAD[1], id: 's42', folder: 'Sent', message_id: '<42@x>', thread_id: '<41@x>', date: '2026-01-04T10:00:00Z' },
      { ...THREAD[2], id: 'b43', account_id: 'acct-b', message_id: '<43@x>', thread_id: '<41@x>', date: '2026-01-05T10:00:00Z' },
    ];
    const sentRow = { ...served['<41@x>'][1], message_count: 2, unread_count: 0 };

    await open({ selected: sentRow, rows: [sentRow, NEXT], folder: 'Sent' });
    await commitWindow(button('contextMenu.markAsSpam'));
    assert.equal(useStore.getState().selectedMessageId, sentRow.id, 'Spam with only the reader\'s own mail opens nothing');
    assert.deepEqual(notices(), ['spam.nothingFromAccount']);

    await open({ selected: ORPHAN, threadMessages: { '__dl_c3': [ORPHAN] }, rows: [ROW, NEXT] });
    await commitWindow(button('message.delete'));
    assert.equal(useStore.getState().selectedMessageId, ORPHAN.id, 'nor Delete with none of the account\'s copies');
    assert.deepEqual(notices(), ['messageList.deleted.nothingFromAccount']);

    await open({ selected: B3, threadMessages: EXPANDED, rows: [ROW, NEXT] });
    await commitWindow(button('message.delete'));
    assert.equal(useStore.getState().selectedMessageId, NEXT.id, 'Delete of the row account\'s copies opens the next row');
    assert.deepEqual(sentIds(/bulk-delete/), ['m1', 'm2', 'm3']);
    assert.deepEqual(notices(), ['messageList.deleted.conversationTitle'], 'its undo toast is the only notice');
  });

  test('Move lists the row account\'s folders and moves only its copies', async () => {
    await open();
    await click(button('contextMenu.moveToFolder'));
    assert.ok(requests.some(r => r.url.includes('/accounts/acct/folders')), 'the picker lists the row account\'s folders');
    assert.ok(!requests.some(r => r.url.includes('/accounts/acct-b/folders')), 'not the other account\'s');
    await commitWindow(menuEntry('Projects'));
    assert.deepEqual(sentIds(/bulk-move/), ['m1', 'm2', 'm3']);
  });

  test('Move in the unified inbox still sends every unified account\'s copies', async () => {
    // A unified row stands for every unified account's copies, and the server moves each copy
    // where its own account has that folder.
    await open({ selectedAccountId: null });
    await click(button('contextMenu.moveToFolder'));
    await commitWindow(menuEntry('Projects'));
    assert.deepEqual(sentIds(/bulk-move/), ['b3', 'm1', 'm2', 'm3']);
  });

  test('the snooze picker hands the row account\'s copy to the menu behind it', async (t) => {
    // Its Back row leads to the full menu, whose plugin items (GTD classify) act on the copy the
    // picker opened on. b3 is the newest message on screen, but it is acct-b's.
    const handed = [];
    registerCollector('context-menu-actions', { pluginId: 'probe-476', build: ctx => { handed.push(ctx.message.id); return []; } });
    const enabledPlugins = useStore.getState().enabledPlugins;
    // Inside act: the picker is still open, and the store change re-renders it.
    t.after(() => React.act(async () => { useStore.setState({ enabledPlugins }); }));
    await open();
    await React.act(async () => { useStore.setState({ enabledPlugins: ['probe-476'] }); });
    await click(button('contextMenu.snooze.label'));
    assert.ok(textShown('contextMenu.snooze.threeHours'), 'the snooze picker is open');
    assert.deepEqual([...new Set(handed)], ['m3']);
  });

  // Until the next conversation lands, the previous one's cards and buttons stay on screen, so the
  // picker has to close at the switch itself, not only once the next conversation arrives.
  test('an open picker closes when the reader moves to another conversation', async () => {
    const OTHER = { ...ROW, id: 'x1', message_id: '<9@x>', thread_id: '<9@x>' };
    await open({ rows: [ROW, OTHER] });
    await click(button('contextMenu.moveToFolder'));
    assert.ok(pickerOpen(), 'the picker is open');
    let land;
    held['<9@x>'] = new Promise(resolve => { land = resolve; });
    try {
      await React.act(async () => { useStore.setState({ selectedMessageId: OTHER.id }); });
      await wait(50);
      assert.equal(pickerOpen(), false, 'a pick cannot land on the next conversation');
    } finally {
      await React.act(async () => { land(); delete held['<9@x>']; });
      await wait(50);
    }
  });

  test('an open picker closes when the conversation is opened for another account', async () => {
    // A notification tap for acct-b's copy of the same conversation keeps the thread id.
    await open();
    await click(button('contextMenu.moveToFolder'));
    assert.ok(pickerOpen(), 'the picker is open');
    // Every other test fetches this conversation, so the hold ends whatever happens here.
    let land;
    held['<1@x>'] = new Promise(resolve => { land = resolve; });
    try {
      await React.act(async () => { useStore.setState({ threadMessages: { '__dl_b3': [B3] }, selectedMessageId: B3.id }); });
      await wait(50);
      assert.equal(pickerOpen(), false, 'acct\'s folders are not offered for acct-b\'s copies');
    } finally {
      await React.act(async () => { land(); delete held['<1@x>']; });
      await wait(50);
    }
  });

  test('a picker opened while the next conversation loads closes when that one lands', async () => {
    // The previous conversation's cards and buttons stay on screen until the next one arrives. A
    // picker opened on them kept that conversation's copy for its menu (the folders listed, GTD
    // classify) while its pick went to the conversation that had landed.
    const NEXT = [
      { ...THREAD[0], id: 'x1', message_id: '<20@x>', thread_id: '<20@x>', subject: 'Other' },
      { ...THREAD[2], id: 'x2', message_id: '<21@x>', thread_id: '<20@x>', subject: 'Re: Other' },
    ];
    served['<20@x>'] = NEXT;
    const OTHER = { ...NEXT[1], message_count: 2, unread_count: 0 };
    await open({ rows: [ROW, OTHER] });
    let land;
    held['<20@x>'] = new Promise(resolve => { land = resolve; });
    await React.act(async () => { useStore.setState({ selectedMessageId: OTHER.id }); });
    await wait(20);
    assert.deepEqual(cardIds(), ['b3', 'm1', 'm2', 'm3'], 'the previous conversation is still on screen');
    await click(button('contextMenu.snooze.label'));
    assert.ok(textShown('contextMenu.snooze.threeHours'), 'a picker opens on it');
    await React.act(async () => { land(); delete held['<20@x>']; });
    await wait(50);
    assert.deepEqual(cardIds(), ['x1', 'x2'], 'the next conversation landed');
    assert.equal(textShown('contextMenu.snooze.threeHours'), false, 'and the picker opened on the previous one is gone');
  });

  test('a message opened from a notification in another account\'s view acts on its own account\'s copies', async () => {
    // MailApp parks a deep-linked message in threadMessages without changing the selected
    // account, so the opened message, not the sidebar, says which account the action is for.
    await open({ selected: B3, threadMessages: { '__dl_b3': [B3] } });
    await commitWindow(button('message.delete'));
    assert.deepEqual(sentIds(/bulk-delete/), ['b3']);
  });

  test('a notification tapped while the row\'s conversation is cached still acts on its own account', async () => {
    // Expanding the row cached the same copy under the thread id. The tap, not the cache, says
    // which copy the reader opened; picking it from the list later ends that (MessageList).
    await open({ selected: B3, threadMessages: { ...EXPANDED, '__dl_b3': [B3] } });
    await commitWindow(button('message.delete'));
    assert.deepEqual(sentIds(/bulk-delete/), ['b3']);
  });

  test('the reply draft button over a message opened from a notification leaves it parked', async () => {
    // ReadingPane shows the button on the message it has open, here acct's own message, which the
    // inbox's reply draft lookup covers. Picking that message again is not a pick from the list:
    // unparked, a message that no row holds would leave the pane.
    const M1 = { ...THREAD[0], thread_id: '<1@x>' };
    await open({ selected: M1, threadMessages: { '__dl_m1': [M1] }, rows: [] });
    await React.act(async () => { useStore.setState({ replyDrafts: { m1: { exists: true } } }); });
    const draftButton = button('messageList.openReplyDraft');
    assert.ok(draftButton, 'the reading pane offers the reply draft');
    await click(draftButton);
    assert.ok(useStore.getState().threadMessages.__dl_m1, 'the message stays parked');
    assert.deepEqual(cardIds(), ['b3', 'm1', 'm2', 'm3'], 'and its conversation stays on screen');
    await React.act(async () => { useStore.setState({ replyDrafts: {} }); });
  });

  test('a row of the other account in this account\'s list acts for its own account', async () => {
    // Undoing an action on a message opened from a notification, here acct-b's copy, adds it to
    // the list: restoreMessages adds every message the action took that the list lacks. Picked
    // there it is a row of acct-b's, which the list's actions on it act for, and so do the pane's.
    await open({ selected: B3, rows: [ROW, B3] });
    await commitWindow(button('message.delete'));
    assert.deepEqual(sentIds(/bulk-delete/), ['b3']);
    assert.deepEqual(useStore.getState().messages.map(m => m.id), [ROW.id], 'acct\'s row stays listed');
  });

  test('acting for a notification\'s copy leaves the row of the view\'s account listed, and opens nothing in its place', async () => {
    // The row shares the conversation's thread id with acct-b's copy, but what the action takes is
    // acct-b's, so the row stays. Opening the row after it (#572) moved the reader past a row still
    // there, and through the list's row opener marked that next conversation read.
    await React.act(async () => { useStore.setState({ afterRemove: 'next' }); });
    const NEXT = { ...ROW, id: 'n1', message_id: '<40@x>', thread_id: '<40@x>' };
    for (const [title, endpoint] of [['message.archive', /bulk-archive/], ['message.delete', /bulk-delete/]]) {
      await open({ selected: B3, threadMessages: { '__dl_b3': [B3] }, rows: [ROW, NEXT] });
      await commitWindow(button(title));
      assert.deepEqual(sentIds(endpoint), ['b3'], `${title} takes acct-b's copy`);
      assert.deepEqual(useStore.getState().messages.map(m => m.id), [ROW.id, NEXT.id], `${title} leaves acct's row listed`);
      assert.equal(useStore.getState().selectedMessageId, null, `${title} opens nothing in its place`);
    }
  });

  test('with no row of the conversation listed, an action that leaves the opened message there clears the pane', async () => {
    // Snooze takes only the newest inbox copy, so the older message opened from a notification is
    // not among what it takes, and there is no row to open the next one from.
    const M1 = { ...THREAD[0], thread_id: '<1@x>' };
    await open({ selected: M1, threadMessages: { '__dl_m1': [M1] }, rows: [] });
    await click(button('contextMenu.snooze.label'));
    await commitWindow(menuEntry('contextMenu.snooze.threeHours'));
    assert.ok(requests.some(r => /\/messages\/m3\/snooze$/.test(r.url)), 'acct\'s newest inbox copy is snoozed');
    assert.equal(useStore.getState().selectedMessageId, null, 'and the pane clears');
  });

  test('in the unified inbox a message opened from a notification acts like the row there', async () => {
    // Which copy the unified list shows as the row is the server's tie-break, invisible to the
    // reader, so the opened copy and the row act on the same thing: every unified account's copies.
    await open({ selectedAccountId: null, selected: B3, threadMessages: { '__dl_b3': [B3] }, rows: [] });
    assert.ok(threadFetches().every(r => /unified=true/.test(r.url)), 'the conversation is the unified inbox\'s');
    await commitWindow(button('message.delete'));
    assert.deepEqual(sentIds(/bulk-delete/), ['b3', 'm1', 'm2', 'm3']);
  });

  test('in the unified inbox a refresh that lists the opened message changes nothing in the pane', async () => {
    // A push tap opens its message before the first list load, which then brings it in as the
    // unified row. The pane must not refetch, close the cards the reader opened, or change what
    // its buttons act on.
    await open({ selectedAccountId: null, selected: B3, threadMessages: { '__dl_b3': [B3] }, rows: [] });
    await click(document.querySelector('[data-message-id="m1"] > button[aria-expanded]'));
    assert.deepEqual(openIds(), ['b3', 'm1']);
    const fetched = threadFetches().length;
    await React.act(async () => { useStore.setState({ messages: [{ ...B3, message_count: 2, unread_count: 0 }] }); });
    await wait(50);
    assert.equal(threadFetches().length, fetched, 'the conversation is not fetched again');
    assert.deepEqual(openIds(), ['b3', 'm1'], 'the cards the reader opened stay open');
    await commitWindow(button('message.delete'));
    assert.deepEqual(sentIds(/bulk-delete/), ['b3', 'm1', 'm2', 'm3']);
  });

  test('Move and Snooze open nothing when the conversation holds none of that account\'s copies', async () => {
    // Moving or snoozing the copies on screen would act on other accounts' mail.
    await open({ selected: ORPHAN, threadMessages: { '__dl_c3': [ORPHAN] } });
    await click(button('contextMenu.moveToFolder'));
    assert.ok(!requests.some(r => /\/accounts\/[^/]+\/folders/.test(r.url)), 'no account\'s folders are listed');
    assert.equal(pickerOpen(), false, 'no move picker opens');
    await click(button('contextMenu.snooze.label'));
    assert.equal(textShown('contextMenu.snooze.threeHours'), false, 'no snooze picker opens');
    assert.ok(button('message.delete'), 'the pane is still there');
    assert.deepEqual(notices(), ['message.snoozed.nothingFromAccount', 'message.moved.nothingFromAccount'], 'each says why, newest first');
  });

  test('Archive, Delete and Spam leave the pane open and say why when it holds none of that account\'s copies', async () => {
    // Nothing on screen is that account's, so there is nothing to act on. Clearing the pane as
    // if the action had worked would hide that, and so would a refusal the reader cannot see.
    for (const [title, notice] of [
      ['message.archive', 'message.archived.nothingFromAccount'],
      ['message.delete', 'messageList.deleted.nothingFromAccount'],
      ['contextMenu.markAsSpam', 'spam.nothingFromAccount'],
    ]) {
      await open({ selected: ORPHAN, threadMessages: { '__dl_c3': [ORPHAN] } });
      await commitWindow(button(title));
      assert.equal(useStore.getState().selectedMessageId, 'c3', `${title} does not close the pane as if it had worked`);
      assert.ok(button(title), `${title} leaves the conversation on screen`);
      assert.ok(!requests.some(r => /bulk-archive|bulk-delete|\/messages\/[^/]+\/spam/.test(r.url)), `${title} sends nothing`);
      assert.deepEqual(notices(), [notice], `${title} says why`);
    }
  });

  // The account has copies on screen, but none the action takes. Unscoped, the action took
  // acct-b's copy instead; scoped, it takes nothing, which must not look like success either.
  test('Snooze with none of the account\'s copies in its inbox leaves the pane open and says why', async () => {
    // In acct's Archive view the row's copies are filed, and Snooze takes only an inbox copy.
    const FILED = [
      { ...THREAD[0], id: 'a6o', folder: 'Archive', message_id: '<6@x>', thread_id: '<6@x>' },
      { ...THREAD[2], id: 'a6n', folder: 'Archive', message_id: '<7@x>', thread_id: '<6@x>' },
      { ...THREAD[2], id: 'b6n', account_id: 'acct-b', message_id: '<7@x>', thread_id: '<6@x>' },
    ];
    served['<6@x>'] = FILED;
    const row = { ...FILED[1], message_count: 2, unread_count: 0 };
    await open({ selected: row, rows: [row], folder: 'Archive' });
    await click(button('contextMenu.snooze.label'));
    await commitWindow(menuEntry('contextMenu.snooze.threeHours'));
    assert.equal(useStore.getState().selectedMessageId, 'a6n', 'the pane is not closed as if the snooze had worked');
    assert.ok(button('message.delete'), 'the conversation stays on screen');
    assert.ok(!requests.some(r => /\/snooze$/.test(r.url)), 'nothing is snoozed');
    assert.deepEqual(notices(), ['message.snoozed.nothingFromAccount'], 'the reader is told why');
  });

  test('Spam with only the reader\'s own mail in the account leaves the pane open and says why', async () => {
    // In acct's Sent view the row's copies are the reader's own, which Spam spares.
    const OWN = [
      { ...THREAD[1], id: 's1', folder: 'Sent', message_id: '<11@x>', thread_id: '<11@x>' },
      { ...THREAD[1], id: 's2', folder: 'Sent', message_id: '<12@x>', thread_id: '<11@x>', date: '2026-01-04T10:00:00Z' },
      { ...THREAD[2], id: 'b13', account_id: 'acct-b', message_id: '<13@x>', thread_id: '<11@x>', date: '2026-01-05T10:00:00Z' },
    ];
    served['<11@x>'] = OWN;
    const row = { ...OWN[1], message_count: 2, unread_count: 0 };
    await open({ selected: row, rows: [row], folder: 'Sent' });
    await commitWindow(button('contextMenu.markAsSpam'));
    assert.equal(useStore.getState().selectedMessageId, 's2', 'the pane is not closed as if the report had worked');
    assert.ok(button('message.delete'), 'the conversation stays on screen');
    assert.ok(!requests.some(r => /\/spam$/.test(r.url)), 'nothing is reported');
    assert.deepEqual(notices(), ['spam.nothingFromAccount'], 'the reader is told why');
  });

  // The unified inbox has no single account to name, and there only Spam and Snooze can come up
  // empty: Archive, Delete and Move always take something there.
  test('in the unified inbox Spam and Snooze that find nothing say so without naming an account', async () => {
    // Notes the reader sent themselves: in the inbox, but from their own address, which Spam spares.
    const NOTES = [
      { ...THREAD[1], id: 'u1', folder: 'INBOX', account_email: 'me@x.z', message_id: '<80@x>', thread_id: '<80@x>' },
      { ...THREAD[1], id: 'u2', folder: 'INBOX', account_email: 'me@x.z', message_id: '<81@x>', thread_id: '<80@x>', date: '2026-01-04T10:00:00Z' },
    ];
    served['<80@x>'] = NOTES;
    const row = { ...NOTES[1], message_count: 2, unread_count: 0 };
    await open({ selectedAccountId: null, selected: row, rows: [row] });
    await commitWindow(button('contextMenu.markAsSpam'));
    assert.ok(!requests.some(r => /\/spam$/.test(r.url)), 'nothing is reported');
    assert.equal(useStore.getState().selectedMessageId, 'u2', 'the pane stays open');
    assert.deepEqual(notices(), ['spam.nothingInConversation'], 'Spam says why');

    // Opened from the GTD sidebar with the unified inbox selected: every copy is filed.
    const FILED = [
      { ...THREAD[0], id: 'f1', folder: 'Archive', message_id: '<82@x>', thread_id: '<82@x>' },
      { ...THREAD[2], id: 'f2', folder: 'Archive', message_id: '<83@x>', thread_id: '<82@x>' },
      { ...THREAD[2], id: 'fb2', account_id: 'acct-b', folder: 'Archive', message_id: '<83@x>', thread_id: '<82@x>' },
    ];
    served['<82@x>'] = FILED;
    await open({ selectedAccountId: null, selected: FILED[1], threadMessages: { '__dl_f2': [FILED[1]] }, rows: [] });
    await click(button('contextMenu.snooze.label'));
    await commitWindow(menuEntry('contextMenu.snooze.threeHours'));
    assert.ok(!requests.some(r => /\/snooze$/.test(r.url)), 'nothing is snoozed');
    assert.equal(useStore.getState().selectedMessageId, 'f2', 'the pane stays open');
    assert.deepEqual(notices(), ['message.snoozed.nothingInConversation'], 'Snooze says why');
  });

  test('in the unified inbox the conversation still acts on every account\'s copies', async () => {
    await open({ selectedAccountId: null });
    await commitWindow(button('message.delete'));
    assert.deepEqual(sentIds(/bulk-delete/), ['b3', 'm1', 'm2', 'm3']);
  });

  test('ReadingPane opens search hits in ConversationPane when threadedSearch is on, and MessagePane when off', async () => {
    const searchRow = { ...ROW, id: 's-hit', thread_id: '<1@x>', message_count: 2 };
    for (const [threadedSearch, expectConversation] of [[true, true], [false, false]]) {
      requests.length = 0;
      await React.act(async () => {
        useStore.setState({
          conversationMode: 'pane', threadedSearch, selectedAccountId: 'acct', selectedFolder: 'INBOX',
          searchQuery: 'Welcome', searchResults: [searchRow], messages: [], threadMessages: {},
          selectedMessageId: searchRow.id, notifications: [],
        });
        root.render(React.createElement(ReadingPane, { key: `search-${threadedSearch}` }));
      });
      await wait(50);
      assert.equal(Boolean(document.querySelector('[role="group"][aria-label="message.conversationActions"]')), expectConversation, `threadedSearch=${threadedSearch}`);
      assert.equal(threadFetches().length > 0, expectConversation, `thread fetched when threadedSearch=${threadedSearch}`);
    }
  });

  test('a GTD row whose copy is gone opens none of another account\'s mail in its account\'s view', async (t) => {
    // The click recovers through the row's thread, which now holds only acct-b's copy. Parked, that
    // copy would have the pane act for acct-b from acct's row. The unified inbox still opens it.
    t.mock.method(console, 'warn', () => {});
    t.mock.method(api, 'getMessage', async () => { throw Object.assign(new Error('Not found'), { status: 404 }); });
    served['<30@x>'] = [{ ...B3, id: 'b30', message_id: '<30@x>', thread_id: '<30@x>' }];
    const row = { id: 'a30', account_id: 'acct', message_id: '<30@x>', thread_key: '<30@x>', is_read: true };
    const { scheduleGtdSectionsFetch } = useStore.getState();
    let triage;
    const Rail = () => { triage = useGtdTriage(); return null; };
    const railContainer = document.body.appendChild(document.createElement('div'));
    const rail = createRoot(railContainer);
    await React.act(async () => {
      useStore.setState({ scheduleGtdSectionsFetch: () => {} });
      rail.render(React.createElement(Rail));
    });
    t.after(() => React.act(async () => {
      rail.unmount();
      railContainer.remove();
      useStore.setState({ scheduleGtdSectionsFetch });
    }));
    for (const [selectedAccountId, selected] of [['acct', ROW.id], [null, 'b30']]) {
      await open({ selectedAccountId });
      await React.act(async () => { await triage.openRow(row); });
      await wait(50);
      assert.equal(useStore.getState().selectedMessageId, selected, `selected in ${selectedAccountId || 'the unified'} view`);
    }
  });

  test('Archive on a Sent-only thread in INBOX keeps the conversation open and shows the Sent-only notice', async () => {
    const SENT_ONLY = [
      { ...THREAD[1], id: 'so1', folder: 'Sent', message_id: '<so1@x>', thread_id: '<so1@x>' },
      { ...THREAD[1], id: 'so2', folder: 'Sent', message_id: '<so2@x>', thread_id: '<so1@x>', date: '2026-01-04T10:00:00Z' },
    ];
    served['<so1@x>'] = SENT_ONLY;
    const row = { ...SENT_ONLY[1], message_count: 2, unread_count: 0 };
    await open({ selected: row, rows: [row], folder: 'INBOX' });
    await commitWindow(button('message.archive'));
    assert.equal(useStore.getState().selectedMessageId, 'so2', 'the pane stays open');
    assert.ok(!requests.some(r => /bulk-archive/.test(r.url)), 'nothing is archived');
    assert.deepEqual(notices(), ['message.archived.sentOnlyNotice'], 'the reader is told why');
  });
});

test('GTD conversation header uses the displayed account on desktop and mobile', async () => {
  await import('../plugins/gtd/index.jsx');
  const { patchGtdMetadata, clearGtdMetadata } = await import('../plugins/gtd/metadataStore.js');
  const original = useStore.getState();
  const selected = { ...THREAD[0], id: 'header-selection', account_id: 'other' };
  try {
    for (const width of [1024, 375]) {
      dom.window.innerWidth = width;
      await React.act(async () => {
        useStore.setState({ enabledPlugins: ['gtd'], accounts: [{ id: 'acct', gtd_enabled: false }, { id: 'other', gtd_enabled: true }],
          messages: [selected], searchQuery: '', selectedMessageId: selected.id, selectedAccountId: 'acct' });
        patchGtdMetadata(selected, 'watch');
        root.render(React.createElement(ConversationPane, { key: width, threadId: 'header-thread', folder: 'Sent', selectedMessageId: selected.id }));
      });
      const chips = document.querySelectorAll('[aria-label="gtd.state.watch"]');
      assert.equal(chips.length, 1, `header shown once at ${width}`);
      assert.equal(Boolean(chips[0].closest('[role="group"]')), width > 375, `desktop puts it in the toolbar at ${width}`);
    }
    await React.act(async () => {
      useStore.setState({ messages: [], threadMessages: {}, selectedMessageId: null });
      root.render(React.createElement(ConversationPane, { threadId: 'header-thread', folder: 'Sent' }));
    });
    assert.equal(document.querySelector('[aria-label="gtd.state.watch"]'), null, 'local fallback cannot borrow selected metadata');
  } finally { dom.window.innerWidth = 1024; await React.act(async () => {
    clearGtdMetadata(); root.unmount();
    useStore.setState({ enabledPlugins: original.enabledPlugins, accounts: original.accounts,
      messages: original.messages, threadMessages: original.threadMessages,
      searchQuery: original.searchQuery, selectedMessageId: original.selectedMessageId, selectedAccountId: original.selectedAccountId });
    root = createRoot(document.getElementById('root'));
  }); }
});

describe('inline quick reply', () => {
  const wait = ms => React.act(async () => { await new Promise(r => setTimeout(r, ms)); });
  const click = async el => {
    await React.act(async () => { el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await wait(30);
  };
  const setTextarea = async (el, value) => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
    await React.act(async () => {
      setter.call(el, value);
      el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
  };

  const QUICK_THREAD = [
    {
      id: 'qm1',
      account_id: 'acct-qr',
      folder: 'INBOX',
      message_id: '<q1@x>',
      thread_id: '<q1@x>',
      subject: 'Project kickoff',
      from_email: 'alice@partner.example',
      from_name: 'Alice',
      to_addresses: [{ email: 'me@example.com', name: 'Me' }, { email: 'bob@partner.example', name: 'Bob' }],
      cc_addresses: [{ email: 'carol@partner.example', name: 'Carol' }],
      date: '2026-01-01T10:00:00Z',
      is_read: true,
      is_draft: false,
      snippet: 'first note',
    },
    {
      id: 'qm2',
      account_id: 'acct-qr',
      folder: 'INBOX',
      message_id: '<q2@x>',
      in_reply_to: '<q1@x>',
      thread_id: '<q1@x>',
      subject: 'Re: Project kickoff',
      from_email: 'dave@partner.example',
      from_name: 'Dave',
      to_addresses: [{ email: 'me@example.com', name: 'Me' }, { email: 'eve@partner.example', name: 'Eve' }],
      cc_addresses: [{ email: 'frank@partner.example', name: 'Frank' }],
      date: '2026-01-02T10:00:00Z',
      is_read: true,
      is_draft: false,
      snippet: 'latest follow-up',
    },
  ];

  test('renders docked quick reply when inlineQuickReply is enabled and hides it when disabled', async (t) => {
    const saved = useStore.getState();
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      if (String(url).includes('/mail/thread?')) {
        return { ok: true, status: 200, json: async () => ({ messages: QUICK_THREAD }) };
      }
      return realFetch(url, opts);
    };
    t.after(async () => {
      globalThis.fetch = realFetch;
      await React.act(async () => {
        useStore.setState({
          accounts: saved.accounts,
          folders: saved.folders,
          inlineQuickReply: saved.inlineQuickReply,
          replyDefault: saved.replyDefault,
          plaintextEmail: saved.plaintextEmail,
          notifications: [],
          composeData: null,
          composing: false,
          messageWindows: saved.messageWindows,
          user: saved.user,
        });
        root.render(React.createElement('div'));
      });
    });

    await React.act(async () => {
      useStore.setState({
        user: { id: 'u1' },
        accounts: [{ id: 'acct-qr', email_address: 'me@example.com', signature: '<p>Best,<br>Me</p>', signature_enabled: true }],
        folders: { 'acct-qr': [{ path: 'INBOX' }, { path: 'Sent', specialUse: '\\Sent' }] },
        inlineQuickReply: true,
        replyDefault: 'reply',
        plaintextEmail: false,
        notifications: [],
        composeData: null,
        composing: false,
        messageWindows: [],
      });
      root.render(React.createElement(ConversationPane, { key: 'qr-on', threadId: '<q1@x>', folder: 'INBOX', accountId: 'acct-qr' }));
    });
    await wait(50);

    const qr = document.querySelector('[data-inline-quick-reply]');
    assert.ok(qr, 'quick reply bar renders when inlineQuickReply is enabled');
    assert.equal(qr.getAttribute('aria-label'), 'quickReply.regionLabel');
    assert.match(qr.textContent, /Dave/, 'defaults target to the newest non-draft message');
    assert.match(qr.textContent, /quickReply\.signatureIncluded/, 'indicates when signature will be appended');
    const sendBtn = [...qr.querySelectorAll('button')].find(b => b.textContent === 'compose.send');
    assert.equal(sendBtn?.disabled, true, 'Send stays disabled while empty');

    await React.act(async () => { useStore.setState({ inlineQuickReply: false }); });
    assert.equal(document.querySelector('[data-inline-quick-reply]'), null, 'disabling inlineQuickReply hides the bar');
  });

  test('routes card Reply and shortcuts inline when enabled and to ComposeModal when disabled, leaving AI Reply and Forward in modal', async (t) => {
    const saved = useStore.getState();
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes('/mail/thread?')) return { ok: true, status: 200, json: async () => ({ messages: QUICK_THREAD }) };
      if (u.includes('/ai/status')) return { ok: true, status: 200, json: async () => ({ enabled: true, features: { summarize: true, compose: true } }) };
      return realFetch(url, opts);
    };
    t.after(async () => {
      globalThis.fetch = realFetch;
      await React.act(async () => {
        useStore.getState().closeCompose();
        useStore.setState({
          accounts: saved.accounts,
          folders: saved.folders,
          inlineQuickReply: saved.inlineQuickReply,
          replyDefault: saved.replyDefault,
          messageWindows: saved.messageWindows,
          user: saved.user,
        });
        root.render(React.createElement('div'));
      });
    });

    await React.act(async () => {
      useStore.setState({
        user: { id: 'u1' },
        accounts: [{ id: 'acct-qr', email_address: 'me@example.com' }],
        folders: { 'acct-qr': [{ path: 'INBOX' }, { path: 'Sent', specialUse: '\\Sent' }] },
        inlineQuickReply: true,
        replyDefault: 'reply',
        plaintextEmail: false,
        messageWindows: [],
        composeData: null,
        composing: false,
      });
      root.render(React.createElement(ConversationPane, {
        key: 'qr-routing',
        threadId: '<q1@x>',
        folder: 'INBOX',
        accountId: 'acct-qr',
        selectedMessageId: 'qm1',
      }));
    });
    await wait(50);

    const m1Card = () => document.querySelector('[data-message-id="qm1"]');
    const qr = () => document.querySelector('[data-inline-quick-reply]');
    const textarea = () => qr().querySelector('textarea');

    // Card Reply targets m1 inline without opening ComposeModal
    await click(m1Card().querySelector('button[aria-label="message.reply"]'));
    assert.equal(useStore.getState().composeData, null, 'inline Reply does not open ComposeModal');
    assert.equal(document.activeElement, textarea(), 'focus moves into quick reply textarea');
    assert.match(qr().textContent, /Alice/, 'quick reply switches target to m1 sender');
    const replyAllBtn = () => [...qr().querySelectorAll('button')].find(b => b.textContent === 'message.replyAll');
    assert.equal(replyAllBtn()?.getAttribute('aria-pressed'), 'false');

    // Card Reply options -> Reply All switches inline mode to Reply All and displays Cc
    await click(m1Card().querySelector('button[aria-label="message.replyOptions"]'));
    const replyAllItem = m1Card().querySelector('[role="menuitem"]');
    assert.ok(replyAllItem, 'reply dropdown shows Reply All item');
    await click(replyAllItem);
    assert.equal(useStore.getState().composeData, null);
    assert.equal(replyAllBtn()?.getAttribute('aria-pressed'), 'true');
    assert.match(qr().textContent, /compose\.cc:.*Bob.*Carol/);

    // Toggling back to Reply clears Cc summary
    await click([...qr().querySelectorAll('button')].find(b => b.textContent === 'message.reply'));
    assert.doesNotMatch(qr().textContent, /compose\.cc:/);

    // Shortcut 'replyAll' switches back to Reply All; ignored when detached window is open
    textarea().blur();
    await React.act(async () => { shortcutBus.emit('replyAll'); });
    assert.equal(replyAllBtn()?.getAttribute('aria-pressed'), 'true');
    assert.equal(document.activeElement, textarea());

    await click([...qr().querySelectorAll('button')].find(b => b.textContent === 'message.reply'));
    textarea().blur();
    await React.act(async () => {
      useStore.setState({ messageWindows: [{ key: 'detached-1' }] });
      shortcutBus.emit('replyAll');
    });
    assert.equal(replyAllBtn()?.getAttribute('aria-pressed'), 'false', 'shortcut ignored when detached message window is open');
    await React.act(async () => { useStore.setState({ messageWindows: [] }); });

    // AI Reply & Forward continue opening ComposeModal even with inlineQuickReply=true
    await click(m1Card().querySelector('button[aria-label="compose.toolbar.aiReply"]'));
    assert.equal(useStore.getState().composeData?.aiReply, true);
    assert.equal(useStore.getState().composeData?.inReplyTo, '<q1@x>');
    await React.act(async () => { useStore.getState().closeCompose(); });

    await click(m1Card().querySelector('button[aria-label="message.forward"]'));
    assert.equal(useStore.getState().composeData?.isForward, true);
    await React.act(async () => { useStore.getState().closeCompose(); });

    // When inlineQuickReply=false, both card Reply and shortcut open ComposeModal
    await React.act(async () => { useStore.setState({ inlineQuickReply: false }); });
    await click(m1Card().querySelector('button[aria-label="message.reply"]'));
    assert.equal(useStore.getState().composeData?.isReply, true);
    assert.equal(useStore.getState().composeData?.inReplyTo, '<q1@x>');
    await React.act(async () => { useStore.getState().closeCompose(); });

    await React.act(async () => { shortcutBus.emit('replyAll'); });
    await wait(30);
    assert.equal(useStore.getState().composeData?.isReplyAll, true);
    assert.equal(useStore.getState().composeData?.inReplyTo, '<q1@x>');
  });

  test('does not render quick reply on a draft-only thread', async (t) => {
    const saved = useStore.getState();
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      if (String(url).includes('/mail/thread?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ messages: [{ ...QUICK_THREAD[0], id: 'qd1', folder: 'Drafts', is_draft: true }] }),
        };
      }
      return realFetch(url, opts);
    };
    t.after(async () => {
      globalThis.fetch = realFetch;
      await React.act(async () => {
        useStore.setState({ accounts: saved.accounts, inlineQuickReply: saved.inlineQuickReply, user: saved.user });
        root.render(React.createElement('div'));
      });
    });

    await React.act(async () => {
      useStore.setState({
        user: { id: 'u1' },
        accounts: [{ id: 'acct-qr', email_address: 'me@example.com' }],
        inlineQuickReply: true,
      });
      root.render(React.createElement(ConversationPane, { key: 'qr-draft-only', threadId: '<q1@x>', folder: 'Drafts', accountId: 'acct-qr' }));
    });
    await wait(50);
    assert.equal(document.querySelector('[data-inline-quick-reply]'), null);
  });

  test('handles pop-out, Ctrl+Enter send, failure retention, signature-disabled payload, and undo reopen', async (t) => {
    const saved = useStore.getState();
    const realFetch = globalThis.fetch;
    let sendPlan = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, messageId: '<sent@x>' }) });
    const calls = [];
    let threadRefreshEvents = 0;
    let lastRefreshDetail = null;
    const onRefresh = (e) => { threadRefreshEvents += 1; lastRefreshDetail = e.detail; };
    window.addEventListener('mailflow:thread_refresh', onRefresh);

    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes('/mail/thread?')) return { ok: true, status: 200, json: async () => ({ messages: QUICK_THREAD }) };
      if (u.includes('/mail/send/') && u.endsWith('/cancel')) {
        calls.push({ url: u, method: opts.method || 'GET' });
        return { ok: true, status: 200, json: async () => ({ cancelled: true }) };
      }
      if (u.endsWith('/mail/send')) {
        calls.push({
          url: u,
          method: opts.method || 'GET',
          headers: opts.headers,
          body: opts.body ? JSON.parse(opts.body) : null,
        });
        return sendPlan();
      }
      return realFetch(url, opts);
    };

    t.after(async () => {
      window.removeEventListener('mailflow:thread_refresh', onRefresh);
      globalThis.fetch = realFetch;
      await React.act(async () => {
        useStore.getState().closeCompose();
        useStore.setState({
          accounts: saved.accounts,
          folders: saved.folders,
          inlineQuickReply: saved.inlineQuickReply,
          replyDefault: saved.replyDefault,
          plaintextEmail: saved.plaintextEmail,
          notifications: [],
          user: saved.user,
        });
        root.render(React.createElement('div'));
      });
    });

    await React.act(async () => {
      useStore.setState({
        user: { id: 'u1' },
        accounts: [{
          id: 'acct-qr',
          email_address: 'me@example.com',
          signature: '<p>Sig</p>',
          signature_enabled: false,
        }],
        folders: { 'acct-qr': [{ path: 'INBOX' }, { path: 'Sent', specialUse: '\\Sent' }] },
        inlineQuickReply: true,
        replyDefault: 'reply',
        plaintextEmail: false,
        notifications: [],
      });
      root.render(React.createElement(ConversationPane, { key: 'qr-send', threadId: '<q1@x>', folder: 'INBOX', accountId: 'acct-qr' }));
    });
    await wait(50);

    const qr = () => document.querySelector('[data-inline-quick-reply]');
    const textarea = () => qr().querySelector('textarea');
    assert.doesNotMatch(qr().textContent, /quickReply\.signatureIncluded/, 'signature indicator hidden when disabled');

    // Pop out preserves typed draft as HTML paragraphs + quoted reply and clears inline box
    await setTextarea(textarea(), 'Line one\nLine two');
    await click(qr().querySelector('button[aria-label="quickReply.popOut"]'));
    const popped = useStore.getState().composeData;
    assert.equal(popped?.body, '<p>Line one</p><p>Line two</p>');
    assert.equal(popped?.inReplyTo, '<q2@x>');
    assert.match(popped?.quotedBodyHtml || '', /body of qm2/);
    assert.equal(textarea().value, '');
    await React.act(async () => { useStore.getState().closeCompose(); });

    // Failed send keeps draft text and shows alert
    sendPlan = async () => ({ ok: false, status: 500, json: async () => ({ error: 'SMTP unavailable' }) });
    await setTextarea(textarea(), 'Need this sent');
    await click([...qr().querySelectorAll('button')].find(b => b.textContent === 'compose.send'));
    await wait(30);
    assert.equal(textarea().value, 'Need this sent', 'failed send preserves inline draft');
    assert.match(qr().querySelector('[role="alert"]')?.textContent || '', /SMTP unavailable/);

    // Ctrl+Enter succeeds with bodyIsHtml:false, editedSignature:'', X-Idempotency-Key, and triggers thread refresh
    sendPlan = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, messageId: '<sent-2@x>' }) });
    await React.act(async () => {
      textarea().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    });
    await wait(40);
    const sent = calls.at(-1);
    assert.equal(sent.body.accountId, 'acct-qr');
    assert.deepEqual(sent.body.to, ['Dave <dave@partner.example>']);
    assert.equal(sent.body.body, 'Need this sent');
    assert.equal(sent.body.bodyIsHtml, false);
    assert.equal(sent.body.editedSignature, '');
    assert.equal(sent.body.inReplyTo, '<q2@x>');
    assert.equal(sent.body.references, '<q1@x> <q2@x>');
    assert.match(sent.body.quotedBodyHtml || '', /body of qm2/);
    assert.ok(sent.headers?.['X-Idempotency-Key'], 'sends idempotency header');
    assert.equal(textarea().value, '', 'successful send clears inline draft');
    assert.ok(threadRefreshEvents >= 1, 'triggers immediate mailflow:thread_refresh');
    assert.equal(lastRefreshDetail?.sentMessageId, '<sent-2@x>', 'naming the reply, so the pane opens it when it lands');

    // Held send shows undo notification and clicking Undo reopens ComposeModal with draft text
    sendPlan = async () => ({
      ok: true,
      status: 202,
      json: async () => ({ pending: true, pendingId: 'held-qr-1', remainingMs: 5000 }),
    });
    await setTextarea(textarea(), 'Hold this reply');
    await click([...qr().querySelectorAll('button')].find(b => b.textContent === 'compose.send'));
    await wait(30);
    const undoToast = useStore.getState().notifications.find(n => n.heldSendId === 'held-qr-1');
    assert.ok(undoToast?.onUndo, 'held send registers undo toast');
    await React.act(async () => { await undoToast.onUndo(); });
    assert.ok(calls.some(c => c.url.includes('/mail/send/held-qr-1/cancel')), 'undo cancels held send');
    const reopened = useStore.getState().composeData;
    assert.equal(reopened?.restored, true);
    assert.equal(reopened?.body, '<p>Hold this reply</p>');
    assert.deepEqual(reopened?.to, ['Dave <dave@partner.example>']);
    assert.equal(reopened?.signature, '');
  });
});
