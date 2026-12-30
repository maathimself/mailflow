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
const { buildGtdContextItems } = await import('./GtdContextMenu.jsx');
const { useStore } = await import('../../store/index.js');
const { api } = await import('../../utils/api.js');
const { closeDelegation, getDelegationSnapshot } = await import('./delegation.js');

const message = { id: 'clicked', account_id: 'account', folders: [] };
const account = { id: 'account', gtd_enabled: true };

// Open the GTD submenu of the context menu and click one of its state rows.
async function pick(state, targetMessageIds) {
  closeDelegation();
  const calls = { classify: [], delegate: [], closed: 0 };
  api.carddav = { status: async () => ({ connected: true }) };
  api.gtdClassify = async (...args) => { calls.classify.push(args); return { ok: true }; };
  api.gtdDelegate = async (...args) => { calls.delegate.push(args); return { results: [] }; };
  useStore.setState({ addNotification() {}, scheduleGtdSectionsFetch() {} });
  let submenu;
  const [item] = buildGtdContextItems({
    message, account, targetMessageIds, t: key => key, onClose: () => { calls.closed += 1; },
    openSubmenu: render => { submenu = render(() => {}); },
  });
  item.action();
  const root = createRoot(document.getElementById('root'));
  await React.act(async () => root.render(submenu));
  const row = [...document.querySelectorAll('span')].find(el => el.textContent === `gtd.state.${state}`);
  await React.act(async () => {
    row.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    // The picker opens after the carddav.status promise settles.
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
  await React.act(async () => root.unmount());
  return calls;
}

test('Delegated delegates the whole selection at once, through the picker when CardDAV is connected', async () => {
  const calls = await pick('delegated', ['second', 'clicked', 'third']);
  try {
    assert.deepEqual([...getDelegationSnapshot().ids], ['second', 'clicked', 'third']);
    assert.equal(getDelegationSnapshot().phase, 'picker');
    assert.deepEqual(calls.classify, [], 'the plain classify route is not used');
    assert.deepEqual(calls.delegate, [], 'nothing is sent before a person is picked');
    assert.equal(calls.closed, 1);
  } finally { closeDelegation(); }
});

test('the other states still tag only the clicked message', async () => {
  const calls = await pick('todo', ['second', 'clicked', 'third']);
  assert.deepEqual(calls.classify, [['clicked', 'todo']]);
  assert.equal(getDelegationSnapshot().phase, 'closed');
  assert.equal(calls.closed, 1);
});
