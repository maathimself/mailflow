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
const Pill = (await import('./DelegatePill.jsx')).default;
const Header = (await import('./GtdMessageHeader.jsx')).default;
const { fetchVisibleGtdMetadata, clearGtdMetadata, tickGtdMetadataClock } = await import('./metadataStore.js');

const DAY = 86400000;
const NOW = Date.parse('2026-10-09T00:00:00Z');
const CASEY = { id: '11111111-1111-4111-8111-111111111111', name: 'Casey Lee', email: 'casey@example.invalid' };
const message = { id: 'delegated-row', account_id: 'account' };

// The metadata the server answers for a delegated message, stored as the fetch stores it.
async function answer(entry) {
  await fetchVisibleGtdMetadata([message], { api: { gtdMetadata: async () => ({ messages: { [message.id]: entry } }) } });
}
const delegated = (extra = {}) => ({
  states: ['delegated'], dates: { delegated: new Date(NOW - 3 * DAY).toISOString() }, date: null,
  delegation: { contact: CASEY, delegatedAt: new Date(NOW - 3 * DAY).toISOString() }, ...extra,
});

async function render(element) {
  const root = createRoot(document.getElementById('root'));
  await React.act(async () => root.render(element));
  return async () => React.act(async () => { root.unmount(); clearGtdMetadata(); });
}

test('the pill names the person with the chip day count, the email as title and the name in its label', async () => {
  tickGtdMetadataClock(NOW);
  await answer(delegated());
  const done = await render(React.createElement(Pill, { message }));
  try {
    const pill = document.querySelector('[aria-label]');
    assert.equal(pill.textContent, 'Casey Lee · 3d');
    assert.equal(pill.getAttribute('title'), 'casey@example.invalid');
    assert.equal(pill.getAttribute('aria-label'), 'gtd.delegate.pillAria {"name":"Casey Lee"}');
    await React.act(async () => { tickGtdMetadataClock(NOW + DAY); });
    assert.equal(pill.textContent, 'Casey Lee · 4d', 'it ages with the clock');
  } finally { await done(); }
});

test('without a readable date the pill keeps the name and drops the age', async () => {
  tickGtdMetadataClock(NOW);
  await answer(delegated({ delegation: { contact: CASEY, delegatedAt: null } }));
  const done = await render(React.createElement(Pill, { message }));
  try {
    const pill = document.querySelector('[aria-label]');
    assert.equal(pill.textContent, 'Casey Lee');
    assert.equal(pill.getAttribute('aria-label'), 'gtd.delegate.pillAria {"name":"Casey Lee"}');
  } finally { await done(); }
});

test('nothing renders for a thread delegated to nobody, or before the metadata lands', async () => {
  const done = await render(React.createElement(Pill, { message }));
  try {
    assert.equal(document.querySelector('[aria-label]'), null);
    await React.act(async () => answer(delegated({ delegation: { contact: null, delegatedAt: new Date(NOW).toISOString() } })));
    assert.equal(document.querySelector('[aria-label]'), null);
  } finally { await done(); }
});

test('the reading pane header shows the pill after its Delegated chip, at the chips\' size', async () => {
  tickGtdMetadataClock(NOW);
  await answer(delegated());
  const done = await render(React.createElement(Header, { message }));
  try {
    const parts = [...document.querySelectorAll('[aria-label]')];
    assert.deepEqual(parts.map(part => part.textContent), ['gtd.state.delegated', 'Casey Lee · 3d']);
    assert.equal(parts[1].style.fontSize, '11px');
  } finally { await done(); }
});

test('the registered slots draw the pill on inbox rows and on rail rows', async () => {
  const { useStore } = await import('../../store/index.js');
  const { PluginSlot } = await import('../PluginSlot.jsx');
  await import('./index.jsx');
  const ctx = { message };
  const slots = () => React.createElement(React.Fragment, null,
    React.createElement('div', { id: 'row' }, React.createElement(PluginSlot, { name: 'message-row-meta', ctx })),
    React.createElement('div', { id: 'rail' }, React.createElement(PluginSlot, { name: 'gtd-entry-meta', ctx })));
  const shown = async (store) => {
    tickGtdMetadataClock(NOW);
    await answer(delegated());
    // The slots read the store when they render, as a list does after a folder or account change.
    useStore.setState({ enabledPlugins: ['gtd'], selectedFolder: 'INBOX', searchQuery: '', activeGtdTab: null,
      accounts: [{ id: 'account', gtd_enabled: true }], ...store });
    const done = await render(slots());
    const text = id => [...document.querySelectorAll(`#${id} [aria-label]`)].map(el => el.textContent);
    const result = { row: text('row'), rail: text('rail') };
    await done();
    return result;
  };
  try {
    // The row shows the chip first, then the pill (order 20).
    assert.deepEqual(await shown({}), { row: ['⏱ 3d', 'Casey Lee · 3d'], rail: ['Casey Lee · 3d'] });
    assert.deepEqual(await shown({ selectedFolder: 'Sent' }), { row: [], rail: ['Casey Lee · 3d'] }, 'rows outside the inbox and search have no pill, the rail has no such gate');
    assert.deepEqual(await shown({ accounts: [{ id: 'account', gtd_enabled: false }] }), { row: [], rail: [] }, 'nor does an account without GTD');
  } finally { useStore.setState({ enabledPlugins: [], accounts: [] }); }
});
