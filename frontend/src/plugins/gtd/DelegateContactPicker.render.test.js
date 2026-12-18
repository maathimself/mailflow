import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('react-i18next/dist/es/index.js') || url.endsWith('/react-i18next')) {
      return { format: 'module', shortCircuit: true, source: [
        'export const useTranslation = () => ({ t: (k, d) => (d && typeof d === "object" ? k + " " + JSON.stringify(d) : k), i18n: { language: "en", changeLanguage: () => {} } });',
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

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const Picker = (await import('./DelegateContactPicker.jsx')).default;
const { api } = await import('../../utils/api.js');

const row = (name, email, id) => ({ id: id ?? `${name}-${email}`, display_name: name, primary_email: email });
const CASEY = { id: 'casey', display_name: 'Casey Lee', primary_email: 'casey@example.invalid' };
const DANA = { id: 'dana', display_name: 'Dana Fox', primary_email: 'dana@example.invalid' };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const settle = () => React.act(async () => { await wait(260); });

let mounted;
const state = { queries: [], picks: [], cancels: 0, answers: new Map() };

// Mount the picker with a fixture book; answers[q] may be a promise to hold an answer back.
async function open({ answers = { '': [CASEY, DANA] }, busy = false, error = null, total = 1 } = {}) {
  state.queries = []; state.picks = []; state.cancels = 0;
  api.getContacts = async params => {
    state.queries.push(params);
    const answer = typeof answers === 'function' ? answers(params.q) : answers[params.q];
    const contacts = await answer;
    if (contacts instanceof Error) throw contacts;
    return { contacts: (contacts ?? []).slice(0, params.limit) };
  };
  const opener = document.createElement('button');
  document.body.append(opener);
  opener.focus();
  const props = { total, busy, error, onSelect: contact => state.picks.push(contact), onCancel: () => { state.cancels += 1; } };
  const container = document.getElementById('root');
  const root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Picker, props)));
  mounted = {
    opener, root, props,
    async rerender(next) { Object.assign(props, next); await React.act(async () => root.render(React.createElement(Picker, { ...props }))); },
    async unmount() { await React.act(async () => root.unmount()); opener.remove(); },
  };
  return mounted;
}
const field = () => document.querySelector('input[role="combobox"]');
const rows = () => [...document.querySelectorAll('[data-picker-row="contact"]')];
const names = () => rows().map(el => el.querySelector('strong').textContent);
const press = (target, key, init = {}) => React.act(async () => {
  target.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
});
const type = async value => {
  await React.act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(field(), value);
    field().dispatchEvent(new window.Event('input', { bubbles: true }));
  });
};
const click = el => React.act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
const byText = text => [...document.querySelectorAll('button')].find(el => el.textContent === text);
const snapshot = ({ id, display_name, primary_email }) => ({ id, name: display_name, email: primary_email });

test('opens on the field, asks for CardDAV contacts only, and lists each person once', async () => {
  const h = await open({ answers: { '': [CASEY, row('Casey L.', 'CASEY@example.invalid', 'casey-2'), DANA, row('', '', 'blank')] } });
  try {
    await settle();
    assert.deepEqual(state.queries, [{ q: '', limit: 500, source: 'carddav' }]);
    assert.ok(document.activeElement === field(), 'focus is on the field');
    assert.deepEqual(names(), ['Casey Lee', 'Dana Fox'], 'the same email shows once, an empty row not at all');
    const dialog = document.querySelector('[role="dialog"]');
    assert.equal(dialog.getAttribute('aria-modal'), 'true');
    assert.equal(dialog.getAttribute('aria-label'), 'gtd.delegate.title');
    assert.equal(rows()[0].querySelector('span').textContent, 'casey@example.invalid');
  } finally { await h.unmount(); }
});

test('lists every contact one request returns, past a page of 30', async () => {
  const many = Array.from({ length: 35 }, (_, i) => row(`Person ${i}`, `p${i}@example.invalid`, `p${i}`));
  const h = await open({ answers: { '': many } });
  try {
    await settle();
    assert.equal(rows().length, 35);
  } finally { await h.unmount(); }
});

test('the list area keeps one fixed height while loading, with results and when empty', async () => {
  let release;
  const held = new Promise(resolve => { release = () => resolve([CASEY]); });
  const h = await open({ answers: { '': [CASEY, DANA], zz: held, none: [] } });
  const heights = [];
  const list = () => document.getElementById('gtd-delegate-list');
  const sample = () => heights.push([list().style.height, list().style.minHeight]);
  try {
    await settle();
    sample();
    await type('zz');
    sample();
    await React.act(async () => release());
    await settle();
    sample();
    await type('none');
    await settle();
    sample();
    assert.equal(names().length, 0);
    assert.ok(heights.every(([height, min]) => height && height === heights[0][0] && !min), JSON.stringify(heights));
  } finally { await h.unmount(); }
});

test('the title counts a selection', async () => {
  const h = await open({ total: 4 });
  try {
    assert.equal(document.querySelector('[role="dialog"]').getAttribute('aria-label'), 'gtd.delegate.titleMany {"total":4}');
  } finally { await h.unmount(); }
});

test('Enter picks the first match, only once its answer has landed', async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const h = await open({ answers: { '': [CASEY, DANA], da: held } });
  try {
    await settle();
    await type('da');
    await press(field(), 'Enter');
    assert.equal(document.querySelector('[role="listbox"]').textContent, 'common.loading', 'the old rows are gone while the query is pending');
    assert.deepEqual(state.picks, [], 'Enter before the answer picks nobody');
    release([DANA]);
    await settle();
    assert.deepEqual(names(), ['Dana Fox']);
    await press(field(), 'Enter');
    assert.deepEqual(state.picks, [snapshot(DANA)]);
  } finally { await h.unmount(); }
});

test('an older answer that lands after a newer one is ignored', async () => {
  let releaseOld;
  const old = new Promise(resolve => { releaseOld = resolve; });
  const h = await open({ answers: { '': [CASEY, DANA], c: old, ca: [CASEY] } });
  try {
    await settle();
    await type('c');
    await React.act(async () => { await wait(230); });
    await type('ca');
    await settle();
    assert.deepEqual(names(), ['Casey Lee']);
    releaseOld([DANA]);
    await React.act(async () => { await wait(20); });
    assert.deepEqual(names(), ['Casey Lee'], 'the late answer for "c" does not replace it');
  } finally { await h.unmount(); }
});

test('the arrows move to a row and Enter picks it with its snapshot', async () => {
  const h = await open();
  try {
    await settle();
    await press(field(), 'ArrowDown');
    await press(document.activeElement, 'ArrowDown');
    assert.ok(document.activeElement === rows()[1], 'the second row has focus');
    await press(document.activeElement, 'Enter');
    assert.deepEqual(state.picks, [snapshot(DANA)]);
  } finally { await h.unmount(); }
});

test('"Delegate without person" picks nobody, and Cancel and Escape cancel', async () => {
  const h = await open();
  try {
    await settle();
    await click(byText('gtd.delegate.withoutPerson'));
    assert.deepEqual(state.picks, [null]);
    await click(byText('common.cancel'));
    assert.equal(state.cancels, 1);
    await press(field(), 'Escape');
    assert.equal(state.cancels, 2);
    await click(document.querySelector('[role="dialog"]').parentElement);
    assert.equal(state.cancels, 3, 'a click on the scrim cancels');
  } finally { await h.unmount(); }
});

test('focus returns to the opener when the dialog closes', async () => {
  const h = await open();
  const { opener } = h;
  await settle();
  assert.ok(document.activeElement === field(), 'focus is on the field');
  await React.act(async () => h.root.unmount());
  assert.ok(document.activeElement === opener, 'focus is back on the opener');
  opener.remove();
});

test('an empty book and a failed load each say so, and Try again loads again', async () => {
  let fail = true;
  const h = await open({ answers: q => (q === '' ? (fail ? new Error('Contacts are down') : [CASEY]) : []) });
  try {
    await settle();
    assert.ok(document.querySelector('[role="listbox"]').textContent.includes('Contacts are down'));
    assert.ok(byText('gtd.delegate.withoutPerson'), 'delegating without a person still works');
    fail = false;
    await click(byText('gtd.delegate.retry'));
    await settle();
    assert.deepEqual(names(), ['Casey Lee']);
    await type('zzz');
    await settle();
    assert.equal(document.querySelector('[role="listbox"]').textContent, 'gtd.delegate.empty');
  } finally { await h.unmount(); }
});

test('a failed save shows its error above the people, who stay pickable', async () => {
  const h = await open({ error: 'Network down' });
  try {
    await settle();
    assert.equal(document.querySelector('[role="alert"]').textContent, 'Network down');
    assert.deepEqual(names(), ['Casey Lee', 'Dana Fox']);
  } finally { await h.unmount(); }
});

test('while saving, nothing is disabled, focus stays in the dialog, and clicks and keys do nothing', async () => {
  const h = await open();
  try {
    await settle();
    await h.rerender({ busy: true });
    const dialog = document.querySelector('[role="dialog"]');
    assert.equal(dialog.querySelectorAll('[disabled]').length, 0, 'a disabled control would drop focus to the page');
    assert.equal(dialog.getAttribute('aria-busy'), 'true');
    assert.equal(field().readOnly, true);
    assert.ok(dialog.contains(document.activeElement));
    await click(rows()[0]);
    await click(byText('gtd.delegate.withoutPerson'));
    await click(byText('common.cancel'));
    await press(field(), 'Escape');
    await click(dialog.parentElement);
    assert.deepEqual(state.picks, []);
    assert.equal(state.cancels, 0);
    for (const control of [...dialog.querySelectorAll('button')]) assert.equal(control.getAttribute('aria-disabled'), 'true');
    assert.ok(dialog.contains(document.activeElement), 'focus is still in the dialog');
    // A key typed meanwhile never reaches an app shortcut listening above the dialog.
    let reached = false;
    const listener = () => { reached = true; };
    document.addEventListener('keydown', listener);
    await press(field(), 'e');
    document.removeEventListener('keydown', listener);
    assert.equal(reached, false);
  } finally { await h.unmount(); }
});

test('Shift+D opens the picker for the selected message and a pick sends it, with the dialog gone after', async () => {
  const { useStore } = await import('../../store/index.js');
  const { shortcutBus } = await import('../../utils/shortcutBus.js');
  const Runtime = (await import('./GtdRuntime.jsx')).default;
  const { closeDelegation } = await import('./delegation.js');
  const sent = [];
  api.gtdMetadata = async () => ({ messages: {} });
  api.carddav = { status: async () => ({ connected: true }) };
  api.getContacts = async () => ({ contacts: [CASEY] });
  api.gtdDelegate = async (...args) => { sent.push(args); return { results: [{ messageId: 'listed', ok: true, delegation: null, sourceRemoved: false }] }; };
  const listed = { id: 'listed', account_id: 'account', thread_id: 'thread', message_id: '<listed@example.invalid>' };
  useStore.setState({ user: { id: 'delegate-user' }, enabledPlugins: ['gtd'], accounts: [{ id: 'account', gtd_enabled: true }],
    selectedAccountId: 'account', selectedFolder: 'INBOX', searchQuery: '', searchResults: [], messages: [listed],
    selectedMessageId: listed.id, activeGtdTab: null, messageWindows: [], threadMessages: {}, gtdSections: {},
    fetchGtdSections: () => {}, scheduleGtdSectionsFetch: () => {} });
  const root = createRoot(document.getElementById('root'));
  try {
    await React.act(async () => root.render(React.createElement(Runtime)));
    assert.equal(document.querySelector('[role="dialog"]'), null);
    await React.act(async () => { shortcutBus.emit('gtdDelegateContact'); await wait(20); });
    assert.ok(document.querySelector('[role="dialog"]'), 'the picker opened');
    await React.act(async () => { await wait(260); });
    await click(rows()[0]);
    await React.act(async () => { await wait(20); });
    assert.deepEqual(sent, [[['listed'], snapshot(CASEY)]]);
    assert.equal(document.querySelector('[role="dialog"]'), null);
  } finally { closeDelegation(); await React.act(async () => root.unmount()); }
});

test('Tab wraps inside the dialog, and the dialog itself can take focus from a click', async () => {
  const h = await open();
  try {
    await settle();
    const dialog = document.querySelector('[role="dialog"]');
    assert.equal(dialog.getAttribute('tabindex'), '-1');
    const cancel = byText('common.cancel');
    cancel.focus();
    const forward = new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    await React.act(async () => { cancel.dispatchEvent(forward); });
    assert.equal(forward.defaultPrevented, true);
    assert.ok(document.activeElement === field(), 'Tab on Cancel wraps to the field');
    const backward = new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    await React.act(async () => { field().dispatchEvent(backward); });
    assert.equal(backward.defaultPrevented, true);
    assert.ok(document.activeElement === cancel, 'Shift+Tab on the field wraps to Cancel');
  } finally { await h.unmount(); }
});
