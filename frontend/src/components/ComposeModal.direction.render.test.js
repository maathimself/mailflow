// The composer's text direction buttons (#765), on the toolbar as it renders, with the editor
// the composer builds. What the direction does to the document is in editorDirection.editor.test.js.

import { test, describe, after, afterEach } from 'node:test';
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
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' };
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
  window: dom.window, document: dom.window.document,
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  localStorage: dom.window.localStorage, CustomEvent: dom.window.CustomEvent,
  Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
  getComputedStyle: dom.window.getComputedStyle, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
dom.window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });
window.Range.prototype.getClientRects = () => [];
window.Range.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, right: 0, bottom: 0 });
HTMLElement.prototype.scrollIntoView = () => {};

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { RichToolbar, createComposeExtensions } = await import('./ComposeModal.jsx');
const { Editor } = await import('@tiptap/core');

const LTR = 'compose.toolbar.directionLtr';
const RTL = 'compose.toolbar.directionRtl';

let root;
let editor;
async function toolbar(content, { isMobile = false } = {}) {
  const element = document.createElement('div');
  document.body.appendChild(element);
  editor = new Editor({ element, extensions: createComposeExtensions(''), content });
  root = createRoot(document.getElementById('root'));
  await React.act(async () => root.render(React.createElement(RichToolbar, { editor, isMobile })));
  if (isMobile) await press('compose.toolbar.moreFormatting');
}
const button = title => document.querySelector(`#root button[title="${title}"]`);
async function press(title) {
  assert.ok(button(title), `the ${title} button is on the toolbar`);
  await React.act(async () => button(title).dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true })));
}
// A toolbar button that is on has the hover background; one that is off has none.
const lit = title => button(title).style.background === 'var(--bg-hover)';
// StarterKit keeps an empty paragraph after a list that ends the document.
const sent = () => editor.getHTML().replace(/<p><\/p>$/, '');

afterEach(async () => {
  await React.act(async () => root.unmount());
  editor.destroy();
  editor.options.element.remove();
});
after(() => dom.window.close());

for (const isMobile of [false, true]) {
  describe(`text direction buttons on ${isMobile ? 'the phone' : 'the desktop'} toolbar`, () => {
    test('neither is on, and nothing is written, until one is pressed', async () => {
      await toolbar('<p>Text</p>', { isMobile });
      assert.equal(lit(LTR), false);
      assert.equal(lit(RTL), false);
      assert.equal(editor.getHTML(), '<p>Text</p>');
    });

    test('Right to left sets the paragraph right to left and turns on', async () => {
      await toolbar('<p>Text</p>', { isMobile });
      await press(RTL);
      assert.equal(editor.getHTML(), '<p dir="rtl">Text</p>');
      assert.equal(lit(RTL), true);
      assert.equal(lit(LTR), false);
    });

    test('Left to right sets it back and takes over', async () => {
      await toolbar('<p dir="rtl">Text</p>', { isMobile });
      await press(LTR);
      assert.equal(editor.getHTML(), '<p dir="ltr">Text</p>');
      assert.equal(lit(LTR), true);
      assert.equal(lit(RTL), false);
    });

    test('a right-to-left paragraph with no alignment of its own shows as aligned right', async () => {
      await toolbar('<p>Text</p>', { isMobile });
      assert.equal(lit('Align left'), true);
      assert.equal(lit('Align right'), false);
      await press(RTL);
      assert.equal(lit('Align left'), false);
      assert.equal(lit('Align right'), true);
    });

    test('an alignment it was given still shows as that alignment', async () => {
      await toolbar('<p dir="rtl" style="text-align: left;">Text</p>', { isMobile });
      assert.equal(lit('Align left'), true);
      assert.equal(lit('Align right'), false);
      await press('Align center');
      assert.equal(lit('Align left'), false);
      assert.equal(lit('Align center'), true);
      assert.equal(lit('Align right'), false);
    });

    test('a list made after picking Right to left has its bullets on the right', async () => {
      await toolbar('<p>Text</p>', { isMobile });
      await press(RTL);
      await press('Bullet list');
      assert.equal(sent(), '<ul dir="rtl"><li><p dir="rtl">Text</p></li></ul>');
    });
  });
}
