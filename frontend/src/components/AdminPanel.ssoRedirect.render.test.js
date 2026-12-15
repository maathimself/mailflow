// Render test for the OIDC callback the SSO tab shows (#893). The backend sends providers a
// callback built from APP_URL, so the tab must show that one, not the address it is open at:
// an admin who copied the browser address registered a callback the backend never sent.
//
// Same loader hooks as ProfileModal.render.test.js: node --test cannot parse JSX, and
// react-i18next is stubbed so t() returns its key.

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
const { api } = await import('../utils/api.js');
const AdminPanel = (await import('./AdminPanel.jsx')).default;

const PROVIDER = { id: 'p1', name: 'Pocket ID', slug: 'pocket', issuer_url: 'https://id.example.invalid', enabled: true };
const text = () => document.getElementById('root').textContent;
let root;
afterEach(() => React.act(async () => root.unmount()));

async function openSso(list) {
  api.admin.oidc.getProviders = async () => list;
  api.admin.getSettings = async () => ({ settings: {} });
  useStore.setState({ user: { id: 'u1', isAdmin: true }, accounts: [], adminTab: 'sso' });
  root = createRoot(document.getElementById('root'));
  await React.act(async () => { root.render(React.createElement(AdminPanel)); });
  await React.act(async () => {});
}

describe('SSO tab: the callback address (#893)', () => {
  test('shows the callback under APP_URL and says the page is open elsewhere', async () => {
    await openSso({ providers: [PROVIDER], redirectBase: 'http://umbrel.local:3395' });
    assert.ok(text().includes('http://umbrel.local:3395/auth/oidc/pocket/callback'));
    assert.ok(!text().includes('https://mail.example.invalid/auth/oidc/'));
    assert.ok(document.querySelector('[data-testid="sso-app-url-mismatch"]'));
  });

  test('no note when APP_URL is where the page is open', async () => {
    await openSso({ providers: [PROVIDER], redirectBase: 'https://mail.example.invalid' });
    assert.ok(text().includes('https://mail.example.invalid/auth/oidc/pocket/callback'));
    assert.equal(document.querySelector('[data-testid="sso-app-url-mismatch"]'), null);
  });

  test('falls back to the page address when the backend reports no APP_URL', async () => {
    await openSso({ providers: [PROVIDER] });
    assert.ok(text().includes('https://mail.example.invalid/auth/oidc/pocket/callback'));
    assert.equal(document.querySelector('[data-testid="sso-app-url-mismatch"]'), null);
  });
});
