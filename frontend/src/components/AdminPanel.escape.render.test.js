// Escape in Settings (#866): it leaves a text field first, then closes Settings, and leaves the
// key to whatever inside Settings uses it (a shortcut being recorded, a dialog).
//
// Same loader hooks as AdminPanel.render.test.js.

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { useStore } = await import('../store/index.js');
const AdminPanel = (await import('./AdminPanel.jsx')).default;

let root;
async function open(tab = 'general') {
  useStore.setState({ showAdmin: true, adminTab: tab, user: { id: 'u1', username: 'me', isAdmin: false } });
  root = createRoot(document.getElementById('root'));
  await React.act(async () => { root.render(React.createElement(AdminPanel)); });
}
afterEach(async () => {
  await React.act(async () => root?.unmount());
  root = null;
  document.querySelectorAll('[data-test-overlay]').forEach(el => el.remove());
});
// Escape as the browser sends it, at whatever has focus, then the turn the panel decides in.
async function escape(target = document.activeElement || document.body) {
  await React.act(async () => {
    target.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 5));
  });
}
const isOpen = () => useStore.getState().showAdmin;
const settingsSearch = () => document.querySelector('input[placeholder="admin.search.placeholder"]') ?? [...document.querySelectorAll('input')].find(i => i.type !== 'checkbox');

describe('Escape in Settings (#866)', () => {
  test('closes Settings', async () => {
    await open();
    assert.equal(isOpen(), true);
    await escape(document.body);
    assert.equal(isOpen(), false);
  });

  test('in the search field: clears it, then leaves it, then closes Settings', async () => {
    await open();
    const search = settingsSearch();
    assert.ok(search, 'precondition: the Settings search field');
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    await React.act(async () => {
      search.focus();
      setValue.call(search, 'theme');
      search.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await escape(search);
    assert.equal(search.value, '', 'the query is cleared');
    assert.equal(document.activeElement, search, 'and the field keeps focus');
    assert.equal(isOpen(), true);
    await escape(search);
    assert.notEqual(document.activeElement, search, 'the empty field is left');
    assert.equal(isOpen(), true, 'without closing Settings');
    await escape(document.body);
    assert.equal(isOpen(), false);
  });

  test('cancels a shortcut being recorded, and Settings stays open', async () => {
    await open('shortcuts');
    const record = document.querySelector('button[title="admin.shortcuts.description"]');
    assert.ok(record, 'precondition: a record button');
    await React.act(async () => { record.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    assert.ok(document.querySelector('button[title="common.cancel"]'), 'precondition: recording');
    await escape(record);
    assert.equal(document.querySelector('button[title="common.cancel"]'), null, 'recording cancelled');
    assert.equal(isOpen(), true, 'Settings is still open');
    await escape(document.body);
    assert.equal(isOpen(), false, 'the next Escape closes it');
  });

  test('a dialog open inside Settings keeps it open', async () => {
    await open();
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.dataset.testOverlay = '';
    document.body.appendChild(dialog);
    await escape(document.body);
    assert.equal(isOpen(), true);
  });
});
