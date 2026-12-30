// Render test for the Categorize submenu's "Always for this sender / domain" (#490).
//
// The harness mirrors MessageList.render.test.js: node --test cannot parse JSX, so the loader
// hook transforms .jsx with sucrase, and react-i18next is stubbed to return the key.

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

const ContextMenu = (await import('./ContextMenu.jsx')).default;

const ACCOUNT = { id: 'acct-1', email_address: 'a@example.com', name: 'A', enabled: true };
let root;
async function openMenu(message) {
  if (root) await React.act(async () => root.unmount());
  useStore.setState({ accounts: [ACCOUNT], categorizationEnabled: true, folders: {} });
  const calls = [];
  await React.act(async () => {
    root = createRoot(dom.window.document.getElementById('root'));
    root.render(React.createElement(ContextMenu, {
      x: 10, y: 10, message, onClose: () => {}, onAction: (...args) => calls.push(args),
    }));
  });
  return calls;
}
const byText = text => [...dom.window.document.querySelectorAll('span, div')].find(el => el.textContent === text && !el.children.length);
async function click(text) {
  const el = byText(text);
  assert.ok(el, `expected "${text}" in the menu`);
  await React.act(async () => { el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
}

describe('ContextMenu — Always for this sender / domain (#490)', () => {
  const MESSAGE = { id: 'm1', account_id: 'acct-1', folder: 'INBOX', from_email: 'Orders@Shop.example', category: null, is_read: true };

  test('Categorize offers both, and a category under one of them saves it for that scope', async () => {
    const calls = await openMenu(MESSAGE);
    await click('contextMenu.categorize');
    assert.ok(byText('contextMenu.categoryAlwaysSender'));
    assert.ok(byText('contextMenu.categoryAlwaysDomain'));
    await click('contextMenu.categoryAlwaysDomain');
    assert.ok(byText('contextMenu.categoryAlwaysFor'), 'expected the scoped list with its back row');
    await click('messageList.categories.automated');
    assert.deepEqual(calls, [['setCategoryAlways', { scope: 'domain', category: 'automated' }]]);
  });

  test('a plain category still changes only this message', async () => {
    const calls = await openMenu(MESSAGE);
    await click('contextMenu.categorize');
    await click('messageList.categories.social');
    assert.deepEqual(calls, [['setCategory', 'social']]);
  });

  test('without a sender address there is nothing to match, so neither appears', async () => {
    await openMenu({ ...MESSAGE, from_email: '' });
    await click('contextMenu.categorize');
    assert.equal(byText('contextMenu.categoryAlwaysSender'), undefined);
  });
});

describe('ContextMenu — Forward as attachment (#466)', () => {
  test('sits with the compose actions and asks for a forward as attachment', async () => {
    const calls = await openMenu({ id: 'm1', account_id: 'acct-1', folder: 'INBOX', from_email: 'a@b.example', is_read: true });
    await click('contextMenu.forwardAsAttachment');
    assert.deepEqual(calls, [['forwardAsAttachment']]);
  });
});

describe('ContextMenu — find all mails by (#673)', () => {
  test('searches all folders in the message account and escapes quotes in the subject', async () => {
    await React.act(async () => {
      useStore.setState({ selectedAccountId: null, selectedFolder: 'INBOX', searchQuery: '' });
    });
    await openMenu({
      id: 'm673', account_id: 'acct-1', folder: 'INBOX',
      from_email: 'sender@example.com', subject: 'A "quoted" subject', is_read: true,
    });
    await click('contextMenu.findAllBy');
    assert.ok(byText('messageList.sortSender'));
    assert.ok(byText('messageList.sortSubject'));
    await click('messageList.sortSubject');
    assert.equal(useStore.getState().selectedAccountId, 'acct-1');
    assert.equal(useStore.getState().searchQuery, 'in:all subject:"A \\"quoted\\" subject"');
  });

  test('searches by sender and escapes quotes and backslashes', async () => {
    await React.act(async () => {
      useStore.setState({ selectedAccountId: null, selectedFolder: 'INBOX', searchQuery: '' });
    });
    await openMenu({
      id: 'm673', account_id: 'acct-1', folder: 'INBOX',
      from_email: 'odd"sender\\box@example.com', subject: 'Subject', is_read: true,
    });
    await click('contextMenu.findAllBy');
    await click('messageList.sortSender');
    assert.equal(useStore.getState().selectedAccountId, 'acct-1');
    assert.equal(useStore.getState().searchQuery, 'in:all from:"odd\\"sender\\\\box@example.com"');
  });
});

describe('ContextMenu — a snoozed message (#269)', () => {
  // Picker rows are an icon and their text: matched by their own text, not their whole content.
  const ownText = text => [...dom.window.document.querySelectorAll('div, span')].find(el =>
    [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim() === text));
  const clickOwn = async (text) => {
    const el = ownText(text);
    assert.ok(el, `expected "${text}" in the menu`);
    await React.act(async () => { el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
  };
  const SNOOZED = { id: 'm9', account_id: 'acct-1', folder: 'Snoozed', from_email: 'a@b.example', is_read: true, snooze_until: '2030-01-01T09:00:00Z' };

  test('offers to change when it comes back, or to bring it back now, not to snooze it again', async () => {
    const calls = await openMenu(SNOOZED);
    assert.equal(byText('contextMenu.snooze.label'), undefined);
    await click('contextMenu.snooze.unsnooze');
    assert.deepEqual(calls, [['unsnooze']]);
  });

  test('the same picker then changes the time', async () => {
    const calls = await openMenu(SNOOZED);
    await click('contextMenu.snooze.change');
    assert.ok(ownText('contextMenu.snooze.change'), 'the picker says what it does');
    await clickOwn('contextMenu.snooze.threeHours');
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'changeSnooze');
    assert.ok(new Date(calls[0][1]) > new Date(), 'a time in the future');
  });

  // A server with an INBOX. namespace prefix keeps it in INBOX.Snoozed, which the Snoozed view gives
  // as the folder the row's snooze was filed into. The menu item is checked as a boolean: a failure
  // that prints a jsdom node stalls the test run.
  test('mail in the folder its snooze was filed into is offered the same', async () => {
    const prefixed = { ...SNOOZED, folder: 'INBOX.Snoozed', snoozed_folder: 'INBOX.Snoozed' };
    let calls = await openMenu(prefixed);
    assert.equal(Boolean(byText('contextMenu.snooze.label')), false, 'not offered Snooze again');
    await click('contextMenu.snooze.unsnooze');
    assert.deepEqual(calls, [['unsnooze']]);
    calls = await openMenu(prefixed);
    await click('contextMenu.snooze.change');
    await clickOwn('contextMenu.snooze.threeHours');
    assert.equal(calls[0][0], 'changeSnooze');
  });

  test('a message in any other folder is snoozed as before', async () => {
    const calls = await openMenu({ ...SNOOZED, folder: 'INBOX', snooze_until: undefined });
    assert.equal(byText('contextMenu.snooze.unsnooze'), undefined);
    await click('contextMenu.snooze.label');
    await clickOwn('contextMenu.snooze.threeHours');
    assert.equal(calls[0][0], 'snooze');
  });
});

describe('ContextMenu — fits the window at a larger font size (#777)', () => {
  // jsdom has no layout: give every element the menu's layout size, and a 1000×800 window.
  const proto = dom.window.HTMLElement.prototype;
  const saved = {
    offsetWidth: Object.getOwnPropertyDescriptor(proto, 'offsetWidth'),
    offsetHeight: Object.getOwnPropertyDescriptor(proto, 'offsetHeight'),
  };
  const message = { id: 'm-777', account_id: 'acct-1', folder: 'INBOX', subject: 'Long menu', from_email: 'a@b.example', is_read: true };

  async function openAt(x, y, { insideScaledApp }) {
    if (root) await React.act(async () => root.unmount());
    Object.defineProperty(proto, 'offsetWidth', { configurable: true, get: () => 320 });
    Object.defineProperty(proto, 'offsetHeight', { configurable: true, get: () => 400 });
    dom.window.innerWidth = 1000;
    dom.window.innerHeight = 800;
    useStore.setState({ accounts: [ACCOUNT], categorizationEnabled: true, folders: {}, fontSize: 130 });
    const host = dom.window.document.getElementById('root');
    host.replaceChildren();
    const container = dom.window.document.createElement('div');
    if (insideScaledApp) container.setAttribute('data-ui-scale-root', '');
    host.append(container);
    await React.act(async () => {
      root = createRoot(container);
      root.render(React.createElement(ContextMenu, { x, y, message, onClose: () => {}, onAction: () => {} }));
    });
    return container.querySelector('div[style*="z-index: 4000"]');
  }

  test('inside the scaled app it opens toward the room there is, in layout pixels, with a descaled height cap', async (t) => {
    t.after(async () => {
      if (root) await React.act(async () => root.unmount());
      root = null;
      for (const [k, d] of Object.entries(saved)) {
        if (d) Object.defineProperty(proto, k, d); else delete proto[k];
      }
      useStore.setState({ fontSize: 100 });
    });
    // Visual size at 130%: 416 × 520. From (650, 300) neither fits right or down, so it
    // opens left (650 − 416 = 234) and up, pinned at the top edge rather than past it.
    const menu = await openAt(650, 300, { insideScaledApp: true });
    assert.equal(menu.style.left, `${234 / 1.3}px`);
    assert.equal(menu.style.top, '0px');
    assert.match(menu.style.maxHeight, /\/ var\(--ui-scale, 1\)/);
  });

  test('portaled outside the scaled app (the GTD lists) it lands on the pointer itself', async (t) => {
    t.after(async () => {
      if (root) await React.act(async () => root.unmount());
      root = null;
      for (const [k, d] of Object.entries(saved)) {
        if (d) Object.defineProperty(proto, k, d); else delete proto[k];
      }
      useStore.setState({ fontSize: 100 });
    });
    // Unscaled there: 320 × 400 fits right of and below (650, 300).
    const menu = await openAt(650, 300, { insideScaledApp: false });
    assert.equal(menu.style.left, '650px');
    assert.equal(menu.style.top, '300px');
  });
});

// In All Inboxes the sidebar has loaded no folder list for a collapsed account, which hid
// "Mark as spam" for its messages: the menu loads the list itself.
test('Mark as spam shows for an account whose folder list the sidebar has not loaded', async () => {
  const realFetch = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    const body = String(url).includes('/accounts/acct-1/folders')
      ? [{ path: 'INBOX', name: 'INBOX' }, { path: 'Junk', name: 'Junk', special_use: '\\Junk' }]
      : {};
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) };
  };
  try {
    await openMenu({ id: 'm-spam', account_id: 'acct-1', folder: 'INBOX', is_read: true, subject: 'Offer' });
    await React.act(async () => { await new Promise(resolve => globalThis.setTimeout(resolve, 0)); });
    assert.ok(asked.some(u => u.includes('/accounts/acct-1/folders')), 'the folder list was requested');
    assert.ok(byText('contextMenu.markAsSpam'), 'Mark as spam is offered');
  } finally {
    globalThis.fetch = realFetch;
    if (root) await React.act(async () => root.unmount());
    root = null;
  }
});

describe('ContextMenu — the rows a plugin item acts on', () => {
  const seen = [];
  let registered = false;
  const open = async props => {
    const { registerCollector } = await import('../plugins/registry.js');
    if (!registered) {
      registered = true;
      registerCollector('context-menu-actions', { pluginId: 'probe-targets', build: ctx => { seen.push(ctx.targetMessageIds); return []; } });
    }
    seen.length = 0;
    if (root) await React.act(async () => root.unmount());
    useStore.setState({ accounts: [ACCOUNT], folders: {}, enabledPlugins: ['probe-targets'] });
    await React.act(async () => {
      root = createRoot(dom.window.document.getElementById('root'));
      root.render(React.createElement(ContextMenu, {
        x: 10, y: 10, message: { id: 'm1', account_id: 'acct-1', folder: 'INBOX', is_read: true }, onClose: () => {}, onAction: () => {}, ...props,
      }));
    });
  };

  test('hands plugins the ids it was given, and its own message when given none', async () => {
    await open({ targetMessageIds: ['m0', 'm1', 'm2'] });
    assert.deepEqual(seen.at(-1), ['m0', 'm1', 'm2']);
    await open({});
    assert.deepEqual(seen.at(-1), ['m1']);
    await open({ targetMessageIds: [] });
    assert.deepEqual(seen.at(-1), ['m1']);
    await React.act(async () => { useStore.setState({ enabledPlugins: [] }); });
  });
});
