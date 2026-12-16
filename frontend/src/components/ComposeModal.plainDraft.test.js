import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { setImmediate } from 'node:timers';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('react-i18next/dist/es/index.js') || url.endsWith('/react-i18next')) {
    return { format: 'module', shortCircuit: true, source: [
      'export const useTranslation = () => ({ t: (key) => key, i18n: { language: "en", changeLanguage: () => {} } });',
      'export const initReactI18next = { type: "3rdParty", init: () => {} };',
      'export const Trans = ({ children }) => children ?? null;',
      'export const I18nextProvider = ({ children }) => children ?? null;',
      'export default { useTranslation, initReactI18next };',
    ].join('\n') };
  }
  if (url.endsWith('.json')) return { format: 'module', shortCircuit: true,
    source: `export default ${readFileSync(new URL(url), 'utf8')}` };
  if (url.endsWith('.jsx')) {
    const code = transform(readFileSync(new URL(url), 'utf8'), {
      transforms: ['jsx'], jsxRuntime: 'automatic', filePath: url,
    }).code;
    return { format: 'module', shortCircuit: true, source: code.replaceAll('import.meta.env', 'globalThis.__VITE_ENV__') };
  }
  if (url.startsWith('file:') && url.endsWith('.js')) {
    const code = readFileSync(new URL(url), 'utf8');
    if (code.includes('import.meta.env')) return { format: 'module', shortCircuit: true,
      source: code.replaceAll('import.meta.env', 'globalThis.__VITE_ENV__') };
  }
  return nextLoad(url, context);
} });

const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid', pretendToBeVisual: true });
Object.assign(globalThis, { window: dom.window, document: dom.window.document,
  localStorage: dom.window.localStorage,
  CustomEvent: dom.window.CustomEvent, Node: dom.window.Node, Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement, DOMParser: dom.window.DOMParser,
  MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true, __VITE_ENV__: { MODE: 'test', PROD: true } });
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.matchMedia = dom.window.matchMedia;
globalThis.requestAnimationFrame = cb => setTimeout(() => cb(Date.now()), 0);
globalThis.cancelAnimationFrame = id => clearTimeout(id);

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { useStore } = await import('../store/index.js');
const ComposeModal = (await import('./ComposeModal.jsx')).default;


// A text/plain draft saved by another client has to keep its line breaks in the rich text editor.

const requests = [];
globalThis.fetch = async (url, options) => {
  const path = String(url);
  if (path.endsWith('/mail/draft')) { requests.push(['draft', JSON.parse(options.body)]); return { ok: true, status: 200, json: async () => ({ uid: 6, folder: 'Drafts' }) }; }
  if (path.endsWith('/mail/send')) { requests.push(['send', JSON.parse(options.body)]); return { ok: true, status: 200, json: async () => ({ messageId: '<x@y>' }) }; }
  return { ok: true, status: 200, json: async () => ({}) };
};
const ACCOUNTS = [{ id: 'a', email_address: 'a@example.test', aliases: [] }];
const PLAIN = 'Hello,\r\n\r\nfirst line\r\nsecond line\r\n\r\na < b <b>not bold</b>\r\n';
const draft = (extra) => ({ accountId: 'a', draftUid: 5, draftFolder: 'Drafts', to: ['to@example.test'],
  subject: 's', signature: '', ...extra });

async function mount(composeData) {
  requests.length = 0;
  useStore.setState({ accounts: ACCOUNTS, plaintextEmail: false, composing: true, prepareComposeSwitch: null, composeData });
  const root = createRoot(document.getElementById('root'));
  await React.act(async () => root.render(React.createElement(ComposeModal)));
  await React.act(async () => { await new Promise(r => setImmediate(r)); });
  return root;
}
const unmount = root => React.act(async () => root.unmount());
const editorEl = () => document.querySelector('.ProseMirror');
const paragraphs = () => [...editorEl().querySelectorAll('p')].map(p => p.innerHTML.replace(/<br class="ProseMirror-trailingBreak">/, ''));

test('a plain-text draft keeps paragraphs and line breaks, and shows markup as text', async () => {
  const root = await mount(draft({ body: PLAIN, bodyIsHtml: false }));
  try {
    assert.deepEqual(paragraphs(), ['Hello,', '', 'first line<br>second line', '', 'a &lt; b &lt;b&gt;not bold&lt;/b&gt;']);
    const button = [...document.querySelectorAll('button')].find(b => b.textContent.includes('compose.send'));
    await React.act(async () => { button.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    await React.act(async () => { await new Promise(r => setImmediate(r)); });
    const [, sent] = requests.find(([kind]) => kind === 'send');
    assert.equal(sent.bodyIsHtml, true);
    assert.match(sent.body, /first line<br>second line/);
  } finally { await unmount(root); }
});

test('an HTML draft is loaded as it is', async () => {
  const root = await mount(draft({ body: '<p>one<br>two</p><p><strong>bold</strong></p>', bodyIsHtml: true }));
  try {
    assert.deepEqual(paragraphs(), ['one<br>two', '<strong>bold</strong>']);
  } finally { await unmount(root); }
});

test('merely opening a plain-text draft does not save over it', async () => {
  const root = await mount(draft({ body: PLAIN, bodyIsHtml: false }));
  try {
    await React.act(async () => { await useStore.getState().prepareComposeSwitch?.(); });
    assert.deepEqual(requests.filter(([kind]) => kind === 'draft'), []);
  } finally { await unmount(root); }
});
