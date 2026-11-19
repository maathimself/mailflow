// Render test for ComposeModal's draft autosave (#413).
//
// The autosave rules are unit-tested in utils/draftAutosave.test.js, but whether a draft counts
// as dirty depends on the live TipTap editor, which rewrites the HTML it loads. That only shows
// up with the real component mounted, so this mounts it the same way the other render tests do.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';
import { CellSelection, TableMap } from '@tiptap/pm/tables';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('react-i18next/dist/es/index.js') || url.endsWith('/react-i18next')) {
      return { format: 'module', shortCircuit: true, source: [
        // Keys stand in for text. The one string that wraps another (the AI panel's error) shows
        // what it wraps, so a test can tell which error it is.
        'export const useTranslation = () => ({ t: (k, o) => (o?.message ? `${k} ${o.message}` : k), i18n: { language: "en", changeLanguage: () => {} } });',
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
  window: dom.window, document: dom.window.document,
  localStorage: dom.window.localStorage, CustomEvent: dom.window.CustomEvent,
  Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
  requestAnimationFrame: callback => setTimeout(callback, 0),
  cancelAnimationFrame: id => clearTimeout(id),
  getComputedStyle: dom.window.getComputedStyle, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
dom.window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
// jsdom has no text layout; editor focus and table insertion ask for range geometry.
dom.window.Range.prototype.getClientRects = () => [];
dom.window.Range.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 });
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });

let visibility = 'visible';
Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { useStore } = await import('../store/index.js');
const { api } = await import('../utils/api.js');
const ComposeModal = (await import('./ComposeModal.jsx')).default;

// A draft as Gmail saves it. TipTap loads this as <p> paragraphs, so its getHTML() never
// matches the stored string even when nobody has touched it.
const GMAIL_DRAFT = '<div dir="ltr">Hi Bob,<div><br></div><div>The contract is attached.</div></div>';

const saved = [];

describe('composer context menu', () => {
  const clickAction = id => React.act(async () => {
    const button = document.querySelector(`.composer-context-menu button[data-action="${id}"]`);
    assert.ok(button, `${id} is available`);
    button.click();
  });
  const openMenu = target => React.act(async () => {
    target.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 }));
  });
  const richTarget = () => document.querySelector('.ProseMirror');
  const select = (editor, from, to) => React.act(async () => { editor.commands.setTextSelection({ from, to }); });
  const clipboard = value => Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value });
  const originalClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard');
  for (const plain of [false, true]) test(`Shift+right-click stays native in ${plain ? 'plain text' : 'rich text'}`, async () => {
    const close = await openDraft({ plaintextEmail: plain, body: plain ? 'Hello' : '<p>Hello</p>' });
    try {
      const target = plain ? document.querySelector('textarea[placeholder="compose.bodyPh"]') : richTarget();
      let event;
      await React.act(async () => {
        event = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true });
        target.dispatchEvent(event);
      });
      assert.equal(event.defaultPrevented, false);
      assert.equal(document.querySelectorAll('.composer-context-menu').length, 0);
      await openMenu(target);
      assert.equal(document.querySelector('.composer-context-menu').lastElementChild.textContent, 'compose.context.nativeMenuHint');
      await React.act(async () => target.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true })));
      assert.equal(document.querySelectorAll('.composer-context-menu').length, 0);
    } finally { await close(); }
  });

  test('the composer menu setting disables the custom menu immediately', async () => {
    useStore.setState({ composerContextMenuEnabled: true });
    const close = await openDraft({ plaintextEmail: false, body: '<p>Hello</p>' });
    try {
      await openMenu(richTarget());
      await React.act(async () => useStore.setState({ composerContextMenuEnabled: false }));
      assert.equal(document.querySelectorAll('.composer-context-menu').length, 0);
      const event = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      await React.act(async () => richTarget().dispatchEvent(event));
      assert.equal(event.defaultPrevented, false);
      assert.equal(document.querySelectorAll('.composer-context-menu').length, 0);
    } finally { await close(); useStore.setState({ composerContextMenuEnabled: true }); }
  });

  test('superscript, subscript and indent stay available in More with the context menu disabled', async () => {
    useStore.setState({ composerContextMenuEnabled: false });
    const close = await openDraft({ plaintextEmail: false, body: '<p>Hello</p>' });
    try {
      const editor = richTarget().editor;
      const selector = '[title="compose.context.superscript"]';
      assert.equal(document.querySelector(selector), null, 'formatting stays out of the main toolbar');
      await React.act(async () => document.querySelector('[aria-label="message.more"]').dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true })));
      await select(editor, 1, 6);
      const press = label => React.act(async () => document.querySelector(`[title="${label}"]`).dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true })));
      await press('compose.context.superscript');
      assert.match(editor.getHTML(), /<sup>Hello<\/sup>/);
      await press('compose.context.subscript');
      assert.match(editor.getHTML(), /<sub>Hello<\/sub>/);
      assert.doesNotMatch(editor.getHTML(), /<sup>/);
      await press('compose.context.indentIncrease');
      assert.match(editor.getHTML(), /margin-left: 40px/);
      await press('compose.context.indentDecrease');
      assert.doesNotMatch(editor.getHTML(), /margin-left: 40px/);
    } finally { await close(); useStore.setState({ composerContextMenuEnabled: true }); }
  });

  test('plain-text Undo and Redo use the focused textarea native history', async () => {
    const close = await openDraft({ plaintextEmail: true, body: 'Native typing' });
    const original = document.execCommand;
    try {
      const target = document.querySelector('textarea[placeholder="compose.bodyPh"]');
      const commands = [];
      document.execCommand = command => {
        assert.equal(document.activeElement, target);
        commands.push(command);
        const value = command === 'undo' ? 'Browser undo result' : 'Browser redo result';
        Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(target, value);
        target.dispatchEvent(new window.Event('input', { bubbles: true }));
        return true;
      };
      await openMenu(target); await clickAction('undo');
      assert.equal(target.value, 'Browser undo result');
      await openMenu(target); await clickAction('redo');
      assert.equal(target.value, 'Browser redo result');
      assert.deepEqual(commands, ['undo', 'redo']);
      await hideTab();
      assert.equal(saved.at(-1).body, 'Browser redo result');
    } finally {
      if (original) document.execCommand = original; else delete document.execCommand;
      await close();
    }
  });

  test('plain-text paste joins native history, and Select All does not rewrite the value', async () => {
    const close = await openDraft({ plaintextEmail: true, body: 'Hello world' });
    const original = document.execCommand;
    try {
      const target = document.querySelector('textarea[placeholder="compose.bodyPh"]');
      target.setSelectionRange(6, 11);
      clipboard({ readText: async () => 'native paste' });
      const commands = [];
      document.execCommand = (command, showUI, value) => {
        commands.push([command, showUI, value]);
        assert.equal(document.activeElement, target);
        assert.equal(target.selectionStart, 6);
        assert.equal(target.selectionEnd, 11);
        Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(target, 'Hello native paste');
        target.dispatchEvent(new window.Event('input', { bubbles: true }));
        return true;
      };
      await openMenu(target); await clickAction('paste');
      assert.deepEqual(commands, [['insertText', false, 'native paste']]);
      let inputEvents = 0;
      target.addEventListener('input', () => inputEvents++);
      await openMenu(target); await clickAction('selectAll');
      assert.equal(inputEvents, 0);
      assert.equal(target.value, 'Hello native paste');
      assert.equal(target.selectionStart, 0);
      assert.equal(target.selectionEnd, target.value.length);
    } finally {
      if (original) document.execCommand = original; else delete document.execCommand;
      await close();
    }
  });
  after(() => {
    if (originalClipboard) Object.defineProperty(globalThis.navigator, 'clipboard', originalClipboard);
    else delete globalThis.navigator.clipboard;
  });

  test('formats the original selection and Normal clears its formatting', async () => {
    const close = await openDraft({ plaintextEmail: false, body: '<p>Hello world</p>' });
    try {
      const editor = richTarget().editor;
      await select(editor, 1, 6);
      await openMenu(richTarget());
      assert.equal(document.querySelector('[data-action="ai"]'), null);
      assert.equal(document.querySelector('[data-action="cut"]').disabled, false);
      await clickAction('format');
      await clickAction('bold');
      assert.match(editor.getHTML(), /<strong>Hello<\/strong> world/);
      await openMenu(richTarget());
      await clickAction('format');
      await clickAction('normal');
      assert.doesNotMatch(editor.getHTML(), /<strong>/);
      assert.equal(editor.getText(), 'Hello world');
    } finally { await close(); }
  });

  test('superscript, subscript, font size and indentation survive HTML parsing', async () => {
    const close = await openDraft({ plaintextEmail: false, body: '<p>Hello world</p>' });
    try {
      const editor = richTarget().editor;
      await select(editor, 1, 6);
      for (const action of ['superscript', 'subscript', 'fontIncrease', 'indentIncrease']) {
        await openMenu(richTarget()); await clickAction('format'); await clickAction(action);
      }
      let html = editor.getHTML();
      assert.match(html, /<sub>/);
      assert.doesNotMatch(html, /<sup>/);
      assert.match(html, /font-size: 16px/);
      assert.match(html, /margin-left: 40px/);
      await React.act(async () => { editor.commands.setContent(html); });
      html = editor.getHTML();
      assert.match(html, /<sub>/);
      assert.match(html, /margin-left: 40px/);
      await select(editor, 1, 6);
      await openMenu(richTarget()); await clickAction('format'); await clickAction('indentDecrease');
      assert.doesNotMatch(editor.getHTML(), /margin-left: 40px/);
    } finally { await close(); }
  });

  test('list, justification and history actions execute editor commands', async () => {
    const close = await openDraft({ plaintextEmail: false, body: '<p>Hello</p>' });
    try {
      const editor = richTarget().editor;
      await select(editor, 1, 6);
      await openMenu(richTarget()); await clickAction('format'); await clickAction('numbering');
      assert.match(editor.getHTML(), /<ol>/);
      await openMenu(richTarget()); await clickAction('justify'); await clickAction('align-center');
      assert.match(editor.getHTML(), /text-align: center/);
      await openMenu(richTarget()); await clickAction('undo');
      assert.doesNotMatch(editor.getHTML(), /text-align: center/);
      await openMenu(richTarget()); await clickAction('redo');
      assert.match(editor.getHTML(), /text-align: center/);
    } finally { await close(); }
  });

  test('Cut deletes only after copying succeeds', async () => {
    const close = await openDraft({ plaintextEmail: false, body: '<p>Hello world</p>' });
    try {
      const editor = richTarget().editor;
      await select(editor, 1, 6);
      clipboard({ writeText: async () => { throw new Error('denied'); } });
      await openMenu(richTarget()); await clickAction('cut');
      assert.equal(editor.getText(), 'Hello world');
      const copied = [];
      clipboard({ writeText: async value => copied.push(value) });
      await openMenu(richTarget()); await clickAction('cut');
      assert.deepEqual(copied, ['Hello']);
      assert.equal(editor.getText(), ' world');
    } finally { await close(); }
  });

  test('Paste as Text and Paste as Quote keep markup literal', async () => {
    const close = await openDraft({ plaintextEmail: false, body: '<p>Original</p>' });
    try {
      const editor = richTarget().editor;
      clipboard({ readText: async () => '<b>Literal</b>\nSecond line' });
      await select(editor, 1, 9);
      await openMenu(richTarget()); await clickAction('pasteText');
      assert.equal(editor.getText({ blockSeparator: '\n' }), '<b>Literal</b>\nSecond line');
      assert.doesNotMatch(editor.getHTML(), /<b>|<strong>/);
      await React.act(async () => { editor.commands.selectAll(); });
      await openMenu(richTarget()); await clickAction('pasteQuote');
      assert.match(editor.getHTML(), /<blockquote>/);
      assert.match(editor.getHTML(), /&lt;b&gt;Literal&lt;\/b&gt;/);
    } finally { await close(); }
  });

  test('Copy preserves rich formatting when the clipboard supports HTML', async () => {
    const close = await openDraft({ plaintextEmail: false, body: '<p><strong>Hello</strong> world</p>' });
    const originalItem = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem');
    try {
      Object.defineProperty(globalThis, 'ClipboardItem', { configurable: true, value: class {
        constructor(data) { this.data = data; }
      } });
      const copied = [];
      clipboard({ write: async values => copied.push(...values) });
      await select(richTarget().editor, 1, 6);
      await openMenu(richTarget()); await clickAction('copy');
      assert.equal(await copied[0].data['text/plain'].text(), 'Hello');
      assert.match(await copied[0].data['text/html'].text(), /<strong>Hello<\/strong>/);
      assert.equal(richTarget().editor.getText(), 'Hello world');
    } finally {
      if (originalItem) Object.defineProperty(globalThis, 'ClipboardItem', originalItem);
      else delete globalThis.ClipboardItem;
      await close();
    }
  });

  test('Insert uses the existing file, image and per-message signature controls', async () => {
    const accounts = useStore.getState().accounts;
    useStore.setState({ accounts: accounts.map(account => ({ ...account, signature: '<p>My signature</p>', signature_enabled: true })) });
    const close = await openDraft({ plaintextEmail: false, body: '<p>Hello</p>' });
    try {
      const opened = [];
      document.querySelector('input[type="file"][multiple]').click = () => opened.push('file');
      document.querySelector('input[type="file"][accept="image/*"]').click = () => opened.push('image');
      await openMenu(richTarget()); await clickAction('insert'); await clickAction('file');
      await openMenu(richTarget()); await clickAction('insert'); await clickAction('image');
      assert.deepEqual(opened, ['file', 'image']);
      await openMenu(richTarget()); await clickAction('insert'); await clickAction('signature');
      assert.equal(document.querySelector('button[aria-label="compose.insertSignature"]').getAttribute('aria-pressed'), 'false');
    } finally { await close(); useStore.setState({ accounts }); }
  });

  test('AI appears only when enabled and invokes the existing writing assistant', async () => {
    const realStatus = api.ai.status;
    const realChat = api.ai.chat;
    const requests = [];
    api.ai.status = async () => ({ enabled: true, features: { compose: true } });
    api.ai.chat = async messages => { requests.push(messages); return 'Improved'; };
    const close = await openDraft({ plaintextEmail: false, body: '<p>Hello</p>' });
    try {
      await openMenu(richTarget()); await clickAction('ai'); await clickAction('improve');
      assert.equal(requests.length, 1);
      assert.equal(requests[0][1].content, 'Hello');
      assert.ok([...document.querySelectorAll('button')].some(button => button.textContent === 'compose.toolbar.aiApply'));
    } finally { await close(); api.ai.status = realStatus; api.ai.chat = realChat; }
  });

  test('rich paste is sanitized and an outstanding read cannot overwrite later edits', async () => {
    const close = await openDraft({ plaintextEmail: false, body: '<p>Original</p>' });
    try {
      const editor = richTarget().editor;
      clipboard({ read: async () => [{ types: ['text/html'], getType: async () => new Blob(['<p><strong>Safe</strong><script>alert(1)</script></p>']) }] });
      await select(editor, 1, 9);
      await openMenu(richTarget()); await clickAction('paste');
      assert.match(editor.getHTML(), /<strong>Safe<\/strong>/);
      assert.doesNotMatch(editor.getHTML(), /script|alert/);
      let finish;
      clipboard({ readText: () => new Promise(resolve => { finish = resolve; }) });
      await openMenu(richTarget()); await clickAction('pasteText');
      await React.act(async () => { editor.commands.insertContent('later'); });
      const later = editor.getHTML();
      await React.act(async () => { finish('stale clipboard'); });
      assert.equal(editor.getHTML(), later);
    } finally { await close(); }
  });

  test('Insert opens the existing table, link and typography pickers', async () => {
    const close = await openDraft({ plaintextEmail: false, body: '<p>Hello</p>' });
    try {
      const editor = richTarget().editor;
      await select(editor, 1, 6);
      await openMenu(richTarget()); await clickAction('insert'); await clickAction('table');
      assert.equal(document.querySelectorAll('.table-insert-grid button').length, 64);
      await React.act(async () => { document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
      await openMenu(richTarget()); await clickAction('insert'); await clickAction('link');
      assert.ok(document.querySelector('input[placeholder="https://..."]'));
      await openMenu(richTarget()); await clickAction('format'); await clickAction('font');
      assert.ok([...document.querySelectorAll('select')].some(select => [...select.options].some(option => option.textContent === 'compose.toolbar.fontDefault')));
      assert.deepEqual({ from: editor.state.selection.from, to: editor.state.selection.to }, { from: 1, to: 6 });
    } finally { await close(); }
  });

  test('plain-text paste and quote update the actual composer body', async () => {
    const close = await openDraft({ plaintextEmail: true, body: 'Hello world' });
    try {
      const target = document.querySelector('textarea[placeholder="compose.bodyPh"]');
      target.setSelectionRange(6, 11);
      clipboard({ readText: async () => 'quoted\ntext' });
      await openMenu(target);
      assert.equal(document.querySelector('[data-action="format"]').disabled, true);
      assert.equal(document.querySelector('[data-action="source"]').disabled, true);
      await clickAction('pasteQuote');
      assert.equal(target.value, 'Hello > quoted\n> text');
      await hideTab();
      assert.equal(saved.at(-1).body, target.value);
    } finally { await close(); }
  });

  test('Source toggles HTML mode and offers text editing without rich formatting', async () => {
    const close = await openDraft({ plaintextEmail: false, body: '<p>Original</p>' });
    try {
      await openMenu(richTarget()); await clickAction('source');
      const target = [...document.querySelectorAll('textarea')].find(el => el.value.includes('<p>Original</p>'));
      assert.ok(target);
      await openMenu(target);
      assert.equal(document.querySelector('[data-action="format"]').disabled, true);
      assert.equal(document.querySelector('[data-action="source"]').getAttribute('aria-checked'), 'true');
      await clickAction('selectAll');
      assert.equal(target.selectionEnd, target.value.length);
      clipboard({ readText: async () => '<p>Updated</p>' });
      await openMenu(target); await clickAction('pasteText');
      assert.equal(target.value, '<p>Updated</p>');
      await openMenu(target); await clickAction('source');
      assert.equal(richTarget().editor.getText(), 'Updated');
    } finally { await close(); }
  });

  test('keyboard submenus, Escape and outside dismissal preserve the draft', async () => {
    const close = await openDraft({ plaintextEmail: false, body: '<p>Unchanged</p>' });
    try {
      await openMenu(richTarget());
      const format = document.querySelector('[data-action="format"]');
      await React.act(async () => { format.focus(); format.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); });
      assert.equal(document.activeElement.dataset.action, 'font');
      await React.act(async () => { document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })); });
      assert.equal(document.activeElement, format);
      await React.act(async () => { format.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
      assert.equal(document.querySelector('.composer-context-menu'), null);
      await openMenu(richTarget());
      await React.act(async () => { document.body.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true })); });
      assert.equal(document.querySelector('.composer-context-menu'), null);
      await hideTab();
      assert.equal(saved.length, 0);
    } finally { await close(); }
  });
});

describe('table context menu', () => {
  const BODY = '<p>Before</p><table border="1" cellpadding="2" cellspacing="0"><tr><td>A</td><td>B</td><td>C</td></tr><tr><td>D</td><td>E</td><td>F</td></tr><tr><td>G</td><td>H</td><td>I</td></tr></table><p>After</p>';
  const info = editor => {
    let result;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'table' && !result) result = { node, pos, map: TableMap.get(node) };
    });
    return result;
  };
  const cell = (editor, row, col) => {
    const table = info(editor);
    const offset = table.map.map[row * table.map.width + col];
    return { node: table.node.nodeAt(offset), pos: table.pos + 1 + offset };
  };
  const selectCells = (editor, top, left, bottom = top, right = left) => React.act(async () => {
    editor.view.dispatch(editor.state.tr.setSelection(CellSelection.create(editor.state.doc, cell(editor, top, left).pos, cell(editor, bottom, right).pos)));
  });
  const open = (editor, row = 0, col = 0) => React.act(async () => {
    const target = editor.view.nodeDOM(cell(editor, row, col).pos);
    target.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 }));
  });
  const click = id => React.act(async () => {
    const button = document.querySelector(`.composer-context-menu [data-action="${id}"]`);
    assert.ok(button, `${id} exists`);
    assert.equal(button.disabled, false, `${id} is enabled`);
    button.click();
  });
  const action = async (editor, group, id, row = 0, col = 0) => {
    await open(editor, row, col); await click('table-menu');
    if (group) await click(group);
    await click(id);
  };
  const style = node => {
    const element = document.createElement('td'); element.style.cssText = node.attrs.style || ''; return element.style;
  };
  const valid = editor => editor.state.doc.descendants(node => {
    if (node.type.name === 'table') assert.equal(TableMap.get(node).problems, null, 'the table stays rectangular, including spans');
  });
  const field = (label, value) => React.act(async () => {
    const input = [...document.querySelectorAll('.table-insert-field')].find(el => el.querySelector('span').textContent === label).querySelector('input, select');
    const prototype = input.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, value);
    input.dispatchEvent(new window.Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });

  test('Table appears immediately below Emoji only when the click is in a table', async () => {
    const close = await openDraft({ plaintextEmail: false, body: BODY });
    try {
      const editor = document.querySelector('.ProseMirror').editor;
      await React.act(async () => {
        editor.commands.setTextSelection(1);
        editor.view.dom.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      });
      assert.equal(document.querySelector('[data-action="table-menu"]'), null);
      await open(editor, 1, 1);
      const root = document.querySelector('.composer-context-menu');
      assert.deepEqual([...root.querySelectorAll('button')].slice(0, 2).map(button => button.dataset.action), ['emoji', 'table-menu']);
      assert.equal(editor.isActive('table'), true);
    } finally { await close(); }
  });

  test('re-entering a parent keeps its nested submenu mounted and preserves focus', async () => {
    const close = await openDraft({ plaintextEmail: false, body: BODY });
    try {
      const editor = document.querySelector('.ProseMirror').editor;
      await selectCells(editor, 0, 0);
      await open(editor); await click('table-menu'); await click('table-border');
      const panels = [...document.querySelectorAll('.composer-context-menu')];
      assert.equal(panels.length, 3);
      const leaf = document.querySelector('[data-action="border-inside"]');
      await React.act(async () => { leaf.focus(); });
      for (const id of ['table-menu', 'table-border', 'border-inside']) {
        await React.act(async () => {
          document.querySelector(`[data-action="${id}"]`).dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
        });
        assert.deepEqual([...document.querySelectorAll('.composer-context-menu')], panels, 'hovering the same branch must not remove its child panels');
        assert.equal(document.activeElement, leaf, 'hover updates must not move keyboard focus');
      }
    } finally { await close(); }
  });

  test('submenus are measured while hidden and open outside the parent panel border', async () => {
    const close = await openDraft({ plaintextEmail: false, body: BODY });
    const originalObserver = globalThis.ResizeObserver;
    const initialVisibility = [];
    globalThis.ResizeObserver = class {
      observe(element) { if (element.classList.contains('composer-context-menu')) initialVisibility.push(element.style.visibility); }
      disconnect() {}
    };
    try {
      const editor = document.querySelector('.ProseMirror').editor;
      await selectCells(editor, 0, 0);
      await open(editor);
      const panel = document.querySelector('.composer-context-menu');
      panel.getBoundingClientRect = () => ({ left: 100, right: 332, top: 10, bottom: 400, width: 232, height: 390 });
      const trigger = document.querySelector('[data-action="table-menu"]');
      trigger.getBoundingClientRect = () => ({ left: 101, right: 331, top: 50, bottom: 75, width: 230, height: 25 });
      await React.act(async () => { trigger.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true })); });
      const child = document.querySelectorAll('.composer-context-menu')[1];
      assert.equal(child.style.left, '332px', 'the submenu clears the parent panel border');
      assert.equal(child.style.top, '50px');
      assert.equal(child.style.visibility, 'visible');
      assert.deepEqual(initialVisibility, ['hidden', 'hidden'], 'unpositioned panels must not cover the trigger and generate hover events');
    } finally { await close(); globalThis.ResizeObserver = originalObserver; }
  });

  test('shading uses the highlight palette and alignment affects only selected cells', async () => {
    const close = await openDraft({ plaintextEmail: false, body: BODY });
    try {
      const editor = document.querySelector('.ProseMirror').editor;
      await selectCells(editor, 0, 0, 1, 1);
      await open(editor); await click('table-menu'); await click('table-shading');
      await React.act(async () => { document.querySelector('.composer-context-menu button[title="#ffd43b"]').click(); });
      assert.equal(editor.state.selection instanceof CellSelection, true);
      assert.equal(style(cell(editor, 1, 1).node).backgroundColor, 'rgb(255, 212, 59)');
      assert.equal(style(cell(editor, 2, 2).node).backgroundColor, '');
      await action(editor, 'table-align', 'cell-align-bottom-right');
      assert.equal(style(cell(editor, 1, 1).node).verticalAlign, 'bottom');
      assert.equal(style(cell(editor, 1, 1).node).textAlign, 'right');
      assert.equal(cell(editor, 1, 1).node.firstChild.attrs.textAlign, 'right');
      assert.equal(style(cell(editor, 2, 2).node).textAlign, '');
      const html = editor.getHTML();
      await React.act(async () => { editor.commands.setContent(html); });
      assert.equal(style(cell(editor, 1, 1).node).backgroundColor, 'rgb(255, 212, 59)');
      assert.equal(style(cell(editor, 1, 1).node).verticalAlign, 'bottom');
      await selectCells(editor, 0, 0, 1, 1);
      await open(editor); await click('table-menu'); await click('table-shading');
      assert.notEqual(document.querySelector('.composer-context-menu button[title="#ffd43b"]').style.outline, 'none');
      await React.act(async () => { document.querySelector('.composer-context-menu button[title="compose.toolbar.removeHighlight"]').click(); });
      assert.equal(style(cell(editor, 1, 1).node).backgroundColor, '');
      // Reapply for the draft-serialization assertion below.
      await open(editor); await click('table-menu'); await click('table-shading');
      await React.act(async () => { document.querySelector('.composer-context-menu button[title="#ffd43b"]').click(); });
      await hideTab();
      assert.match(saved.at(-1).body, /background-color: rgb\(255, 212, 59\)/);
    } finally { await close(); }
  });

  test('border presets distinguish perimeter and internal edges and mirror shared borders', async () => {
    const close = await openDraft({ plaintextEmail: false, body: BODY });
    try {
      const editor = document.querySelector('.ProseMirror').editor;
      await selectCells(editor, 0, 0, 2, 2);
      await action(editor, 'table-border', 'border-none');
      assert.equal(style(cell(editor, 1, 1).node).borderTopWidth, '0px');
      assert.equal(style(info(editor).node).borderWidth, '0px');
      await action(editor, 'table-border', 'border-outside');
      assert.equal(style(cell(editor, 0, 0).node).borderTopWidth, '1px');
      assert.equal(style(cell(editor, 0, 0).node).borderRightWidth, '0px');
      await action(editor, 'table-border', 'border-inside');
      assert.equal(style(cell(editor, 0, 0).node).borderTopWidth, '0px');
      assert.equal(style(cell(editor, 0, 0).node).borderRightWidth, '1px');
      await action(editor, 'table-border', 'border-all');
      for (const side of ['Top', 'Bottom', 'Left', 'Right']) assert.equal(style(cell(editor, 1, 1).node)[`border${side}Width`], '1px');
      await selectCells(editor, 0, 0);
      await action(editor, 'table-border', 'border-bottom');
      assert.equal(style(cell(editor, 0, 0).node).borderBottomWidth, '0px');
      assert.equal(style(cell(editor, 1, 0).node).borderTopWidth, '0px');
      valid(editor);
    } finally { await close(); }
  });

  test('row and column insertion and deletion retain a valid table', async () => {
    const close = await openDraft({ plaintextEmail: false, body: BODY });
    try {
      const editor = document.querySelector('.ProseMirror').editor;
      for (const [id, width, height] of [['column-left', 4, 3], ['column-right', 5, 3], ['row-above', 5, 4], ['row-below', 5, 5]]) {
        await selectCells(editor, 1, 1);
        await action(editor, 'table-insert', id, 1, 1);
        assert.equal(info(editor).map.width, width); assert.equal(info(editor).map.height, height);
        valid(editor);
      }
      assert.equal(info(editor).node.textContent, 'ABCDEFGHI');
      await selectCells(editor, 1, 1);
      await action(editor, 'table-delete', 'delete-rows', 1, 1);
      assert.equal(info(editor).map.height, 4);
      await selectCells(editor, 1, 1);
      await action(editor, 'table-delete', 'delete-columns', 1, 1);
      assert.equal(info(editor).map.width, 4); valid(editor);
      await action(editor, 'table-delete', 'delete-table', 1, 1);
      assert.equal(info(editor), undefined);
      assert.equal(editor.state.doc.textContent, 'BeforeAfter');
    } finally { await close(); }
  });

  test('single-cell horizontal and vertical splits add local divisions without losing text', async () => {
    const close = await openDraft({ plaintextEmail: false, body: BODY });
    try {
      const editor = document.querySelector('.ProseMirror').editor;
      await selectCells(editor, 1, 1);
      await action(editor, 'table-split-cells', 'split-vertical', 1, 1);
      assert.equal(info(editor).map.width, 4); assert.equal(info(editor).map.height, 3);
      assert.equal(cell(editor, 0, 1).node.attrs.colspan, 2); valid(editor);
      await selectCells(editor, 1, 1);
      await action(editor, 'table-split-cells', 'split-horizontal', 1, 1);
      assert.equal(info(editor).map.width, 4); assert.equal(info(editor).map.height, 4);
      assert.equal(cell(editor, 1, 0).node.attrs.rowspan, 2);
      assert.equal(info(editor).node.textContent, 'ABCDEFGHI'); valid(editor);
    } finally { await close(); }
  });

  test('merged cell splits divide existing spans and retain their contents', async () => {
    const close = await openDraft({ plaintextEmail: false, body: BODY });
    try {
      const editor = document.querySelector('.ProseMirror').editor;
      await selectCells(editor, 0, 0, 1, 1);
      await action(editor, null, 'table-merge');
      assert.equal(cell(editor, 0, 0).node.attrs.colspan, 2);
      assert.equal(cell(editor, 0, 0).node.attrs.rowspan, 2);
      const text = info(editor).node.textContent;
      await action(editor, 'table-split-cells', 'split-horizontal');
      assert.equal(info(editor).map.height, 3);
      assert.equal(cell(editor, 0, 0).node.attrs.rowspan, 1);
      await action(editor, 'table-split-cells', 'split-vertical');
      assert.equal(info(editor).map.width, 3);
      assert.equal(cell(editor, 0, 0).node.attrs.colspan, 1);
      assert.equal(info(editor).node.textContent, text); valid(editor);
    } finally { await close(); }
  });

  test('Split Table preserves spanning cells and all text across the two tables', async () => {
    const body = '<table><tr><td rowspan="3">A</td><td>B</td></tr><tr><td>C</td></tr><tr><td>D</td></tr></table>';
    const close = await openDraft({ plaintextEmail: false, body });
    try {
      const editor = document.querySelector('.ProseMirror').editor;
      await selectCells(editor, 0, 1);
      await open(editor, 0, 1); await click('table-menu');
      assert.equal(document.querySelector('[data-action="table-split"]').disabled, true);
      await selectCells(editor, 1, 1);
      await action(editor, null, 'table-split', 1, 1);
      const tables = [];
      editor.state.doc.forEach(node => { if (node.type.name === 'table') tables.push(node); });
      assert.equal(tables.length, 2);
      assert.equal(TableMap.get(tables[0]).height, 1);
      assert.equal(TableMap.get(tables[1]).height, 2);
      assert.equal(editor.state.doc.textContent, 'ABCD'); valid(editor);
    } finally { await close(); }
  });

  test('Properties opens the existing modal, edits the table and preserves retained contents', async () => {
    const close = await openDraft({ plaintextEmail: false, body: BODY });
    try {
      const editor = document.querySelector('.ProseMirror').editor;
      await selectCells(editor, 1, 1);
      await action(editor, null, 'table-properties', 1, 1);
      assert.ok(document.querySelector('.table-insert-dialog'));
      assert.equal(document.querySelector('.table-insert-dialog h3').textContent, 'compose.tableMenu.properties');
      await field('compose.table.rows', '4'); await field('compose.table.columns', '4');
      await field('compose.table.cellPadding', '6'); await field('compose.table.border', '2');
      await field('compose.table.alignment', 'center'); await field('compose.table.widthUnit', 'px');
      await field('compose.table.width', '480');
      await React.act(async () => { document.querySelector('.table-insert-submit').click(); });
      assert.equal(info(editor).map.width, 4); assert.equal(info(editor).map.height, 4);
      assert.equal(info(editor).node.textContent, 'ABCDEFGHI');
      assert.equal(style(info(editor).node).width, '480px');
      assert.equal(style(cell(editor, 1, 1).node).padding, '6px');
      assert.equal(style(cell(editor, 1, 1).node).borderWidth, '2px');
      assert.equal(info(editor).node.attrs.align, 'center'); valid(editor);
      await selectCells(editor, 1, 1);
      await action(editor, null, 'table-properties', 1, 1);
      await field('compose.table.rows', '2'); await field('compose.table.columns', '2');
      await React.act(async () => {
        document.querySelector('.table-insert-check input').click();
        document.querySelector('.table-insert-submit').click();
      });
      assert.equal(info(editor).map.width, 2); assert.equal(info(editor).map.height, 2);
      assert.equal(info(editor).node.textContent, 'ABDE');
      assert.equal(cell(editor, 0, 0).node.type.name, 'tableHeader'); valid(editor);
      await hideTab();
      assert.match(saved.at(-1).body, /width: 480px/);
    } finally { await close(); }
  });
});

describe('table insertion', () => {
  const press = element => React.act(async () => {
    element.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  });
  const click = element => React.act(async () => { element.click(); });
  const openPicker = () => press(document.querySelector('button[title="compose.toolbar.insertTable"]'));
  const setField = (label, value) => React.act(async () => {
    const field = [...document.querySelectorAll('.table-insert-field')]
      .find(el => el.querySelector('span').textContent === label).querySelector('input, select');
    const prototype = field.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, value);
    field.dispatchEvent(new window.Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
  const tableFrom = html => {
    const wrapper = document.createElement('div');
    wrapper.innerHTML = html;
    return wrapper.querySelector('table');
  };

  test('the quick grid highlights the rectangle and inserts at the saved caret', async () => {
    const close = await openDraft({ plaintextEmail: false, body: '<p>Before after</p>' });
    try {
      const editor = document.querySelector('.ProseMirror').editor;
      await React.act(async () => { editor.commands.setTextSelection(8); });
      await openPicker();
      const cells = document.querySelectorAll('.table-insert-grid button');
      assert.equal(cells.length, 64);
      await React.act(async () => { cells[19].focus(); }); // Four columns by three rows.
      assert.equal(document.querySelectorAll('.table-insert-grid .is-selected').length, 12);
      await React.act(async () => { cells[19].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); });
      assert.equal(document.activeElement, cells[20]);
      await React.act(async () => { cells[19].focus(); });
      await click(cells[19]);
      const table = tableFrom(editor.getHTML());
      assert.equal(table.rows.length, 3);
      assert.equal(table.rows[0].cells.length, 4);
      assert.equal(table.rows[0].cells[0].tagName, 'TH');
      assert.equal(editor.state.doc.firstChild.textContent, 'Before ');
      assert.equal(editor.state.doc.lastChild.textContent, 'after');
      assert.equal(document.querySelector('.table-insert-picker'), null);
    } finally { await close(); }
  });

  test('custom presentation survives HTML round trips and draft saves', async () => {
    const close = await openDraft({ plaintextEmail: false, body: '<p>Draft</p>' });
    try {
      await openPicker();
      await click(document.querySelector('.table-insert-action'));
      assert.ok(document.querySelector('[role="dialog"]'));
      assert.equal(document.activeElement, document.querySelector('.table-insert-dialog input'));
      await React.act(async () => {
        document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
      });
      assert.equal(document.activeElement, document.querySelector('.table-insert-submit'));
      await setField('compose.table.rows', '4');
      await setField('compose.table.columns', '2');
      await setField('compose.table.cellPadding', '6');
      await setField('compose.table.cellSpacing', '4');
      await setField('compose.table.border', '0');
      await setField('compose.table.alignment', 'right');
      await setField('compose.table.widthUnit', 'px');
      await setField('compose.table.width', '498');
      await click(document.querySelector('.table-insert-check input'));
      await React.act(async () => {
        document.querySelector('.table-insert-dialog').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      });
      const editor = document.querySelector('.ProseMirror').editor;
      const assertTable = html => {
        const table = tableFrom(html);
        assert.equal(table.rows.length, 4);
        assert.equal(table.rows[0].cells.length, 2);
        assert.equal(table.querySelector('th'), null);
        assert.equal(table.getAttribute('width'), '498');
        assert.equal(table.style.width, '498px');
        assert.equal(table.style.borderCollapse, 'separate');
        assert.equal(table.style.borderSpacing, '4px');
        assert.equal(table.getAttribute('align'), 'right');
        assert.equal(table.style.marginLeft, 'auto');
        assert.equal(table.getAttribute('cellpadding'), '6');
        assert.equal(table.getAttribute('cellspacing'), '4');
        assert.equal(table.getAttribute('border'), '0');
        assert.equal(table.rows[0].cells[0].style.borderWidth, '0px');
        assert.equal(table.rows[0].cells[0].style.padding, '6px');
      };
      assertTable(editor.getHTML());
      await React.act(async () => { editor.commands.setContent(editor.getHTML()); });
      assertTable(editor.getHTML());
      await hideTab();
      assertTable(saved.at(-1).body);
    } finally { await close(); }
  });

  test('cancel and Escape leave the message unchanged', async () => {
    const close = await openDraft({ plaintextEmail: false, body: '<p>Unchanged</p>' });
    try {
      const editor = document.querySelector('.ProseMirror').editor;
      const original = editor.getHTML();
      await openPicker();
      await click(document.querySelector('.table-insert-action'));
      await click(document.querySelector('.table-insert-footer button'));
      assert.equal(editor.getHTML(), original);
      await openPicker();
      await React.act(async () => {
        document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      assert.equal(document.querySelector('.table-insert-picker'), null);
      assert.equal(editor.getHTML(), original);
      await hideTab();
      assert.equal(saved.length, 0);
    } finally { await close(); }
  });

  test('the picker still offers removal from inside an existing table', async () => {
    const close = await openDraft({ plaintextEmail: false, body: '<table><tr><td>Existing cell</td></tr></table>' });
    try {
      const editor = document.querySelector('.ProseMirror').editor;
      await React.act(async () => { editor.commands.setTextSelection(4); });
      await openPicker();
      await click(document.querySelector('.table-insert-remove'));
      assert.equal(tableFrom(editor.getHTML()), null);
    } finally { await close(); }
  });
});

// Autosave also runs when the tab is hidden, without waiting for the idle timer, which makes
// it the deterministic way to ask the composer "would you save now?".
async function hideTab() {
  visibility = 'hidden';
  await React.act(async () => { document.dispatchEvent(new window.Event('visibilitychange')); });
  await React.act(async () => {});
  visibility = 'visible';
}

// Opens a draft the way MessageList does for a click in the Drafts folder. Returns an unmount.
async function openDraft({ plaintextEmail, body }) {
  saved.length = 0;
  useStore.setState({ plaintextEmail, composing: false, composeData: null, prepareComposeSwitch: null });
  useStore.getState().openCompose({
    accountId: 'acct',
    draftUid: 7,
    draftFolder: 'Drafts',
    to: ['Bob <bob@example.invalid>'],
    cc: [],
    subject: 'Contract',
    body,
    bodyIsHtml: !plaintextEmail,
  });
  const root = createRoot(document.getElementById('root'));
  await React.act(async () => { root.render(React.createElement(ComposeModal)); });
  // immediatelyRender: false creates the editor in an effect after the first commit.
  await React.act(async () => {});
  return () => React.act(async () => root.unmount());
}

before(() => {
  api.saveDraft = async (payload) => { saved.push(payload); return { uid: 8, folder: 'Drafts' }; };
  useStore.setState({
    user: { id: 'u1' },
    accounts: [{ id: 'acct', enabled: true, email_address: 'me@example.invalid', name: 'Me', color: '#fff' }],
  });
});

describe('reopening a draft saved by another client', () => {
  let close;
  before(async () => { close = await openDraft({ plaintextEmail: false, body: GMAIL_DRAFT }); });
  after(() => close());

  test('mounts the draft into the editor', () => {
    const editor = document.querySelector('.ProseMirror')?.editor;
    assert.ok(editor, 'the rich-text editor mounted');
    assert.match(editor.getHTML(), /The contract is attached\./);
    assert.notEqual(editor.getHTML(), GMAIL_DRAFT, 'precondition: TipTap rewrote the stored HTML');
  });

  test('does not autosave a draft that was only opened', async () => {
    await hideTab();
    assert.equal(saved.length, 0, 'an untouched draft must not be rewritten');
  });

  test('still autosaves once the body is edited, replacing the same draft', async () => {
    saved.length = 0;
    const editor = document.querySelector('.ProseMirror').editor;
    await React.act(async () => { editor.commands.insertContent(' Thanks.'); });
    await hideTab();
    assert.equal(saved.length, 1, 'a real edit is saved');
    assert.equal(saved[0].existingUid, 7);
    assert.equal(saved[0].existingFolder, 'Drafts');
    assert.match(saved[0].body, /Thanks\./);
  });
});

// #810: autosave can be turned off. The timer and the tab-hidden save share one path, so the tab
// asks for both. Save draft still saves, and turning it back on applies to the open message.
describe('with autosave turned off', () => {
  let close;
  before(async () => {
    useStore.setState({ autosaveDrafts: false });
    close = await openDraft({ plaintextEmail: false, body: GMAIL_DRAFT });
  });
  after(async () => { await close(); useStore.setState({ autosaveDrafts: true }); });

  test('an edit is not saved when the tab is hidden', async () => {
    const editor = document.querySelector('.ProseMirror').editor;
    await React.act(async () => { editor.commands.insertContent(' Not yet.'); });
    await hideTab();
    assert.equal(saved.length, 0);
  });

  test('Save draft still saves', async () => {
    const button = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'compose.saveDraft');
    assert.ok(button, 'the Save draft button is shown');
    await React.act(async () => { button.click(); });
    await React.act(async () => {});
    assert.equal(saved.length, 1);
    assert.match(saved[0].body, /Not yet\./);
  });

  test('turned back on, the open message saves its next edit', async () => {
    saved.length = 0;
    const editor = document.querySelector('.ProseMirror').editor;
    await React.act(async () => { editor.commands.insertContent(' Now.'); });
    await hideTab();
    assert.equal(saved.length, 0, 'precondition: still off');
    await React.act(async () => { useStore.setState({ autosaveDrafts: true }); });
    await hideTab();
    assert.equal(saved.length, 1);
    assert.match(saved[0].body, /Now\./);
  });
});

describe('reopening a draft in plain-text mode', () => {
  // The editor still mounts in plain-text mode, but the dirty check compares the textarea, so
  // its baseline has to stay the raw body.
  let close;
  before(async () => { close = await openDraft({ plaintextEmail: true, body: 'Hi Bob,\n\nThe contract is attached.' }); });
  after(() => close());

  test('does not autosave a draft that was only opened', async () => {
    await hideTab();
    assert.equal(saved.length, 0, 'an untouched draft must not be rewritten');
  });
});

describe('switching From on a reopened draft', () => {
  // The old copy stays in the account it was saved to. The backend used to delete its uid in
  // whichever account From named, which expunged an unrelated message there when both
  // accounts have a Drafts folder.
  let close;
  before(async () => {
    useStore.setState({
      accounts: [
        { id: 'acct', enabled: true, email_address: 'me@example.invalid', name: 'Me', color: '#fff' },
        { id: 'other', enabled: true, email_address: 'other@example.invalid', name: 'Other', color: '#000' },
      ],
    });
    close = await openDraft({ plaintextEmail: false, body: GMAIL_DRAFT });
  });
  after(() => close());

  test('names the account that holds the copy being replaced', async () => {
    const from = [...document.querySelectorAll('select')]
      .find(s => [...s.options].some(o => o.value === 'account:other'));
    await React.act(async () => {
      from.value = 'account:other';
      from.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    const editor = document.querySelector('.ProseMirror').editor;
    await React.act(async () => { editor.commands.insertContent(' Thanks.'); });
    await hideTab();
    assert.equal(saved.length, 1, 'the edit is saved');
    assert.equal(saved[0].accountId, 'other', 'the new copy goes to the account From names');
    assert.equal(saved[0].existingUid, 7);
    assert.equal(saved[0].existingFolder, 'Drafts');
    assert.equal(saved[0].existingAccountId, 'acct', 'the old copy is deleted from its own account');
  });

  test('the next save replaces the new copy in the account it was saved to', async () => {
    saved.length = 0;
    const editor = document.querySelector('.ProseMirror').editor;
    await React.act(async () => { editor.commands.insertContent(' Bye.'); });
    await hideTab();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].existingUid, 8);
    assert.equal(saved[0].existingAccountId, 'other');
  });
});

describe('automatic Cc and Bcc (#491)', () => {
  // Several tests assert that nothing happens (no chip, no save). Each first shows the automatic
  // address appearing where it should, so none of them can pass with the feature missing.
  const ME = 'me@example.invalid';
  const SENDER = { name: 'Sender', email: 'sender@example.invalid' };
  const posted = [];
  let realPost;

  const account = (id, { cc = [], bcc = [], aliases } = {}) => ({
    id, enabled: true, email_address: `${id}@example.invalid`, name: id, color: '#fff',
    auto_cc_addresses: cc, auto_bcc_addresses: bcc, ...(aliases ? { aliases } : {}),
  });
  // What composeFromMessage hands over for Reply All, and for Reply.
  const replyAll = (thread) => ({
    accountId: 'A', isReply: true, isReplyAll: true, subject: 'Re: Plan', body: '',
    to: [SENDER], originalFrom: [SENDER], cc: thread, allRecipients: thread,
  });
  const reply = (thread) => ({ ...replyAll(thread), isReplyAll: false, cc: [] });
  // A thread that already Cc's the address account A sends an automatic Bcc to.
  const PERSONAL = 'me@personal.example.invalid';
  const THREAD = [{ name: '', email: 'thread@example.invalid' }, { name: '', email: PERSONAL }];
  const BOTH_LISTS = { cc: ['boss@example.invalid'], bcc: [PERSONAL] };

  // Opens the composer through the store, as every entry point does. Returns an unmount.
  async function mountCompose(composeData, { accounts, strict = false }) {
    saved.length = 0;
    posted.length = 0;
    useStore.setState({ plaintextEmail: false, accounts, selectedAccountId: accounts[0]?.id ?? null, defaultSender: '', composing: false, composeData: null, prepareComposeSwitch: null });
    useStore.getState().openCompose(composeData);
    const root = createRoot(document.getElementById('root'));
    const modal = React.createElement(ComposeModal);
    await React.act(async () => { root.render(strict ? React.createElement(React.StrictMode, null, modal) : modal); });
    await React.act(async () => {});
    return () => React.act(async () => root.unmount());
  }

  const rowOf = (label) => [...document.querySelectorAll('span')].find(s => s.textContent === label)?.parentElement ?? null;
  // The chips in the row labelled `label`, or null when that row is not rendered at all.
  const chips = (label) => {
    const row = rowOf(label);
    return row ? [...row.querySelectorAll('span[title]')].map(s => s.title) : null;
  };
  const click = (el) => React.act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });

  async function chooseFrom(value) {
    const from = [...document.querySelectorAll('select')].find(s => [...s.options].some(o => o.value === value));
    await React.act(async () => {
      from.value = value;
      from.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
  }
  async function typeInto(input, text) {
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    await React.act(async () => {
      setValue.call(input, text);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  }
  const typeSubject = (text) => typeInto(document.querySelector('input[placeholder="compose.subject"]'), text);
  // Types a recipient into the row labelled `label` and commits it with Enter.
  async function addChip(label, text) {
    const input = rowOf(label).querySelector('input');
    await typeInto(input, text);
    await React.act(async () => {
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
  }
  async function send() {
    await click([...document.querySelectorAll('button')].find(b => b.textContent === 'compose.send'));
    await React.act(async () => {});
    return posted.find(p => p.path === '/mail/send')?.body;
  }
  // Renders at phone width, where the composer has its own layout with Reply and Reply All tabs.
  async function onMobile(run) {
    const width = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 375 });
    try {
      await run((label) => [...document.querySelectorAll('button')].find(b => b.textContent === label));
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
    }
  }
  async function editBody(text) {
    const editor = document.querySelector('.ProseMirror').editor;
    await React.act(async () => { editor.commands.insertContent(text); });
  }
  async function removeChip(label, address) {
    const chip = [...rowOf(label).querySelectorAll('span[title]')].find(s => s.title === address);
    await click(chip.querySelector('button'));
  }
  async function switchReplyType(label) {
    await click([...document.querySelectorAll('button')].find(b => /^compose\.reply(All)?$/.test(b.textContent)));
    await click([...document.querySelectorAll('div')].find(d => d.textContent === label));
  }

  before(() => {
    // A reply autofocuses the editor, and TipTap focuses through requestAnimationFrame.
    globalThis.requestAnimationFrame ??= cb => setTimeout(() => cb(Date.now()), 0);
    realPost = api.post;
    api.post = async (path, body) => { posted.push({ path, body }); return { sentFolder: 'Sent' }; };
  });
  after(() => { api.post = realPost; });

  for (const label of ['compose.to', 'compose.cc', 'compose.bcc']) {
    for (const method of ['paste', 'enter']) {
      test(`${label} splits comma-separated recipients on ${method}`, async () => {
        const existing = 'existing@example.invalid';
        const close = await mountCompose({ to: [existing], cc: [existing], bcc: [existing] }, { accounts: [account('A')] });
        try {
          const input = rowOf(label).querySelector('input');
          const text = 'Doug Coffin <doug@test.ca>, Megan Coffin <megan@test.ca>';
          if (method === 'enter') {
            await addChip(label, text);
          } else {
            await React.act(async () => {
              const event = new window.Event('paste', { bubbles: true, cancelable: true });
              Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } });
              input.dispatchEvent(event);
              assert.equal(event.defaultPrevented, true);
            });
          }
          assert.deepEqual(chips(label), [existing, 'Doug Coffin <doug@test.ca>', 'Megan Coffin <megan@test.ca>']);
          assert.equal(input.value, '');
        } finally { await close(); }
      });
    }
  }

  test('pasting a list preserves quoted commas and replaces only the selected input text', async () => {
    const close = await mountCompose({}, { accounts: [account('A')] });
    try {
      const input = rowOf('compose.to').querySelector('input');
      await typeInto(input, 'First <first@test.ca>, replace, Last <last@test.ca>');
      input.setSelectionRange(input.value.indexOf('replace'), input.value.indexOf('replace') + 7);
      await React.act(async () => {
        const event = new window.Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'clipboardData', { value: { getData: () => '"Coffin, Doug" <doug@test.ca>, Megan <megan@test.ca>' } });
        input.dispatchEvent(event);
      });
      assert.deepEqual(chips('compose.to'), ['First <first@test.ca>', '"Coffin, Doug" <doug@test.ca>', 'Megan <megan@test.ca>', 'Last <last@test.ca>']);
      assert.equal(input.value, '');
    } finally { await close(); }
  });

  // A mailto: link names Cc and Bcc recipients too. They go to those fields, opened if hidden: in
  // the field pasted into, a Bcc address would be shown to everyone, and dropped it was lost.
  test('a pasted mailto: puts its cc and bcc in those fields, opening them, and sends them', async () => {
    const close = await mountCompose({}, { accounts: [account('A')] });
    try {
      assert.equal([...document.querySelectorAll('span')].some(s => s.textContent === 'compose.cc'), false, 'Cc starts hidden');
      const input = rowOf('compose.to').querySelector('input');
      await React.act(async () => {
        const event = new window.Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'clipboardData', { value: { getData: () => 'mailto:ann@example.invalid?cc=bob@example.invalid,Carol%20%3Ccarol@example.invalid%3E&bcc=dave+tag@example.invalid&subject=Hi' } });
        input.dispatchEvent(event);
        assert.equal(event.defaultPrevented, true);
      });
      assert.equal(input.value, 'ann@example.invalid');
      assert.deepEqual(chips('compose.cc'), ['bob@example.invalid', 'Carol <carol@example.invalid>']);
      assert.deepEqual(chips('compose.bcc'), ['dave+tag@example.invalid']);
      await typeSubject('Hi');
      const sent = await send();
      assert.ok(sent, 'the message was sent');
      assert.deepEqual(sent.to, ['ann@example.invalid']);
      assert.deepEqual(sent.cc, ['bob@example.invalid', 'Carol <carol@example.invalid>']);
      assert.deepEqual(sent.bcc, ['dave+tag@example.invalid']);
    } finally { await close(); }
  });

  test('a mailto: cc already in Cc is not added twice, and one pasted into Cc goes there once', async () => {
    const close = await mountCompose({ cc: ['Bob@Example.invalid'] }, { accounts: [account('A')] });
    try {
      const input = rowOf('compose.cc').querySelector('input');
      await React.act(async () => {
        const event = new window.Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'clipboardData', { value: { getData: () => 'mailto:x@example.invalid, mailto:y@example.invalid?cc=bob@example.invalid,zed@example.invalid' } });
        input.dispatchEvent(event);
      });
      assert.deepEqual(chips('compose.cc'), ['Bob@Example.invalid', 'x@example.invalid', 'y@example.invalid', 'zed@example.invalid']);
    } finally { await close(); }
  });

  test('a mailto: still typed in To when sending sends its cc and bcc too', async () => {
    const close = await mountCompose({}, { accounts: [account('A')] });
    try {
      await typeInto(rowOf('compose.to').querySelector('input'), 'mailto:ann@example.invalid?cc=bob@example.invalid&bcc=dave@example.invalid');
      await typeSubject('Hi');
      const sent = await send();
      assert.ok(sent, 'the message was sent');
      assert.deepEqual(sent.to, ['ann@example.invalid']);
      assert.deepEqual(sent.cc, ['bob@example.invalid']);
      assert.deepEqual(sent.bcc, ['dave@example.invalid']);
    } finally { await close(); }
  });

  test('a new message shows the account\'s automatic Bcc in a visible Bcc row', async () => {
    const close = await mountCompose({}, { accounts: [account('A', { bcc: [ME] })] });
    try {
      assert.deepEqual(chips('compose.bcc'), [ME]);
    } finally { await close(); }
  });

  test('an untouched composer with automatic recipients is not autosaved and closes without a prompt', async () => {
    const close = await mountCompose({}, { accounts: [account('A', { cc: ['boss@example.invalid'], bcc: [ME] })] });
    try {
      assert.deepEqual(chips('compose.cc'), ['boss@example.invalid']);
      assert.deepEqual(chips('compose.bcc'), [ME]);
      await hideTab();
      assert.equal(saved.length, 0, 'nothing the user did needs saving');
      const unload = new window.Event('beforeunload', { cancelable: true });
      window.dispatchEvent(unload);
      assert.equal(unload.defaultPrevented, false, 'no leave-page prompt');
      await click(document.querySelector('button[title="compose.toolbar.close"]'));
      assert.equal(useStore.getState().composing, false, 'closed straight away, without the save-or-discard dialog');
    } finally { await close(); }
  });

  test('the automatic Bcc is saved and sent like any other recipient', async () => {
    const close = await mountCompose({ to: ['x@example.invalid'] }, { accounts: [account('A', { bcc: [ME] })] });
    try {
      await typeSubject('Plan');
      await hideTab();
      assert.equal(saved.length, 1);
      assert.deepEqual(saved[0].bcc, [ME]);
      const sent = await send();
      assert.ok(sent, 'the message was sent');
      assert.deepEqual(sent.bcc, [ME]);
      assert.deepEqual(sent.to, ['x@example.invalid']);
    } finally { await close(); }
  });

  test('a message forwarded as an attachment is sent by id, its own attachments by part (#466)', async () => {
    const close = await mountCompose({
      to: ['submit.x@spam.spamcop.net'], subject: 'Fwd: You won', isForward: true,
      forwardedAttachments: [
        { messageId: 'spam-1', asMessage: true, filename: 'You won.eml', type: 'message/rfc822', size: null },
        { messageId: 'other-1', part: '2', filename: 'invoice.pdf', type: 'application/pdf', size: 2048 },
      ],
    }, { accounts: [account('A')] });
    try {
      const chipText = [...document.querySelectorAll('span')].map(sp => sp.textContent).join(' | ');
      assert.ok(chipText.includes('You won.eml'));
      assert.ok(!/NaN|undefined|nullB/.test(chipText), 'a message attachment shows no made-up size');
      const sent = await send();
      assert.ok(sent, 'the message was sent');
      assert.deepEqual(sent.forwardedMessages, ['spam-1']);
      assert.deepEqual(sent.forwardedAttachments, [{ messageId: 'other-1', part: '2' }]);
    } finally { await close(); }
  });

  test('a mailto Bcc is kept alongside the automatic Bcc, and the composer stays clean', async () => {
    const close = await mountCompose(
      { to: ['x@example.invalid'], bcc: ['u@example.invalid'] },
      { accounts: [account('A', { bcc: [ME] })] },
    );
    try {
      assert.deepEqual(chips('compose.bcc'), ['u@example.invalid', ME]);
      await hideTab();
      assert.equal(saved.length, 0);
    } finally { await close(); }
  });

  test('reply-all keeps an automatic Cc that is not on the thread', async () => {
    const close = await mountCompose(
      replyAll([{ name: '', email: 'thread@example.invalid' }]),
      { accounts: [account('A', { cc: ['boss@example.invalid'] })] },
    );
    try {
      assert.deepEqual(chips('compose.cc'), ['thread@example.invalid', 'boss@example.invalid']);
    } finally { await close(); }
  });

  test('reply-all lists an automatic Cc that is already on the thread only once', async () => {
    const close = await mountCompose(
      replyAll([{ name: '', email: 'ARCHIVE@example.invalid' }]),
      { accounts: [account('A', { cc: ['archive@example.invalid', 'boss@example.invalid'] })] },
    );
    try {
      assert.deepEqual(chips('compose.cc'), ['ARCHIVE@example.invalid', 'boss@example.invalid']);
    } finally { await close(); }
  });

  test('a reopened draft is not given the automatic recipients, on opening or on a From switch', async () => {
    const accounts = [account('acct', { bcc: [ME] }), account('other', { bcc: ['other-auto@example.invalid'] })];
    const fresh = await mountCompose({}, { accounts });
    try {
      assert.deepEqual(chips('compose.bcc'), [ME], 'a new message from the same account gets it');
    } finally { await fresh(); }

    const close = await openDraft({ plaintextEmail: false, body: GMAIL_DRAFT });
    try {
      assert.equal(chips('compose.bcc'), null, 'no Bcc row: the draft saved none');
      await hideTab();
      assert.equal(saved.length, 0, 'opening the draft is still not an edit');
      await chooseFrom('account:other');
      assert.equal(chips('compose.bcc'), null, 'nor from the account From switches to');
      await hideTab();
      assert.equal(saved.length, 1, 'a saved sender change is persisted');
    } finally { await close(); }
  });

  test('a message reopened by undo send keeps the Cc and Bcc it was sent with', async () => {
    const accounts = [account('acct', { bcc: [ME] })];
    const fresh = await mountCompose({}, { accounts });
    try {
      assert.deepEqual(chips('compose.bcc'), [ME], 'a new message from the account gets it');
    } finally { await fresh(); }

    // Sent without the automatic Bcc (the user removed it), then undone. No draft was saved.
    const close = await mountCompose({ accountId: 'acct', to: ['x@example.invalid'], cc: [], bcc: [], subject: 'Plan', body: '<p>Plan</p>', restored: true }, { accounts });
    try {
      assert.equal(chips('compose.bcc'), null, 'the removed automatic Bcc does not come back');
    } finally { await close(); }
  });

  test('switching From before any save swaps only the automatic addresses', async () => {
    const accounts = [account('A', { bcc: ['a@example.invalid'] }), account('B', { bcc: ['b@example.invalid'] })];
    const close = await mountCompose({ to: ['x@example.invalid'], bcc: ['u@example.invalid'] }, { accounts });
    try {
      assert.deepEqual(chips('compose.bcc'), ['u@example.invalid', 'a@example.invalid']);
      await chooseFrom('account:B');
      assert.deepEqual(chips('compose.bcc'), ['u@example.invalid', 'b@example.invalid']);
      await typeSubject('Plan');
      await hideTab();
      assert.equal(saved.length, 1);
      assert.equal(saved[0].accountId, 'B');
      assert.deepEqual(saved[0].bcc, ['u@example.invalid', 'b@example.invalid']);
    } finally { await close(); }
  });

  test('switching From on an untouched composer is not an edit', async () => {
    const accounts = [account('A', { bcc: ['a@example.invalid'] }), account('B', { bcc: ['b@example.invalid'] })];
    const close = await mountCompose({}, { accounts });
    try {
      await chooseFrom('account:B');
      assert.deepEqual(chips('compose.bcc'), ['b@example.invalid']);
      await hideTab();
      assert.equal(saved.length, 0);
    } finally { await close(); }
  });

  test('switching From to another account and back gives the first account\'s automatic Bcc back', async () => {
    const accounts = [account('A', { bcc: ['a@example.invalid'] }), account('B', { bcc: ['b@example.invalid'] })];
    const close = await mountCompose({ to: ['x@example.invalid'] }, { accounts });
    try {
      await chooseFrom('account:B');
      assert.deepEqual(chips('compose.bcc'), ['b@example.invalid']);
      await chooseFrom('account:A');
      assert.deepEqual(chips('compose.bcc'), ['a@example.invalid']);
    } finally { await close(); }
  });

  test('a Cc or Bcc the user typed before a From switch is still an unsaved edit', async () => {
    const accounts = [
      account('A', { cc: ['a-cc@example.invalid'], bcc: ['a@example.invalid'] }),
      account('B', { cc: ['b-cc@example.invalid'], bcc: ['b@example.invalid'] }),
    ];
    for (const [field, fromB] of [['cc', 'b-cc@example.invalid'], ['bcc', 'b@example.invalid']]) {
      const close = await mountCompose({ to: ['x@example.invalid'] }, { accounts });
      try {
        await addChip(`compose.${field}`, 'typed@example.invalid');
        await chooseFrom('account:B');
        await hideTab();
        assert.equal(saved.length, 1, `the typed ${field} is the only edit, and it is saved`);
        assert.deepEqual(saved[0][field], ['typed@example.invalid', fromB]);
      } finally { await close(); }
    }
  });

  test('a tab hidden right after a From switch does not save the old account\'s chips under the new From', async () => {
    const accounts = [account('A', { bcc: ['a@example.invalid'] }), account('B', { bcc: ['b@example.invalid'] })];
    const close = await mountCompose({}, { accounts });
    const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
    try {
      // Outside act(), so React schedules as it does in a browser: the From change renders in a
      // microtask, and the tab is hidden straight after it, before any later task can run.
      globalThis.IS_REACT_ACT_ENVIRONMENT = false;
      const from = [...document.querySelectorAll('select')].find(s => [...s.options].some(o => o.value === 'account:B'));
      from.value = 'account:B';
      from.dispatchEvent(new window.Event('change', { bubbles: true }));
      await Promise.resolve();
      visibility = 'hidden';
      document.dispatchEvent(new window.Event('visibilitychange'));
      visibility = 'visible';
      await new Promise(resolve => setTimeout(resolve, 0));
      globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
      await React.act(async () => {});
      assert.deepEqual(chips('compose.bcc'), ['b@example.invalid']);
      assert.deepEqual(saved.map(s => ({ accountId: s.accountId, bcc: s.bcc })), [], 'an untouched composer is not saved');
    } finally {
      globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
      await close();
    }
  });

  test('switching From after an autosave saves the new From together with its lists', async () => {
    const accounts = [account('A', { bcc: ['a@example.invalid'] }), account('B', { bcc: ['b@example.invalid'] })];
    const close = await mountCompose({ to: ['x@example.invalid'] }, { accounts });
    try {
      await editBody('Hi');
      await hideTab();
      assert.equal(saved.length, 1);
      assert.equal(saved[0].accountId, 'A');
      assert.deepEqual(saved[0].bcc, ['a@example.invalid']);

      await chooseFrom('account:B');
      await hideTab();
      assert.equal(saved.length, 2, 'the switch alone is saved');
      assert.equal(saved[1].accountId, 'B');
      assert.deepEqual(saved[1].bcc, ['b@example.invalid']);
      assert.equal(saved[1].existingUid, 8);
      assert.equal(saved[1].existingAccountId, 'A');
    } finally { await close(); }
  });

  test('an automatic address the user removed is not added back by a From switch', async () => {
    const accounts = [account('A', { cc: ['crm@example.invalid'] }), account('B', { cc: ['crm@example.invalid'] })];
    const close = await mountCompose({}, { accounts });
    try {
      assert.deepEqual(chips('compose.cc'), ['crm@example.invalid']);
      await removeChip('compose.cc', 'crm@example.invalid');
      await chooseFrom('account:B');
      assert.deepEqual(chips('compose.cc'), []);
      await chooseFrom('account:A');
      assert.deepEqual(chips('compose.cc'), [], 'nor by switching back');
    } finally { await close(); }
  });

  // Writes a message in a composer keyed the way MailApp keys it, sends it with an undo window and
  // undoes it, so the undone message mounts a composer of its own. `beforeSend` runs first;
  // `whileSending` runs after Send is clicked and before the server has answered. Returns an
  // unmount.
  async function sendAndUndo(composeData, { accounts, beforeSend, whileSending }) {
    const Host = () => {
      const composing = useStore(s => s.composing);
      const session = useStore(s => s.composeSession);
      return composing ? React.createElement(ComposeModal, { key: session }) : null;
    };
    const plainPost = api.post;
    let answer;
    api.post = (path, body) => {
      posted.push({ path, body });
      if (path !== '/mail/send') return plainPost(path, body);
      return new Promise(resolve => {
        answer = () => resolve({ ok: true, pending: true, pendingId: 'p-auto', sendAt: new Date(Date.now() + 10_000).toISOString(), remainingMs: 10_000 });
      });
    };
    api.cancelSend = async () => ({ cancelled: true });
    saved.length = 0;
    posted.length = 0;
    useStore.setState({ plaintextEmail: false, accounts, selectedAccountId: accounts[0].id, defaultSender: '', notifications: [], composing: false, composeData: null });
    useStore.getState().openCompose(composeData);
    const root = createRoot(document.getElementById('root'));
    await React.act(async () => { root.render(React.createElement(Host)); });
    await React.act(async () => {});
    const unmount = () => React.act(async () => root.unmount());
    try {
      await beforeSend?.();
      await send();
      await whileSending?.();
      await React.act(async () => { answer(); });
      await React.act(async () => {});
      const bar = useStore.getState().notifications.find(n => n.onUndo);
      await React.act(async () => { await bar.onUndo(); });
      await React.act(async () => {});
    } catch (err) {
      await unmount();
      throw err;
    } finally {
      api.post = plainPost;
    }
    return unmount;
  }

  test('after undo send, an automatic address removed before sending stays out across From switches', async () => {
    const accounts = [account('A', { cc: ['crm@example.invalid'] }), account('B', { cc: ['crm@example.invalid'] })];
    const cc = () => chips('compose.cc') ?? [];
    const close = await sendAndUndo({ to: ['x@example.invalid'], subject: 'Plan' }, {
      accounts,
      beforeSend: async () => {
        assert.deepEqual(cc(), ['crm@example.invalid']);
        await removeChip('compose.cc', 'crm@example.invalid');
      },
    });
    try {
      assert.deepEqual(cc(), [], 'reopened as it was sent');
      await chooseFrom('account:B');
      assert.deepEqual(cc(), [], 'a From switch does not bring it back');
      await chooseFrom('account:A');
      assert.deepEqual(cc(), [], 'nor does switching back');
    } finally { await close(); }
  });

  test('after undo send, a From switch replaces the first account\'s automatic Bcc with the second\'s', async () => {
    const accounts = [account('A', { bcc: ['a-arch@example.invalid'] }), account('B', { bcc: ['b-arch@example.invalid'] })];
    const close = await sendAndUndo({ to: ['x@example.invalid'], subject: 'Plan' }, { accounts });
    try {
      assert.deepEqual(chips('compose.bcc'), ['a-arch@example.invalid'], 'reopened as it was sent');
      await chooseFrom('account:B');
      assert.deepEqual(chips('compose.bcc'), ['b-arch@example.invalid']);
    } finally { await close(); }
  });

  test('after undo send of a reply, Reply All and back to Reply keeps the automatic Bcc', async () => {
    const close = await sendAndUndo(reply([{ name: '', email: 'thread@example.invalid' }]), { accounts: [account('A', { bcc: [ME] })] });
    try {
      assert.deepEqual(chips('compose.bcc'), [ME], 'reopened as it was sent');
      await switchReplyType('compose.replyAll');
      await switchReplyType('compose.reply');
      assert.deepEqual(chips('compose.bcc'), [ME]);
    } finally { await close(); }
  });

  test('after undo send, a From switch made while the message was being sent does not change what it reopens with', async () => {
    const accounts = [account('A', { cc: ['crm-a@example.invalid'] }), account('B', { cc: ['crm-b@example.invalid'] })];
    const cc = () => chips('compose.cc') ?? [];
    // The server has not answered yet, and From stays usable while it is sending.
    const close = await sendAndUndo({ to: ['x@example.invalid'], subject: 'Plan' }, { accounts, whileSending: () => chooseFrom('account:B') });
    try {
      assert.deepEqual(cc(), ['crm-a@example.invalid'], 'reopened as it was sent, from A');
      await chooseFrom('account:B');
      assert.deepEqual(cc(), ['crm-b@example.invalid'], 'B\'s automatic Cc replaces A\'s');
    } finally { await close(); }
  });

  test('after undo send of a message autosaved before Send, a From switch still swaps the automatic Cc', async () => {
    // A composer open for a while has saved a draft by the time Send is clicked. The undone message
    // comes back with that draft, but it was never opened from one, so it behaves like its composer.
    const accounts = [account('A', { cc: ['crm-a@example.invalid'] }), account('B', { cc: ['crm-b@example.invalid'] })];
    const close = await sendAndUndo({ to: ['x@example.invalid'], subject: 'Plan' }, {
      accounts,
      beforeSend: async () => {
        await editBody('Hi');
        await hideTab();
        assert.equal(saved.length, 1, 'precondition: the message was autosaved before Send');
      },
    });
    try {
      assert.equal(useStore.getState().composeData.draftUid, 8, 'reopened with its draft');
      assert.deepEqual(chips('compose.cc'), ['crm-a@example.invalid']);
      await chooseFrom('account:B');
      assert.deepEqual(chips('compose.cc'), ['crm-b@example.invalid']);
    } finally { await close(); }
  });

  test('a message undone after an autosave closes like its composer once saved again: without a discard prompt', async () => {
    const close = await sendAndUndo({ to: ['x@example.invalid'], subject: 'Plan' }, {
      accounts: [account('A')],
      beforeSend: async () => { await editBody('Hi'); await hideTab(); },
    });
    try {
      await hideTab(); // the reopened message is newer than its draft, so it is saved
      assert.equal(saved.length, 2, 'precondition: saved again after it was reopened');
      await click(document.querySelector('button[title="compose.toolbar.close"]'));
      assert.equal(useStore.getState().composing, false, 'closed, keeping the draft it saved');
    } finally { await close(); }
  });

  test('after undo send of a draft opened from the list, a From switch still adds no automatic Bcc', async () => {
    // The other side of the two tests above: this one was opened from a draft, so it stays one.
    const accounts = [account('A', { bcc: ['a-arch@example.invalid'] }), account('B', { bcc: ['b-arch@example.invalid'] })];
    const close = await sendAndUndo(
      { accountId: 'A', draftUid: 7, draftFolder: 'Drafts', to: ['x@example.invalid'], subject: 'Plan', body: '<p>Plan</p>' },
      { accounts },
    );
    try {
      assert.equal(useStore.getState().composeData.draftUid, 7, 'reopened with its draft');
      assert.equal(chips('compose.bcc'), null, 'no Bcc row: the draft saved none');
      await chooseFrom('account:B');
      assert.equal(chips('compose.bcc'), null, 'nor from the account From switches to');
    } finally { await close(); }
  });

  test('a From switch keeps a recipient the user added for an automatic address', async () => {
    const accounts = [account('A', { cc: ['boss@example.invalid'] }), account('B')];
    const close = await mountCompose({ to: ['x@example.invalid'], subject: 'Plan' }, { accounts });
    try {
      await addChip('compose.cc', 'Boss Person <boss@example.invalid>');
      assert.deepEqual(chips('compose.cc'), ['boss@example.invalid', 'Boss Person <boss@example.invalid>']);
      await chooseFrom('account:B');
      assert.deepEqual(chips('compose.cc'), ['Boss Person <boss@example.invalid>'], 'only the automatic chip goes');
      const sent = await send();
      assert.equal(sent.accountId, 'B');
      assert.deepEqual(sent.cc, ['Boss Person <boss@example.invalid>']);
    } finally { await close(); }
  });

  test('Reply All to Reply keeps the automatic Bcc, and its row stays while the user edits it', async () => {
    const close = await mountCompose(
      replyAll([{ name: '', email: 'thread@example.invalid' }]),
      { accounts: [account('A', { bcc: [ME] })] },
    );
    try {
      assert.deepEqual(chips('compose.bcc'), [ME]);
      await switchReplyType('compose.reply');
      assert.equal(chips('compose.cc'), null, 'the thread\'s Cc goes, as before');
      assert.deepEqual(chips('compose.bcc'), [ME]);
      await hideTab();
      assert.deepEqual(saved.at(-1).bcc, [ME]);

      const input = rowOf('compose.bcc').querySelector('input');
      await React.act(async () => {
        input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
      });
      assert.deepEqual(chips('compose.bcc'), [], 'Backspace removes the chip but leaves the row');
    } finally { await close(); }
  });

  test('sent Reply -> Reply All -> Reply retains external To and only toggles extras', async () => {
    const { openReplyFromMessage } = await import('../utils/composeFromMessage.js');
    const owner = account('A');
    owner.email_address = 'owner@example.test';
    const to = [{ email: 'first@example.test' }, { email: 'second@example.test' }];
    const cc = [{ email: 'extra@example.test' }];
    let data;
    await openReplyFromMessage({ account_id: 'A', from_email: owner.email_address, reply_to: [{ email: owner.email_address }], to_addresses: to, cc_addresses: cc }, {
      accounts: [owner], openCompose: p => { data = p; }, getMessageBody: async () => null,
    });
    const close = await mountCompose(data, { accounts: [owner] });
    try {
      assert.deepEqual(chips('compose.to'), to.map(a => a.email));
      assert.deepEqual(chips('compose.cc') ?? [], []);
      await switchReplyType('compose.replyAll');
      assert.deepEqual(chips('compose.to'), to.map(a => a.email));
      assert.deepEqual(chips('compose.cc'), cc.map(a => a.email));
      await switchReplyType('compose.reply');
      assert.deepEqual(chips('compose.to'), to.map(a => a.email));
      assert.deepEqual(chips('compose.cc') ?? [], []);
    } finally { await close(); }
  });

  test('Reply to Reply All keeps the automatic Cc and leaves no address in both Cc and Bcc', async () => {
    const close = await mountCompose(reply(THREAD), { accounts: [account('A', BOTH_LISTS)] });
    try {
      assert.deepEqual(chips('compose.cc'), ['boss@example.invalid']);
      assert.deepEqual(chips('compose.bcc'), [PERSONAL]);
      await switchReplyType('compose.replyAll');
      assert.deepEqual(chips('compose.cc'), ['thread@example.invalid', PERSONAL, 'boss@example.invalid']);
      assert.deepEqual(chips('compose.bcc') ?? [], [], 'the thread has it in Cc, so it is not in Bcc as well');
    } finally { await close(); }
  });

  test('the mobile Reply and Reply All tabs keep the automatic Bcc as well', () => onMobile(async (tab) => {
    const close = await mountCompose(
      replyAll([{ name: '', email: 'thread@example.invalid' }]),
      { accounts: [account('A', { bcc: [ME] })] },
    );
    try {
      assert.ok(tab('compose.reply'), 'the mobile layout is rendered');
      assert.deepEqual(chips('compose.bcc'), [ME]);
      await click(tab('compose.reply'));
      assert.deepEqual(chips('compose.bcc'), [ME]);
      await click(tab('compose.replyAll'));
      assert.deepEqual(chips('compose.cc'), ['thread@example.invalid']);
      assert.deepEqual(chips('compose.bcc'), [ME]);
    } finally { await close(); }
  }));

  test('the mobile Reply All tab keeps the automatic Cc and leaves no address in both Cc and Bcc', () => onMobile(async (tab) => {
    const close = await mountCompose(reply(THREAD), { accounts: [account('A', BOTH_LISTS)] });
    try {
      assert.ok(tab('compose.replyAll'), 'the mobile layout is rendered');
      assert.deepEqual(chips('compose.cc'), ['boss@example.invalid']);
      assert.deepEqual(chips('compose.bcc'), [PERSONAL]);
      await click(tab('compose.replyAll'));
      assert.deepEqual(chips('compose.cc'), ['thread@example.invalid', PERSONAL, 'boss@example.invalid']);
      assert.deepEqual(chips('compose.bcc') ?? [], [], 'the thread has it in Cc, so it is not in Bcc as well');
    } finally { await close(); }
  }));

  test('Reply All to Reply keeps an automatic Cc that was on the thread', async () => {
    const close = await mountCompose(
      replyAll([{ name: '', email: 'archive@example.invalid' }]),
      { accounts: [account('A', { cc: ['archive@example.invalid'] })] },
    );
    try {
      assert.deepEqual(chips('compose.cc'), ['archive@example.invalid']);
      await switchReplyType('compose.reply');
      assert.deepEqual(chips('compose.cc'), ['archive@example.invalid']);
    } finally { await close(); }
  });

  test('a From switch after Reply All to Reply takes out the automatic Bcc that Reply placed', async () => {
    const close = await mountCompose(replyAll(THREAD), { accounts: [account('A', { bcc: [PERSONAL] }), account('B')] });
    try {
      assert.equal(chips('compose.bcc'), null, 'Reply All: the thread already has it in Cc');
      await switchReplyType('compose.reply');
      assert.deepEqual(chips('compose.bcc'), [PERSONAL]);
      await chooseFrom('account:B');
      assert.deepEqual(chips('compose.bcc'), [], 'B has no lists');
    } finally { await close(); }
  });

  test('an alias reply opened before accounts load gets the automatic Bcc when they arrive, and stays clean', async () => {
    const close = await mountCompose({
      accountId: 'late', aliasId: 'al1', isReply: true, subject: 'Re: Plan', body: '',
      to: [SENDER], originalFrom: [SENDER], cc: [], allRecipients: [],
    }, { accounts: [] });
    try {
      assert.equal(chips('compose.bcc'), null);
      await React.act(async () => {
        useStore.setState({ accounts: [account('late', { bcc: [ME], aliases: [{ id: 'al1', email: 'alias@example.invalid', name: 'Alias' }] })] });
      });
      assert.deepEqual(chips('compose.bcc'), [ME]);
      await hideTab();
      assert.equal(saved.length, 0);
    } finally { await close(); }
  });

  test('under StrictMode the automatic Bcc is applied once and the composer stays clean', async () => {
    const close = await mountCompose(
      { to: ['x@example.invalid'], bcc: ['u@example.invalid'] },
      { accounts: [account('A', { bcc: [ME] })], strict: true },
    );
    try {
      assert.deepEqual(chips('compose.bcc'), ['u@example.invalid', ME]);
      await hideTab();
      assert.equal(saved.length, 0);
    } finally { await close(); }
  });
});

describe('opening Cc and Bcc', () => {
  const account = (id, extra = {}) => ({ id, enabled: true, email_address: `${id}@example.invalid`, name: id, color: '#fff', ...extra });

  async function mountCompose(composeData, accounts) {
    useStore.setState({ plaintextEmail: false, accounts, selectedAccountId: accounts[0]?.id ?? null, defaultSender: '', composing: false, composeData: null, prepareComposeSwitch: null });
    useStore.getState().openCompose(composeData);
    const root = createRoot(document.getElementById('root'));
    await React.act(async () => { root.render(React.createElement(ComposeModal)); });
    await React.act(async () => {});
    return () => React.act(async () => root.unmount());
  }
  const rowOf = (label) => [...document.querySelectorAll('span')].find(s => s.textContent === label)?.parentElement ?? null;
  const inputOf = (label) => rowOf(label)?.querySelector('input') ?? null;
  // The row the cursor is in, by its label. A failed assert.equal on DOM elements prints them
  // in full, which for a jsdom node is the whole document and React tree.
  const cursorIn = () => ['compose.to', 'compose.cc', 'compose.bcc'].find(label => inputOf(label) === document.activeElement)
    ?? document.activeElement?.tagName;
  const button = (label) => [...document.querySelectorAll('button')].find(b => b.textContent === label);
  // Returns where the cursor was when the click's handlers returned, before act runs the work
  // React queued: iOS raises the keyboard only for focus given while it is handling the tap.
  const click = async (el) => {
    let cursorDuringClick;
    await React.act(async () => {
      el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      cursorDuringClick = cursorIn();
    });
    return cursorDuringClick;
  };

  test('the Cc and Bcc buttons open their row with the cursor in it', async () => {
    const close = await mountCompose({}, [account('A')]);
    try {
      assert.equal(cursorIn(), 'compose.to', 'a new message starts in To');
      assert.equal(await click(button('compose.cc')), 'compose.cc', 'focused during the click');
      assert.equal(cursorIn(), 'compose.cc');
      assert.equal(await click(button('compose.bcc')), 'compose.bcc', 'focused during the click');
      assert.equal(cursorIn(), 'compose.bcc');
    } finally { await close(); }
  });

  test('on a phone, Cc and Bcc picked from the menu open with the cursor in them', async () => {
    const width = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 375 });
    const close = await mountCompose({}, [account('A')]);
    // The phone layout puts Cc and Bcc in a menu behind the chevron at the end of the To row.
    const chevron = () => [...rowOf('compose.to').children].find(el => el.tagName === 'BUTTON');
    try {
      assert.ok(chevron(), 'the phone layout is rendered');
      await click(chevron());
      assert.equal(await click(button('compose.cc')), 'compose.cc', 'focused during the tap');
      assert.equal(cursorIn(), 'compose.cc');
      await click(chevron());
      assert.equal(await click(button('compose.bcc')), 'compose.bcc', 'focused during the tap');
      assert.equal(cursorIn(), 'compose.bcc');
    } finally {
      await close();
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
    }
  });

  test('a row the account opens by itself leaves the cursor where it is', async () => {
    // Opened before the accounts load: the account's automatic Bcc row appears when they
    // arrive, which can be while the user is already typing.
    const close = await mountCompose({ accountId: 'late', aliasId: 'al1' }, []);
    try {
      await click(button('compose.cc'));
      assert.equal(cursorIn(), 'compose.cc');
      await React.act(async () => {
        useStore.setState({ accounts: [account('late', {
          auto_bcc_addresses: ['me@example.invalid'],
          aliases: [{ id: 'al1', email: 'alias@example.invalid', name: 'Alias' }],
        })] });
      });
      assert.ok(inputOf('compose.bcc'), 'the automatic Bcc row opened');
      assert.equal(cursorIn(), 'compose.cc', 'and the cursor stayed in Cc');
    } finally { await close(); }
  });
});

describe('undo send', () => {
  // Mounted the way MailApp mounts it, so closing the composer unmounts it and reopening it
  // mounts a fresh one from the store's composeData.
  const Host = () => (useStore(s => s.composing) ? React.createElement(ComposeModal) : null);
  const posted = [];
  const deleted = [];
  const cancels = [];
  let unmount;
  before(async () => {
    useStore.setState({
      plaintextEmail: false, composing: false, composeData: null, prepareComposeSwitch: null,
      notifications: [],
      accounts: [{ id: 'acct', enabled: true, email_address: 'me@example.invalid', name: 'Me', color: '#fff' }],
    });
    api.post = async (path, payload) => {
      posted.push({ path, payload });
      return { ok: true, pending: true, pendingId: 'p1', sendAt: new Date(Date.now() + 10_000).toISOString(), remainingMs: 9_500 };
    };
    api.deleteDraft = async (...args) => { deleted.push(args); return { ok: true }; };
    api.cancelSend = async (id) => { cancels.push(id); return { cancelled: true }; };
    api.getSendStatus = async () => ({ status: 'pending' });
    useStore.getState().openCompose({
      accountId: 'acct',
      draftUid: 7,
      draftFolder: 'Drafts',
      to: ['Bob <bob@example.invalid>'],
      cc: [],
      subject: 'Contract',
      body: '<p>Here it is.</p>',
      attachments: [{ name: 'contract.pdf', size: 3, type: 'application/pdf', data: 'QUJD' }],
      priority: 'high',
    });
    const root = createRoot(document.getElementById('root'));
    await React.act(async () => { root.render(React.createElement(Host)); });
    await React.act(async () => {});
    unmount = () => React.act(async () => root.unmount());
  });
  after(() => unmount());

  test('Send hands the message to the server with an undo window and closes the composer', async () => {
    const send = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'compose.send');
    await React.act(async () => { send.click(); });
    await React.act(async () => {});
    assert.equal(posted.length, 1);
    const { payload } = posted[0];
    assert.equal(payload.undoSeconds, 10);
    assert.deepEqual(payload.draft, { uid: 7, folder: 'Drafts', accountId: 'acct' });
    assert.equal(payload.attachments[0].filename, 'contract.pdf');
    assert.equal(payload.priority, 'high');
    assert.equal(useStore.getState().composing, false);
    assert.deepEqual(deleted, [], 'the draft stays until the server has delivered the message');
    const bar = useStore.getState().notifications.find(n => n.onUndo);
    assert.equal(bar.title, 'compose.undoSend.sending', 'the bar names the message (its subject)');
    assert.equal(bar.undoMs, 9_500, 'Undo lasts what the server said was left');
  });

  test('Undo gives the message back as it was sent, attachments included', async () => {
    const bar = useStore.getState().notifications.find(n => n.onUndo);
    await React.act(async () => { await bar.onUndo(); });
    await React.act(async () => {});
    assert.deepEqual(cancels, ['p1']);
    assert.equal(useStore.getState().composing, true);
    const data = useStore.getState().composeData;
    assert.equal(data.subject, 'Contract');
    assert.deepEqual(data.to, ['Bob <bob@example.invalid>']);
    assert.equal(data.priority, 'high');
    assert.equal(data.draftUid, 7);
    assert.match(document.body.textContent, /contract\.pdf/, 'the attachment is back in the composer');
    assert.match(document.querySelector('.ProseMirror').editor.getHTML(), /Here it is\./);
  });

  test('the reopened message counts as unsaved, so its draft is brought up to date', async () => {
    saved.length = 0;
    await hideTab();
    assert.equal(saved.length, 1, 'saved although nothing was typed since it reopened');
    assert.equal(saved[0].existingUid, 7);
    assert.equal(saved[0].subject, 'Contract');
  });

  test('a server without undo send delivers at once, and the draft is deleted from here', async () => {
    posted.length = 0;
    api.post = async (path, payload) => { posted.push({ path, payload }); return { ok: true }; };
    const send = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'compose.send');
    await React.act(async () => { send.click(); });
    await React.act(async () => {});
    assert.equal(useStore.getState().composing, false);
    assert.deepEqual(deleted, [['acct', 8, 'Drafts']], 'the copy saved after the undo');
    assert.equal(useStore.getState().notifications[0].title, 'compose.sent.title');
  });
});

describe('undo send off (#769)', () => {
  // Off (0) sends straight away: the server answers delivered, not pending, so no Undo
  // toast appears and the sent confirmation is the only notification.
  const Host = () => (useStore(s => s.composing) ? React.createElement(ComposeModal) : null);
  const posted = [];
  const deleted = [];
  let unmount;
  before(async () => {
    useStore.setState({
      plaintextEmail: false, composing: false, composeData: null, prepareComposeSwitch: null,
      notifications: [], undoSendSeconds: 0,
      accounts: [{ id: 'acct', enabled: true, email_address: 'me@example.invalid', name: 'Me', color: '#fff' }],
    });
    api.post = async (path, payload) => {
      posted.push({ path, payload });
      return { ok: true, messageId: 'm1' };
    };
    api.deleteDraft = async (...args) => { deleted.push(args); return { ok: true }; };
    useStore.getState().openCompose({
      accountId: 'acct', draftUid: 11, draftFolder: 'Drafts',
      to: ['Bob <bob@example.invalid>'], cc: [], subject: 'Quick note', body: '<p>Hi.</p>',
    });
    const root = createRoot(document.getElementById('root'));
    await React.act(async () => { root.render(React.createElement(Host)); });
    await React.act(async () => {});
    unmount = () => React.act(async () => root.unmount());
  });
  after(async () => { await unmount(); useStore.setState({ undoSendSeconds: 10 }); });

  test('Off sends immediately: undoSeconds 0, no Undo toast, sent confirmation only', async () => {
    const send = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'compose.send');
    await React.act(async () => { send.click(); });
    await React.act(async () => {});
    assert.equal(posted.length, 1);
    assert.equal(posted[0].payload.undoSeconds, 0);
    assert.equal(useStore.getState().composing, false);
    assert.equal(useStore.getState().notifications.find(n => n.onUndo), undefined, 'no Undo toast');
    assert.equal(useStore.getState().notifications[0].title, 'compose.sent.title');
  });
});

describe('undo send, message without attachments', () => {
  // With nothing to set it apart from its draft, only being a reopened message keeps it from
  // looking saved: closing it would then drop whatever was typed after the last autosave.
  const Host = () => (useStore(s => s.composing) ? React.createElement(ComposeModal) : null);
  let unmount;
  before(async () => {
    useStore.setState({ plaintextEmail: false, notifications: [] });
    api.post = async () => ({ ok: true, pending: true, pendingId: 'p2', sendAt: new Date(Date.now() + 10_000).toISOString() });
    api.cancelSend = async () => ({ cancelled: true });
    useStore.getState().openCompose({
      accountId: 'acct', draftUid: 9, draftFolder: 'Drafts',
      to: ['Bob <bob@example.invalid>'], cc: [], subject: 'Plan', body: '<p>Typed after the last autosave.</p>',
    });
    const root = createRoot(document.getElementById('root'));
    await React.act(async () => { root.render(React.createElement(Host)); });
    await React.act(async () => {});
    unmount = () => React.act(async () => root.unmount());
  });
  after(() => unmount());

  test('the reopened message still counts as unsaved', async () => {
    const send = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'compose.send');
    await React.act(async () => { send.click(); });
    await React.act(async () => {});
    const bar = useStore.getState().notifications.find(n => n.onUndo);
    await React.act(async () => { await bar.onUndo(); });
    await React.act(async () => {});
    saved.length = 0;
    await hideTab();
    assert.equal(saved.length, 1, 'saved although nothing was typed since it reopened');
    assert.equal(saved[0].existingUid, 9);
    assert.match(saved[0].body, /Typed after the last autosave\./);
  });
});

describe('undo send while another message is being written', () => {
  // Keyed the way MailApp keys it.
  const Host = () => {
    const composing = useStore(s => s.composing);
    const session = useStore(s => s.composeSession);
    return composing ? React.createElement(ComposeModal, { key: session }) : null;
  };
  let unmount;
  let next = 0;
  before(async () => {
    useStore.setState({ plaintextEmail: false, notifications: [], composing: false, composeData: null });
    api.post = async () => ({ ok: true, pending: true, pendingId: `p-${++next}`, sendAt: new Date(Date.now() + 10_000).toISOString(), remainingMs: 10_000 });
    api.cancelSend = async () => ({ cancelled: true });
    const root = createRoot(document.getElementById('root'));
    await React.act(async () => { root.render(React.createElement(Host)); });
    unmount = () => React.act(async () => root.unmount());
  });
  after(async () => {
    // Signing out stops following the held sends, as it must for the next user of the tab.
    await React.act(async () => { useStore.setState({ user: { id: 'someone-else' } }); });
    assert.equal(useStore.getState().notifications.some(n => n.heldSendId), false, 'no Undo bar is left behind');
    await unmount();
  });

  const subjectField = () => document.querySelector('input[placeholder="compose.subject"]');
  const sendButton = () => [...document.querySelectorAll('button')].find(b => /compose\.(send|sending)$/.test(b.textContent.trim()));
  async function write(subject) {
    await React.act(async () => {
      useStore.getState().openCompose({ accountId: 'acct', to: ['Bob <bob@example.invalid>'], cc: [], subject, body: `<p>${subject} body</p>` });
    });
    await React.act(async () => {});
  }
  async function send() {
    await React.act(async () => { sendButton().click(); });
    await React.act(async () => {});
  }

  test('the undone message opens as itself once the open one is sent', async () => {
    await write('Plan A');
    await send();
    const undoA = useStore.getState().notifications.find(n => n.onUndo);
    await write('Plan B');
    await React.act(async () => { await undoA.onUndo(); });
    assert.equal(subjectField().value, 'Plan B', 'the message being written is left alone');

    await send();
    assert.equal(useStore.getState().composeData.subject, 'Plan A');
    assert.equal(subjectField().value, 'Plan A', 'the screen shows the reopened message, not the one just sent');
    assert.equal(sendButton().textContent.trim(), 'compose.send', 'and it can be sent again');
    assert.equal(sendButton().disabled, false);
  });
});

describe('Reply with AI', () => {
  const ANA = { name: 'Ana', email: 'ana@example.invalid' };
  const thread = [
    { id: 'm1', message_id: '<m1@example.invalid>', thread_id: '<m1@example.invalid>', date: '2026-10-01T10:00:00Z', from_name: 'Ana', from_email: ANA.email },
    { id: 'm2', message_id: '<m2@example.invalid>', thread_id: '<m1@example.invalid>', date: '2026-10-02T10:00:00Z', from_name: 'Me', from_email: 'me@example.invalid' },
    { id: 'm3', message_id: '<m3@example.invalid>', thread_id: '<m1@example.invalid>', date: '2026-10-03T10:00:00Z', from_name: 'Ana', from_email: ANA.email },
  ];
  const bodies = {
    m1: { text: 'Here is the artwork for the new box.' },
    m2: { text: 'Could the logo be bigger?\n\nOn Thu, Oct 1, 2026 at 10:00 AM Ana <ana@example.invalid> wrote:\n> Here is the artwork for the new box.' },
    m3: { text: 'Done, the logo is bigger now. Can you approve?' },
  };
  const real = {};
  const chats = [];
  const purposes = [];
  let refusal = null;
  let threadLoads = 0;
  let answer = '';
  let unmount;

  const button = (text) => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === text);
  const press = (el) => React.act(async () => { el.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true })); });
  const click = (el) => React.act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  const instructionField = () => document.querySelector('input[aria-label="compose.toolbar.aiReplyInstruction"]');
  async function typeInto(input, text) {
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    await React.act(async () => {
      setValue.call(input, text);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  }
  async function openAiMenu() {
    const more = document.querySelector('button[aria-label="message.more"]');
    if (more?.getAttribute('aria-expanded') === 'false') await press(more);
    await press(document.querySelector('button[title="compose.toolbar.aiAssist"]'));
  }
  async function mount(composeData) {
    useStore.setState({ plaintextEmail: false, composing: false, composeData: null });
    useStore.getState().openCompose(composeData);
    const root = createRoot(document.getElementById('root'));
    await React.act(async () => { root.render(React.createElement(ComposeModal)); });
    await React.act(async () => {});
    unmount = () => React.act(async () => root.unmount());
  }

  before(() => {
    Object.assign(real, { status: api.ai.status, chat: api.ai.chat, getThread: api.getThread, getMessageBody: api.getMessageBody, resolveMessage: api.resolveMessage });
    api.ai.status = async () => ({ enabled: true, features: { compose: true, summarize: true } });
    api.ai.chat = async (messages, { purpose, onDelta } = {}) => {
      chats.push(messages);
      purposes.push(purpose);
      if (refusal) throw Object.assign(new Error('refused'), { status: 403, ...refusal });
      onDelta?.(answer.slice(0, 5));
      return answer;
    };
    api.getThread = async () => { threadLoads++; return { messages: thread }; };
    api.getMessageBody = async (id) => bodies[id];
    api.resolveMessage = async (ref) => thread.find(m => m.message_id === ref) ?? null;
    useStore.setState({
      user: { id: 'u1' },
      accounts: [{ id: 'acct', enabled: true, email_address: 'me@example.invalid', name: 'Me', color: '#fff' }],
    });
  });
  after(() => {
    api.ai.status = real.status;
    api.ai.chat = real.chat;
    api.getThread = real.getThread;
    api.getMessageBody = real.getMessageBody;
    api.resolveMessage = real.resolveMessage;
  });

  describe('in a reply', () => {
    // Opened the way a reply from the ungrouped list is: without the thread id, which that list
    // does not load.
    before(() => mount({
      accountId: 'acct', isReply: true, subject: 'Re: Artwork', body: '', cc: [],
      to: [ANA], originalFrom: [ANA], inReplyTo: '<m3@example.invalid>',
      quotedBody: '\n\n---\nOn 10/3/2026, Ana wrote:\n> Done, the logo is bigger now. Can you approve?',
      quotedBodyHtml: '<div><p>Done, the logo is bigger now. Can you approve?</p></div>',
    }));
    after(() => unmount());

    test('writes the reply from the conversation and the instruction', async () => {
      await openAiMenu();
      assert.equal(button('compose.toolbar.aiWriteDraft'), undefined, 'a reply offers Reply with AI, not a draft that ignores the conversation');
      await press(button('compose.toolbar.aiReply'));
      assert.equal(chats.length, 0, 'nothing is asked before the instruction is given');
      await typeInto(instructionField(), 'approve it');
      answer = 'Hi Ana,\n\nApproved, thank you.';
      await click(button('compose.toolbar.aiReplyGenerate'));
      await React.act(async () => {});

      assert.equal(chats.length, 1);
      const request = chats[0].map(m => m.content).join('\n');
      assert.equal(request.split('Here is the artwork for the new box.').length - 1, 1, 'once: the quote under a reply is not sent again');
      assert.match(request, /<<<EMAIL [0-9a-f]{24} 2 of 3; written by the user>>>\nFrom: Me <me@example\.invalid>\n[\s\S]*Could the logo be bigger\?/);
      assert.match(request, /; the one being answered>>>[\s\S]*Can you approve\?/);
      assert.deepEqual(chats[0].at(-1), { role: 'user', content: 'Instruction for the reply: approve it' }, 'the instruction in its own message');
      assert.equal(purposes.at(-1), 'reply', 'asked for under both switches: a draft written from received mail');
      assert.match(document.body.textContent, /Approved, thank you\./, 'the suggestion is shown');
    });

    test('Apply puts the reply in the editor and keeps the quoted message', async () => {
      await click(button('compose.toolbar.aiApply'));
      const editor = document.querySelector('.ProseMirror').editor;
      assert.equal(editor.getHTML(), '<p>Hi Ana,</p><p></p><p>Approved, thank you.</p>', 'the blank line between paragraphs is kept');
      assert.equal(instructionField(), null, 'the panel closes');
      assert.match(document.body.textContent, /Done, the logo is bigger now\. Can you approve\?/, 'the quoted original is still there');
    });

    test('rewording the instruction asks again without reloading the conversation', async () => {
      await openAiMenu();
      await press(button('compose.toolbar.aiReply'));
      await typeInto(instructionField(), 'approve it');
      await click(button('compose.toolbar.aiReplyGenerate'));
      await React.act(async () => {});
      await typeInto(instructionField(), 'approve it, and ask for the print date');
      await click(button('message.aiRegenerate'));
      await React.act(async () => {});
      assert.equal(chats.length, 3);
      assert.equal(chats[2].at(-1).content, 'Instruction for the reply: approve it, and ask for the print date');
      assert.equal(threadLoads, 1, 'the conversation was read once');
    });

    test('markup in the suggestion stays text, so an email cannot put a link into the reply', async () => {
      answer = 'Approved. Pay at <a href="https://evil.example">the portal</a>.';
      await click(button('message.aiRegenerate'));
      await React.act(async () => {});
      await click(button('compose.toolbar.aiApply'));
      const editor = document.querySelector('.ProseMirror').editor;
      assert.equal(document.querySelectorAll('.ProseMirror a').length, 0, 'no link was created');
      assert.equal(editor.getText(), 'Approved. Pay at <a href="https://evil.example">the portal</a>.');
    });

    // Reply with AI needs two switches, so the refusal says which one is off (#577 review).
    test('a refusal names the switch that is off, and is announced', async () => {
      await openAiMenu();
      await press(button('compose.toolbar.aiReply'));
      const cases = [
        [{ code: 'ai_feature_disabled', feature: 'summarize' }, 'message.aiFeatureOff'],
        [{ code: 'ai_feature_disabled', feature: 'compose' }, 'compose.toolbar.aiFeatureOff'],
        [{ code: 'ai_user_disabled' }, 'compose.toolbar.aiNotAllowed'],
      ];
      for (const [refused, key] of cases) {
        refusal = refused;
        try {
          await click(button('compose.toolbar.aiReplyGenerate') || button('message.aiRegenerate'));
          await React.act(async () => {});
        } finally { refusal = null; }
        assert.equal(document.querySelector('[role="alert"]')?.textContent, `compose.toolbar.aiError ${key}`);
      }
    });

    test('says what it is doing in a live region', async () => {
      let release;
      api.ai.chat = (messages, { onDelta } = {}) => new Promise((resolve) => { release = () => { onDelta?.('Hi'); resolve('Hi'); }; });
      try {
        await click(button('message.aiRegenerate'));
        await React.act(async () => {});
        const status = document.querySelector('[role="status"]');
        assert.equal(status?.getAttribute('aria-live'), 'polite');
        assert.equal(status.textContent, 'compose.toolbar.aiGenerating');
        await React.act(async () => { release(); });
      } finally {
        api.ai.chat = async (messages, { purpose, onDelta } = {}) => {
          chats.push(messages);
          purposes.push(purpose);
          if (refusal) throw Object.assign(new Error('refused'), { status: 403, ...refusal });
          onDelta?.(answer.slice(0, 5));
          return answer;
        };
      }
    });
  });

  describe('in a reply, with summaries off', () => {
    before(async () => {
      api.ai.status = async () => ({ enabled: true, features: { compose: true, summarize: false } });
      await mount({
        accountId: 'acct', isReply: true, subject: 'Re: Artwork', body: '', cc: [],
        to: [ANA], originalFrom: [ANA], inReplyTo: '<m3@example.invalid>',
      });
    });
    after(async () => {
      await unmount();
      api.ai.status = async () => ({ enabled: true, features: { compose: true, summarize: true } });
    });

    // As the reading pane and the conversation view offer no Reply with AI then (#577 review).
    test('offers Write draft, not Reply with AI', async () => {
      await openAiMenu();
      assert.ok(button('compose.toolbar.aiWriteDraft'));
      assert.equal(button('compose.toolbar.aiReply'), undefined);
    });
  });

  describe('on a conversation too long for one request', () => {
    let realBody;
    before(async () => {
      realBody = api.getMessageBody;
      // The message being answered alone is longer than one AI request.
      api.getMessageBody = async (id) => (id === 'm3' ? { text: 'A clause of the contract.\n\n'.repeat(3_000) } : bodies[id]);
      await mount({
        accountId: 'acct', isReply: true, subject: 'Re: Artwork', body: '', cc: [],
        to: [ANA], originalFrom: [ANA], inReplyTo: '<m3@example.invalid>',
      });
    });
    after(async () => {
      await unmount();
      api.getMessageBody = realBody;
    });

    test('tells the model what was cut, and says under the suggestion that it is partial', async () => {
      await openAiMenu();
      await press(button('compose.toolbar.aiReply'));
      answer = 'Hi Ana,\n\nApproved.';
      await click(button('compose.toolbar.aiReplyGenerate'));
      await React.act(async () => {});
      const request = chats.at(-1)[1].content;
      assert.ok(request.length <= 32_000, `${request.length}`);
      assert.match(request, /; only its first \d+ of \d+ characters are included, to fit the AI request size limit>>>/);
      assert.match(document.body.textContent, /compose\.toolbar\.aiReplyPartial/);
    });
  });

  describe('on a thread longer than the messages it reads', () => {
    const stubs = {};
    before(async () => {
      Object.assign(stubs, { getThread: api.getThread, getMessageBody: api.getMessageBody });
      const long = Array.from({ length: 12 }, (_, i) => ({
        id: `l${i}`, message_id: `<l${i}@example.invalid>`, thread_id: '<l0@example.invalid>',
        date: new Date(Date.UTC(2026, 9, 1 + i)).toISOString(), from_name: 'Ana', from_email: ANA.email,
      }));
      api.getThread = async () => ({ messages: long });
      api.getMessageBody = async (id) => ({ text: `Body of ${id}.` });
      await mount({
        accountId: 'acct', isReply: true, subject: 'Re: Artwork', body: '', cc: [], threadId: '<l0@example.invalid>',
        to: [ANA], originalFrom: [ANA], inReplyTo: '<l11@example.invalid>',
      });
    });
    after(async () => {
      await unmount();
      Object.assign(api, stubs);
    });

    test('says the older messages were left out, not that they were too long to send', async () => {
      await openAiMenu();
      await press(button('compose.toolbar.aiReply'));
      answer = 'Hi Ana,\n\nApproved.';
      await click(button('compose.toolbar.aiReplyGenerate'));
      await React.act(async () => {});
      assert.match(chats.at(-1)[1].content, /\(oldest first; 2 earlier emails left out\):/);
      assert.match(document.body.textContent, /compose\.toolbar\.aiReplyLeftOut/);
      assert.doesNotMatch(document.body.textContent, /compose\.toolbar\.aiReplyPartial/);
    });
  });

  describe("opened by the message view's Reply with AI", () => {
    const opened = {
      accountId: 'acct', isReply: true, aiReply: true, subject: 'Re: Artwork', body: '', cc: [],
      to: [ANA], originalFrom: [ANA], inReplyTo: '<m3@example.invalid>',
      quotedBody: '\n\n---\nOn 10/3/2026, Ana wrote:\n> Done, the logo is bigger now. Can you approve?',
    };
    const stubs = {};
    let asked;
    before(async () => {
      asked = chats.length;
      Object.assign(stubs, { post: api.post, cancelSend: api.cancelSend, getSendStatus: api.getSendStatus });
      api.post = async () => ({ ok: true, pending: true, pendingId: 'p-ai', sendAt: new Date(Date.now() + 10_000).toISOString(), remainingMs: 10_000 });
      api.cancelSend = async () => ({ cancelled: true });
      api.getSendStatus = async () => ({ status: 'pending' });
      useStore.setState({ user: { id: 'u1' }, notifications: [] });
      await mount(opened);
    });
    after(async () => {
      await unmount();
      Object.assign(api, stubs);
    });

    test('opens with the instruction field ready, and the focus in it', async () => {
      assert.ok(instructionField(), 'the panel is open');
      // Compared by label: a failed comparison of two elements would print the whole DOM.
      assert.equal(document.activeElement?.getAttribute('aria-label'), 'compose.toolbar.aiReplyInstruction', 'typing goes to the instruction, not the reply');
      assert.equal(chats.length, asked, 'nothing is asked before the instruction is given');
    });

    test('a message reopened by Undo does not open the panel again', async () => {
      const editor = document.querySelector('.ProseMirror').editor;
      await React.act(async () => { editor.commands.setContent('<p>Approved.</p>'); });
      await click(button('compose.send'));
      await React.act(async () => {});
      const undo = useStore.getState().notifications.find(n => n.onUndo);
      assert.ok(undo, 'the send is held with Undo');
      await React.act(async () => { await undo.onUndo(); });
      const reopened = useStore.getState().composeData;
      assert.equal(reopened.restored, true, 'precondition: the message was reopened');
      assert.equal(reopened.aiReply, undefined);
    });
  });

  describe('with a signature', () => {
    let accountsBefore;
    before(async () => {
      accountsBefore = useStore.getState().accounts;
      useStore.setState({ accounts: [{ id: 'acct', enabled: true, email_address: 'me@example.invalid', name: 'Me', sender_name: 'Jordan Lee', color: '#fff', signature: '<p>Jordan Lee<br>Purchasing</p>' }] });
      await mount({
        accountId: 'acct', isReply: true, subject: 'Re: Artwork', body: '', cc: [],
        to: [ANA], originalFrom: [ANA], inReplyTo: '<m3@example.invalid>',
      });
    });
    after(async () => {
      await unmount();
      useStore.setState({ accounts: accountsBefore });
    });
    const ask = async () => {
      await openAiMenu();
      await press(button('compose.toolbar.aiReply'));
      await click(button('compose.toolbar.aiReplyGenerate'));
      await React.act(async () => {});
      return chats.at(-1)[0].content;
    };

    test('leaves the closing to the signature the composer adds', async () => {
      assert.match(await ask(), /Do not add a signature/);
    });

    test('signs with the sender\'s name once the signature is turned off for this message', async () => {
      await click(document.querySelector('button[title="compose.insertSignature"]'));
      assert.equal(document.querySelector('button[title="compose.insertSignature"]').getAttribute('aria-pressed'), 'false', 'precondition: the signature is off');
      assert.match(await ask(), /Sign off with the name Jordan Lee\./);
    });
  });

  describe('in a new message', () => {
    before(() => mount({ accountId: 'acct', to: ['Bob <bob@example.invalid>'], cc: [], subject: 'Quote', body: '' }));
    after(() => unmount());

    test('Reply with AI is not offered, since there is nothing to reply to', async () => {
      await openAiMenu();
      assert.ok(button('compose.toolbar.aiWriteDraft'), 'the AI menu is open');
      assert.equal(button('compose.toolbar.aiReply'), undefined);
    });

    test('Write draft writes from the subject and recipients, without asking for an instruction', async () => {
      const asked = chats.length;
      answer = 'Hi Bob,\n\nCould you send a quote?';
      await press(button('compose.toolbar.aiWriteDraft'));
      await React.act(async () => {});
      assert.equal(instructionField(), null);
      assert.equal(chats.length, asked + 1);
      assert.match(chats.at(-1)[1].content, /^Subject: Quote\nTo: Bob <bob@example\.invalid>/);
      assert.equal(purposes.at(-1), 'compose');
    });
  });
});

describe('pasting text copied from an email', () => {
  // What Chrome puts on the clipboard for a phrase copied out of an email shown as sent: the
  // words wrapped in the frame's white page and #1a1a1a text. utils/editorPaste.editor.test.js
  // covers the other shapes a copy takes; this checks the composer is wired to drop the colors.
  const COPIED = `<meta charset='utf-8'><span style="color: rgb(26, 26, 26); font-family: -apple-system, Arial, sans-serif; font-size: 14px; font-style: normal; font-variant-ligatures: normal; font-variant-caps: normal; font-weight: 400; letter-spacing: normal; orphans: 2; text-align: start; text-indent: 0px; text-transform: none; widows: 2; word-spacing: 0px; -webkit-text-stroke-width: 0px; white-space: normal; background-color: rgb(255, 255, 255); text-decoration-thickness: initial; text-decoration-style: initial; text-decoration-color: initial; display: inline !important; float: none;">ice resurfacer is booked for</span>`;
  const Host = () => (useStore(s => s.composing) ? React.createElement(ComposeModal) : null);
  const posted = [];
  let unmount;
  before(async () => {
    useStore.setState({
      plaintextEmail: false, notifications: [], composing: false, composeData: null,
      accounts: [{ id: 'acct', enabled: true, email_address: 'me@example.invalid', name: 'Me', color: '#fff' }],
    });
    api.post = async (path, payload) => { posted.push({ path, payload }); return { ok: true }; };
    useStore.getState().openCompose({ accountId: 'acct', to: ['Bob <bob@example.invalid>'], cc: [], subject: 'Rink', body: '' });
    const root = createRoot(document.getElementById('root'));
    await React.act(async () => { root.render(React.createElement(Host)); });
    await React.act(async () => {});
    unmount = () => React.act(async () => root.unmount());
  });
  after(() => unmount());

  test('the message is sent without the colors of the email the text came from', async () => {
    const editor = document.querySelector('.ProseMirror').editor;
    // An explicit event, because jsdom has no ClipboardEvent for prosemirror-view to construct.
    await React.act(async () => { editor.view.pasteHTML(COPIED, new window.Event('paste')); });
    const send = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'compose.send');
    await React.act(async () => { send.click(); });
    await React.act(async () => {});
    assert.equal(posted.length, 1);
    assert.equal(posted[0].path, '/mail/send');
    assert.match(posted[0].payload.body, /ice resurfacer is booked for/);
    assert.doesNotMatch(posted[0].payload.body, /background-color|(?<![\w-])color\s*:/);
  });
});

describe('pasting into the signature and the quoted message', () => {
  // What Chrome puts on the clipboard for two paragraphs copied out of the message pane: each <p>
  // carries the email frame's white page and #1a1a1a text. utils/contentEditablePaste.test.js
  // covers the other shapes a copy takes; this checks both areas are wired to drop the colors.
  const PAGE = 'color: rgb(26, 26, 26); font-family: -apple-system, Arial, sans-serif; font-size: 14px; font-style: normal; font-variant-ligatures: normal; font-variant-caps: normal; font-weight: 400; letter-spacing: normal; orphans: 2; text-align: start; text-indent: 0px; text-transform: none; widows: 2; word-spacing: 0px; -webkit-text-stroke-width: 0px; white-space: normal; background-color: rgb(255, 255, 255); text-decoration-thickness: initial; text-decoration-style: initial; text-decoration-color: initial;';
  const COPIED = `<meta charset='utf-8'><p id="p1" style="${PAGE}">Hi Marty,</p><p id="p2" style="${PAGE}">The ice resurfacer is booked.</p>`;
  const Host = () => (useStore(s => s.composing) ? React.createElement(ComposeModal) : null);
  const posted = [];

  // jsdom has no editing, so this stands in for the browser twice: insertHTML puts its HTML at
  // the caret and fires input, and a paste the page does not cancel inserts the clipboard's HTML
  // as it is, which is what the browser's own paste keeps of the colors.
  function insertAtCaret(target, html) {
    const selection = window.getSelection();
    let range = selection.rangeCount ? selection.getRangeAt(0) : null;
    if (!range || !target.contains(range.commonAncestorContainer)) {
      range = document.createRange();
      range.selectNodeContents(target);
      range.collapse(false);
    }
    range.deleteContents();
    range.insertNode(range.createContextualFragment(html));
    target.dispatchEvent(new window.Event('input', { bubbles: true }));
  }
  function paste(target, html) {
    document.execCommand = (command, showUi, value) => {
      if (command !== 'insertHTML') return false;
      insertAtCaret(target, value);
      return true;
    };
    try {
      const event = new window.Event('paste', { bubbles: true, cancelable: true });
      event.clipboardData = { getData: type => (type === 'text/html' ? html : '') };
      target.dispatchEvent(event);
      if (!event.defaultPrevented) insertAtCaret(target, html);
    } finally {
      delete document.execCommand;
    }
  }

  // Opens a reply with a signature and a quoted message, pastes the copy into both, and sends it.
  // Returns the payload the server was sent.
  async function pasteAndSend({ phone }) {
    posted.length = 0;
    useStore.setState({
      plaintextEmail: false, notifications: [], composing: false, composeData: null,
      accounts: [{ id: 'acct', enabled: true, email_address: 'me@example.invalid', name: 'Me', color: '#fff', signature: '<p>Marty Example</p>' }],
    });
    api.post = async (path, payload) => { posted.push({ path, payload }); return { ok: true }; };
    useStore.getState().openCompose({
      accountId: 'acct', isReply: true, to: ['Bob <bob@example.invalid>'], cc: [], subject: 'Re: Rink', body: '',
      quotedBodyHtml: '<p>Original message</p>',
    });
    const width = window.innerWidth;
    if (phone) Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 375 });
    const root = createRoot(document.getElementById('root'));
    try {
      await React.act(async () => { root.render(React.createElement(Host)); });
      await React.act(async () => {});
      const buttons = () => [...document.querySelectorAll('button')];
      // Only the phone layout shows Reply and Reply All side by side.
      assert.equal(buttons().some(b => b.textContent === 'compose.replyAll'), phone, 'precondition: the layout under test is rendered');
      const editable = (text) => [...document.querySelectorAll('[contenteditable]')].find(el => el.textContent.includes(text));
      const signature = editable('Marty Example');
      const quoted = editable('Original message');
      assert.ok(signature && quoted, 'precondition: the signature and the quoted message are editable');
      await React.act(async () => { paste(signature, COPIED); });
      await React.act(async () => { paste(quoted, COPIED); });
      await React.act(async () => { buttons().find(b => b.textContent.trim() === 'compose.send').click(); });
      await React.act(async () => {});
      assert.equal(posted.length, 1);
      return posted[0].payload;
    } finally {
      await React.act(async () => root.unmount());
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
    }
  }

  function assertNoCopiedColor({ editedSignature, quotedBodyHtml }) {
    for (const [name, html] of [['signature', editedSignature], ['quoted message', quotedBodyHtml]]) {
      assert.match(html, /The ice resurfacer is booked\./, `the paste reached the ${name}`);
      assert.doesNotMatch(html, /background-color|(?<![\w-])color\s*:/, `the ${name} carries no copied color`);
    }
  }

  test('the reply is sent without the colors of the email the text came from', async () => {
    assertNoCopiedColor(await pasteAndSend({ phone: false }));
  });

  test('and so it is from the phone layout, which has its own quoted message', async () => {
    assertNoCopiedColor(await pasteAndSend({ phone: true }));
  });
});

// Locking swaps the mail view for the lock screen, which unmounts the composer. It reopens on
// unlock from the store, so it has to leave its current state there, not what it was opened with.
describe('locking the screen while composing', () => {
  // Stands in for the server's lock stash: PUT stores, GET hands it back once.
  function stubComposeStash() {
    const stored = new Map();
    const realPut = api.putComposeStash;
    const realTake = api.takeComposeStash;
    api.putComposeStash = async (token, data) => { stored.set(token, data); return { ok: true }; };
    api.takeComposeStash = async (token) => {
      if (!stored.has(token)) throw Object.assign(new Error('Not found'), { status: 404 });
      const data = stored.get(token);
      stored.delete(token);
      return { data };
    };
    return { stored, restore: () => { api.putComposeStash = realPut; api.takeComposeStash = realTake; } };
  }

  test('reopens with the text and the draft written since it was opened', async () => {
    const accounts = useStore.getState().accounts;
    const close = await openDraft({ plaintextEmail: false, body: GMAIL_DRAFT });
    let editor = document.querySelector('.ProseMirror').editor;
    await React.act(async () => { editor.commands.insertContent(' Saved part.'); });
    await hideTab();
    assert.equal(saved.at(-1).existingUid, 7, 'precondition: the autosave replaced the opened draft');
    await React.act(async () => { editor.commands.insertContent(' Typed after the autosave.'); });

    // The composer's state goes to the server while locked (GHSA-9gm3-4jrr-28mw), not the page.
    const stash = stubComposeStash();
    try {
      await React.act(async () => { useStore.getState().setLocked(true); });
      await close();
      await React.act(async () => {});
      const kept = stash.stored.get(useStore.getState().lockCompose.token);
      assert.equal(useStore.getState().composeData, null, 'the page holds no copy while locked');
      assert.equal(useStore.getState().lockCompose.data, undefined, 'nor once the server has it');
      assert.match(kept.body, /Typed after the autosave\./);
      assert.equal(kept.draftUid, 8, 'it keeps saving into the draft the autosave wrote');
      assert.equal(kept.restored, true);

      // As in the browser: unlock fetches it back and remounts the composer at once, and the
      // accounts (cleared by the lock) load again after it.
      assert.equal(await useStore.getState().restoreLockedCompose(), 'restored');
      assert.equal(useStore.getState().composing, true, 'the composer reopens after unlock');
      await React.act(async () => { useStore.getState().setLocked(false); });
    } finally {
      stash.restore();
    }
    assert.deepEqual(useStore.getState().accounts, [], 'precondition: no accounts when it mounts');
    saved.length = 0;
    const root = createRoot(document.getElementById('root'));
    await React.act(async () => { root.render(React.createElement(ComposeModal)); });
    await React.act(async () => {});
    await React.act(async () => { useStore.setState({ accounts }); });
    await React.act(async () => {});
    editor = document.querySelector('.ProseMirror').editor;
    assert.match(editor.getHTML(), /Typed after the autosave\./);
    await hideTab();
    assert.equal(saved.length, 1, 'the unsaved part is saved, rather than dropped');
    assert.equal(saved[0].existingUid, 8, 'into the same draft, not a second one');
    assert.equal(saved[0].accountId, 'acct', 'from the account it was written from');
    await React.act(async () => root.unmount());
    useStore.setState({ composing: false, composeData: null });
  });

  test('an autosave that answers after the lock points the reopened composer at its copy', async () => {
    const close = await openDraft({ plaintextEmail: false, body: GMAIL_DRAFT });
    const editor = document.querySelector('.ProseMirror').editor;
    await React.act(async () => { editor.commands.insertContent(' Saving as it locks.'); });
    let answer;
    const realSave = api.saveDraft;
    api.saveDraft = () => new Promise(resolve => { answer = resolve; });
    const stash = stubComposeStash();
    try {
      await hideTab(); // the autosave is out
      assert.ok(answer, 'precondition: an autosave in flight');
      await React.act(async () => { useStore.getState().setLocked(true); });
      await close();
      await React.act(async () => { answer({ uid: 9, folder: 'Drafts' }); await new Promise(r => setTimeout(r, 0)); });
      assert.equal(await useStore.getState().restoreLockedCompose(), 'restored');
      assert.equal(useStore.getState().composeData.draftUid, 9, 'the copy the late save wrote');
    } finally {
      api.saveDraft = realSave;
      stash.restore();
      useStore.getState().setLocked(false);
      useStore.setState({ composing: false, composeData: null, accounts: [{ id: 'acct', enabled: true, email_address: 'me@example.invalid', name: 'Me', color: '#fff' }] });
    }
  });
});

describe('AI writing actions and the signature toggle', () => {
  // The prompt tells the model which signature follows its text, so it does not sign off above it
  // (utils/aiSenderNote.js). With the signature turned off (#555) handleSend sends none, so the
  // note has to say so too, or a drafted message goes out with neither a sign-off nor a signature.
  const Host = () => (useStore(s => s.composing) ? React.createElement(ComposeModal) : null);
  const mouseDown = el => React.act(async () => { el.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true })); });

  // Opens a new message, turns the signature off when asked, runs Write a draft, and returns the
  // system prompt the model was given.
  async function draftSystemPrompt({ signatureOn }) {
    const chats = [];
    const realAi = api.ai;
    const realParser = globalThis.DOMParser;
    api.ai = { ...realAi, status: async () => ({ enabled: true, features: { compose: true } }), chat: async (messages) => { chats.push(messages); return 'Drafted.'; } };
    globalThis.DOMParser = window.DOMParser; // signatureText reads the signature through it
    useStore.setState({
      plaintextEmail: false, notifications: [], composing: false, composeData: null, prepareComposeSwitch: null,
      accounts: [{ id: 'acct', enabled: true, email_address: 'me@example.invalid', name: 'Work', sender_name: 'Marty Example', color: '#fff', signature: '<p>Marty Example<br>Rink manager</p>' }],
    });
    useStore.getState().openCompose({ accountId: 'acct', to: ['Bob <bob@example.invalid>'], cc: [], subject: 'Ice time', body: '' });
    const root = createRoot(document.getElementById('root'));
    try {
      await React.act(async () => { root.render(React.createElement(Host)); });
      await React.act(async () => {});
      const toggle = document.querySelector('button[aria-label="compose.insertSignature"]');
      assert.ok(toggle, 'precondition: the signature toggle is shown');
      if (!signatureOn) {
        await React.act(async () => { toggle.click(); });
        assert.equal(toggle.getAttribute('aria-pressed'), 'false');
      }
      const more = document.querySelector('button[aria-label="message.more"]');
      if (more?.getAttribute('aria-expanded') === 'false') await mouseDown(more);
      const aiButton = document.querySelector('button[title="compose.toolbar.aiAssist"]');
      assert.ok(aiButton, 'precondition: the AI actions are enabled');
      await mouseDown(aiButton);
      const draft = [...document.querySelectorAll('button')].find(b => b.textContent === 'compose.toolbar.aiWriteDraft');
      assert.ok(draft, 'precondition: the AI menu opened');
      await mouseDown(draft);
      await React.act(async () => {});
      assert.equal(chats.length, 1, 'one request went to the model');
      return chats[0][0].content;
    } finally {
      await React.act(async () => root.unmount());
      api.ai = realAi;
      globalThis.DOMParser = realParser;
    }
  }

  test('with the signature on, the model is told it follows and must not sign off', async () => {
    const system = await draftSystemPrompt({ signatureOn: true });
    assert.match(system, /signature is added automatically below/);
    assert.match(system, /Marty Example\nRink manager/);
  });

  test('with the signature turned off, the model signs off as the sender instead', async () => {
    const system = await draftSystemPrompt({ signatureOn: false });
    assert.doesNotMatch(system, /signature is added automatically/);
    assert.doesNotMatch(system, /Rink manager/);
    assert.match(system, /No signature is added, so sign the email off as Marty Example\./);
  });
});

describe('recipient fields (#806)', () => {
  async function mountNew() {
    useStore.setState({ plaintextEmail: false, composing: false, composeData: null, prepareComposeSwitch: null });
    useStore.getState().openCompose({ accountId: 'acct' });
    const root = createRoot(document.getElementById('root'));
    await React.act(async () => { root.render(React.createElement(ComposeModal)); });
    await React.act(async () => {});
    return () => React.act(async () => root.unmount());
  }
  const toRow = () => [...document.querySelectorAll('span')].find(s => s.textContent === 'compose.to').parentElement;
  const toChips = () => [...toRow().querySelectorAll('span[title]')].map(s => s.title);
  const toInput = () => toRow().querySelector('input');
  async function typeInto(input, text) {
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    await React.act(async () => {
      setValue.call(input, text);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  }
  const key = (input, k) => React.act(async () => {
    const event = new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    return event.defaultPrevented;
  });

  test('a pasted list committed with Enter becomes one chip per address, quoted commas kept', async () => {
    const close = await mountNew();
    try {
      await typeInto(toInput(), 'Doug Coffin <doug@example.invalid>, "Smith, John" <john@example.invalid>,  ann@example.invalid');
      await key(toInput(), 'Enter');
      assert.deepEqual(toChips(), ['Doug Coffin <doug@example.invalid>', '"Smith, John" <john@example.invalid>', 'ann@example.invalid']);
      assert.equal(toInput().value, '');
    } finally { await close(); }
  });

  test('a pasted list committed by leaving the field is split the same way', async () => {
    const close = await mountNew();
    try {
      await typeInto(toInput(), 'a@example.invalid, b@example.invalid');
      await React.act(async () => { toInput().dispatchEvent(new window.FocusEvent('blur')); toInput().dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })); });
      assert.deepEqual(toChips(), ['a@example.invalid', 'b@example.invalid']);
    } finally { await close(); }
  });

  test('leaving the field keeps a mailto: still waiting for its address (#925)', async () => {
    const close = await mountNew();
    try {
      await typeInto(toInput(), 'mailto:');
      await React.act(async () => { toInput().dispatchEvent(new window.FocusEvent('blur')); toInput().dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })); });
      assert.deepEqual(toChips(), []);
      assert.equal(toInput().value, 'mailto:');
      await typeInto(toInput(), 'mailto:ann@example.invalid');
      await React.act(async () => { toInput().dispatchEvent(new window.FocusEvent('blur')); toInput().dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })); });
      assert.deepEqual(toChips(), ['ann@example.invalid']);
      assert.equal(toInput().value, '');
    } finally { await close(); }
  });

  test('a comma typed inside a quoted name is part of the name; outside it, it commits', async () => {
    const close = await mountNew();
    try {
      await typeInto(toInput(), '"Coffin');
      assert.equal(await key(toInput(), ','), false, 'the comma is typed, not taken as the end of the address');
      assert.deepEqual(toChips(), []);
      await typeInto(toInput(), 'bob@example.invalid');
      assert.equal(await key(toInput(), ','), true);
      assert.deepEqual(toChips(), ['bob@example.invalid']);
    } finally { await close(); }
  });
});

// #870: the reminder reads what the sender wrote. A reopened draft brings its quote back into the
// body, and words in it ask for nothing. The i18n stub hands back keys, so the one keyword is the
// key itself.
describe('the forgotten-attachment reminder (#870)', () => {
  const WORD = 'compose.attachmentKeywords';
  let realPost;
  const posted = [];
  before(() => {
    realPost = api.post;
    api.post = async (path, body) => { posted.push({ path, body }); return { sentFolder: 'Sent' }; };
    globalThis.requestAnimationFrame ??= cb => setTimeout(() => cb(Date.now()), 0);
  });
  after(() => { api.post = realPost; });

  async function sendDraft({ body, plaintextEmail = false }) {
    posted.length = 0;
    const close = await openDraft({ plaintextEmail, body });
    try {
      const send = [...document.querySelectorAll('button')].find(b => b.textContent === 'compose.send');
      await React.act(async () => { send.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
      await React.act(async () => {});
      const warned = [...document.querySelectorAll('*')].some(el => el.children.length === 0 && el.textContent === 'compose.forgottenAttachment.title');
      return { warned, sent: posted.some(p => p.path === '/mail/send') };
    } finally {
      await close();
      useStore.setState({ composing: false, composeData: null, notifications: [] });
    }
  }

  test('a word in the quote of a reopened reply does not ask', async () => {
    const result = await sendDraft({ body: `<p>Thanks, sounds good.</p><p>On 12/8/2026, 9:00 AM, Ann wrote:</p><p>Here is the ${WORD}.</p>` });
    assert.deepEqual(result, { warned: false, sent: true });
  });

  test('nor in another client\'s blockquote', async () => {
    const result = await sendDraft({ body: `<p>Thanks.</p><blockquote><p>See the ${WORD}.</p></blockquote>` });
    assert.deepEqual(result, { warned: false, sent: true });
  });

  test('nor in the "> " lines of a reopened plain-text reply', async () => {
    const result = await sendDraft({ plaintextEmail: true, body: `Thanks.\n\n---\nOn 12/8/2026, Ann wrote:\n> the ${WORD}` });
    assert.deepEqual(result, { warned: false, sent: true });
  });

  test('the word in what the sender wrote still asks', async () => {
    const result = await sendDraft({ body: `<p>The ${WORD} is below.</p><p>On 12/8/2026, Ann wrote:</p><p>ok</p>` });
    assert.deepEqual(result, { warned: true, sent: false });
  });
});

describe('recipient mailto: paste and parsing', () => {
  async function mountNew(composeData = {}) {
    useStore.setState({
      plaintextEmail: false,
      composing: false,
      composeData: null,
      prepareComposeSwitch: null,
      accounts: [{ id: 'acct', enabled: true, email_address: 'me@example.invalid', name: 'Me', color: '#fff' }],
    });
    useStore.getState().openCompose({ accountId: 'acct', ...composeData });
    const root = createRoot(document.getElementById('root'));
    await React.act(async () => { root.render(React.createElement(ComposeModal)); });
    await React.act(async () => {});
    return () => React.act(async () => root.unmount());
  }

  const rowOf = (label) => [...document.querySelectorAll('span')].find(s => s.textContent === label).parentElement;
  const chipsOf = (label) => [...rowOf(label).querySelectorAll('span[title]')].map(s => s.title);
  const inputOf = (label) => rowOf(label).querySelector('input');

  async function pasteInto(input, clipboard) {
    const getData = typeof clipboard === 'string'
      ? (type) => (type === 'text/plain' ? clipboard : '')
      : (type) => clipboard[type] || '';
    let defaultPrevented = false;
    await React.act(async () => {
      const event = new window.Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: { getData } });
      input.dispatchEvent(event);
      defaultPrevented = event.defaultPrevented;
    });
    return defaultPrevented;
  }

  async function typeInto(input, text, extra = {}) {
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    await React.act(async () => {
      setValue.call(input, text);
      const ev = new window.Event('input', { bubbles: true });
      for (const [k, v] of Object.entries(extra)) {
        Object.defineProperty(ev, k, { value: v });
      }
      input.dispatchEvent(ev);
    });
  }

  const pressKey = (input, key) => React.act(async () => {
    const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    return event.defaultPrevented;
  });

  for (const label of ['compose.to', 'compose.cc', 'compose.bcc']) {
    test(`pasting a mailto: address into ${label} strips the prefix immediately and commits cleanly`, async () => {
      const close = await mountNew({ cc: ['existing@example.invalid'], bcc: ['existing@example.invalid'] });
      try {
        const input = inputOf(label);
        const prevented = await pasteInto(input, 'mailto:support@example.invalid?subject=Help');
        assert.equal(prevented, true);
        assert.equal(input.value, 'support@example.invalid');
        await pressKey(input, 'Enter');
        assert.equal(input.value, '');
        assert.equal(chipsOf(label).at(-1), 'support@example.invalid');
      } finally { await close(); }
    });
  }

  test('pasting a mailto: address on mobile layout strips the prefix and commits on blur', async () => {
    const width = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 375 });
    let close;
    try {
      close = await mountNew();
      const input = inputOf('compose.to');
      const prevented = await pasteInto(input, 'MAILTO:support@example.invalid');
      assert.equal(prevented, true);
      assert.equal(input.value, 'support@example.invalid');
      await React.act(async () => {
        input.dispatchEvent(new window.FocusEvent('blur'));
        input.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true }));
      });
      assert.deepEqual(chipsOf('compose.to'), ['support@example.invalid']);
    } finally {
      if (close) await close();
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
    }
  });

  test('pasting multiple mailto: addresses splits them into separate chips without prefixes', async () => {
    const close = await mountNew();
    try {
      const input = inputOf('compose.to');
      const prevented = await pasteInto(input, 'mailto:alice@example.invalid?to=bob+1@example.invalid&subject=Hello, world');
      assert.equal(prevented, true);
      assert.equal(input.value, '');
      assert.deepEqual(chipsOf('compose.to'), ['alice@example.invalid', 'bob+1@example.invalid']);
    } finally { await close(); }
  });

  test('falls back to text/uri-list when text/plain is empty and strips mailto: on insertFromPaste input', async () => {
    const close = await mountNew();
    try {
      const input = inputOf('compose.to');
      const prevented = await pasteInto(input, { 'text/uri-list': '# copied link\r\nmailto:uri@example.invalid\r\n' });
      assert.equal(prevented, true);
      assert.equal(input.value, 'uri@example.invalid');
      await pressKey(input, 'Enter');
      await typeInto(input, 'mailto:fallback@example.invalid', { inputType: 'insertFromPaste' });
      assert.equal(input.value, 'fallback@example.invalid');
      await pressKey(input, 'Enter');
      assert.deepEqual(chipsOf('compose.to'), ['uri@example.invalid', 'fallback@example.invalid']);
    } finally { await close(); }
  });

  test('sending with an uncommitted mailto: in To strips the prefix before posting', async () => {
    const posted = [];
    const realPost = api.post;
    api.post = async (path, body) => { posted.push({ path, body }); return { sentFolder: 'Sent' }; };
    let close;
    try {
      close = await mountNew({ subject: 'Hello' });
      const input = inputOf('compose.to');
      await typeInto(input, 'mailto:direct@example.invalid');
      const sendBtn = [...document.querySelectorAll('button')].find(b => b.textContent === 'compose.send');
      await React.act(async () => { sendBtn.click(); });
      await React.act(async () => {});
      const sent = posted.find(p => p.path === '/mail/send')?.body;
      assert.ok(sent, 'the message was sent');
      assert.deepEqual(sent.to, ['direct@example.invalid']);
    } finally {
      if (close) await close();
      api.post = realPost;
    }
  });

  test('a plain single-address paste is left to the browser and quoted commas do not commit early', async () => {
    const close = await mountNew();
    try {
      const input = inputOf('compose.to');
      const prevented = await pasteInto(input, 'plain@example.invalid');
      assert.equal(prevented, false);
      await typeInto(input, '"Smith');
      assert.equal(await pressKey(input, ','), false);
      assert.deepEqual(chipsOf('compose.to'), []);
    } finally { await close(); }
  });
});
