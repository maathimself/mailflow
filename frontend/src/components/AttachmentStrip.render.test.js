// Render test for the attachment strip's collapsed long list (#653).
//
// Same loader hooks as PasswordInput.render.test.js. The i18n stub hands back keys, with the count.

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
        'export const useTranslation = () => ({ t: (k, o) => (o && o.count != null ? `${k}:${o.count}` : k), i18n: { language: "en", changeLanguage: () => {} } });',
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
globalThis.requestAnimationFrame ??= cb => setTimeout(() => cb(Date.now()), 0);
globalThis.cancelAnimationFrame ??= id => clearTimeout(id);
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };


const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { default: AttachmentStrip, COLLAPSE_ABOVE, SHOWN_COLLAPSED } = await import('./AttachmentStrip.jsx');

const file = (n, filename = `scan-${n}.pdf`) => ({ filename, type: 'application/pdf', part: String(n + 1), size: 100 });
let root;
async function mount(attachments) {
  root = createRoot(document.getElementById('root'));
  await React.act(async () => { root.render(React.createElement(AttachmentStrip, { messageId: 'm1', attachments })); });
}
afterEach(async () => { await React.act(async () => root.unmount()); });
const chips = () => [...document.querySelectorAll('button:not([aria-expanded])')].map(b => b.textContent.match(/^[^\d]*?([\w.-]+\.(pdf|exe|html|jpg))/)?.[1]);
const toggle = () => document.querySelector('button[aria-expanded]');
const downloadAll = () => [...document.querySelectorAll('a')].find(a => a.textContent.includes('message.downloadAll'));

describe('a long attachment list (#653)', () => {
  test('up to the threshold every file shows, with no toggle', async () => {
    await mount(Array.from({ length: COLLAPSE_ABOVE }, (_, i) => file(i)));
    assert.equal(chips().length, COLLAPSE_ABOVE);
    assert.equal(toggle(), null);
  });

  test('above it, the first few show, with Show all and Download all still there', async () => {
    const list = Array.from({ length: COLLAPSE_ABOVE + 3 }, (_, i) => file(i));
    await mount(list);
    assert.deepEqual(chips(), list.slice(0, SHOWN_COLLAPSED).map(f => f.filename));
    assert.equal(toggle().getAttribute('aria-expanded'), 'false');
    assert.equal(toggle().textContent, `message.attachmentsShowAll:${list.length}`);
    assert.ok(downloadAll(), 'Download all stays reachable');
    assert.equal(document.body.textContent.includes(`message.attachment:${list.length}`), true, 'the count is of every file');

    await React.act(async () => { toggle().dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    assert.deepEqual(chips(), list.map(f => f.filename));
    assert.equal(toggle().getAttribute('aria-expanded'), 'true');
    assert.equal(toggle().textContent, 'message.attachmentsShowLess');

    await React.act(async () => { toggle().dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    assert.equal(chips().length, SHOWN_COLLAPSED);
  });

  test('a risky file is never behind the toggle', async () => {
    const list = Array.from({ length: COLLAPSE_ABOVE + 3 }, (_, i) => file(i));
    list[COLLAPSE_ABOVE + 1] = file(COLLAPSE_ABOVE + 1, 'invoice.pdf.exe');
    list[COLLAPSE_ABOVE] = file(COLLAPSE_ABOVE, 'login.html');
    await mount(list);
    assert.deepEqual(chips(), [...list.slice(0, SHOWN_COLLAPSED).map(f => f.filename), 'login.html', 'invoice.pdf.exe']);
  });
});
