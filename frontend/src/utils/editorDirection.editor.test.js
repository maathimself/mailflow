// Editor-level tests for the composer's text direction (editorDirection.js): a real Tiptap
// Editor against jsdom, run through Tiptap's own setTextDirection command, since the extension
// only works together with it. TextAlign is here because the composer has both on a paragraph.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

// Tiptap reads browser globals at import time, so the DOM has to exist first. That rules out
// static imports here and is why the modules under test are pulled in with await import().
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  pretendToBeVisual: true,
  url: 'https://mailflow.test/',
});
const { window } = dom;

for (const key of [
  'window', 'document', 'DOMParser', 'Node', 'Element', 'HTMLElement', 'Event',
  'MouseEvent', 'KeyboardEvent', 'MutationObserver', 'Range', 'getComputedStyle',
]) {
  Object.defineProperty(globalThis, key, {
    value: key === 'window' ? window : window[key],
    configurable: true,
    writable: true,
  });
}
// navigator is a getter-only property on globalThis in Node, so it needs defineProperty.
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
globalThis.requestAnimationFrame = cb => setTimeout(() => cb(Date.now()), 0);
globalThis.cancelAnimationFrame = id => clearTimeout(id);

const { Editor } = await import('@tiptap/core');
const { default: StarterKit } = await import('@tiptap/starter-kit');
const { TextAlign } = await import('@tiptap/extension-text-align');
const { BlockDirection } = await import('./editorDirection.js');

const editors = [];

function makeEditor(content) {
  const element = window.document.createElement('div');
  window.document.getElementById('root').appendChild(element);
  const editor = new Editor({
    element,
    extensions: [StarterKit, TextAlign.configure({ types: ['heading', 'paragraph'] }), BlockDirection],
    content,
  });
  editors.push(editor);
  return editor;
}

// The position where the text that reads `text` starts, inside its block.
function inside(editor, text) {
  let found = null;
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text === text) found = pos;
  });
  assert.notEqual(found, null, `"${text}" is in the document`);
  return found;
}

// What the editor would send. StarterKit keeps an empty paragraph after a list that ends the
// document, which says nothing about direction.
const sent = editor => editor.getHTML().replace(/<p><\/p>$/, '');

after(() => {
  for (const editor of editors) editor.destroy();
  dom.window.close();
});

describe('mail written without picking a direction', () => {
  test('has no dir on any block', () => {
    const html = '<h2>Title</h2><p>One</p><ul><li><p>Item</p></li></ul><ol><li><p>Step</p></li></ol>';
    const editor = makeEditor(html);
    editor.commands.insertContentAt(inside(editor, 'One'), 'more ');
    editor.chain().setTextSelection(inside(editor, 'Item')).splitListItem('listItem').run();
    assert.doesNotMatch(editor.getHTML(), /\bdir=/);
  });
});

describe('picking a direction', () => {
  test('sets it on the paragraphs and headings in the selection, and on no others', () => {
    const editor = makeEditor('<p>One</p><h2>Two</h2><p>Three</p>');
    editor.chain().setTextSelection({ from: inside(editor, 'One'), to: inside(editor, 'Two') }).setTextDirection('rtl').run();
    assert.equal(editor.getHTML(), '<p dir="rtl">One</p><h2 dir="rtl">Two</h2><p>Three</p>');
  });

  test('shows as the active direction of the selection', () => {
    const editor = makeEditor('<p>One</p><p>Two</p>');
    editor.chain().setTextSelection(inside(editor, 'One')).setTextDirection('rtl').run();
    assert.equal(editor.isActive({ dir: 'rtl' }), true);
    assert.equal(editor.isActive({ dir: 'ltr' }), false);
    editor.commands.setTextSelection(inside(editor, 'Two'));
    assert.equal(editor.isActive({ dir: 'rtl' }), false);
  });

  test('is replaced by the other direction', () => {
    const editor = makeEditor('<p dir="rtl">One</p>');
    editor.chain().setTextSelection(inside(editor, 'One')).setTextDirection('ltr').run();
    assert.equal(editor.getHTML(), '<p dir="ltr">One</p>');
  });

  test('leaves the alignment as it was', () => {
    const editor = makeEditor('<p style="text-align: center;">One</p>');
    editor.chain().setTextSelection(inside(editor, 'One')).setTextDirection('rtl').run();
    assert.equal(editor.getHTML(), '<p style="text-align: center;" dir="rtl">One</p>');
  });

  test('carries on into the next paragraph', () => {
    const editor = makeEditor('<p>One</p>');
    editor.chain().setTextSelection(inside(editor, 'One')).setTextDirection('rtl').run();
    editor.chain().setTextSelection(editor.state.doc.content.size - 1).splitBlock().insertContent('Two').run();
    assert.equal(editor.getHTML(), '<p dir="rtl">One</p><p dir="rtl">Two</p>');
  });

  test('is one step to undo', () => {
    const editor = makeEditor('<p>One</p><p>Two</p>');
    editor.chain().selectAll().setTextDirection('rtl').run();
    editor.commands.undo();
    assert.equal(editor.getHTML(), '<p>One</p><p>Two</p>');
  });
});

describe('lists', () => {
  test('a direction picked inside a list goes on the list, so its bullets change side', () => {
    const editor = makeEditor('<ul><li><p>One</p></li><li><p>Two</p></li></ul>');
    editor.chain().setTextSelection(inside(editor, 'Two')).setTextDirection('rtl').run();
    assert.equal(sent(editor), '<ul dir="rtl"><li><p>One</p></li><li><p dir="rtl">Two</p></li></ul>');
  });

  for (const [command, tag] of [['toggleBulletList', 'ul'], ['toggleOrderedList', 'ol']]) {
    test(`a ${tag} made from a paragraph with a direction takes it`, () => {
      const editor = makeEditor('<p dir="rtl">One</p>');
      editor.chain().setTextSelection(inside(editor, 'One'))[command]().run();
      assert.equal(sent(editor), `<${tag} dir="rtl"><li><p dir="rtl">One</p></li></${tag}>`);
    });
  }

  test('making the list and giving it the direction undo together', () => {
    const editor = makeEditor('<p dir="rtl">One</p>');
    editor.chain().setTextSelection(inside(editor, 'One')).toggleBulletList().run();
    editor.commands.undo();
    assert.equal(sent(editor), '<p dir="rtl">One</p>');
  });

  test('a nested list takes its own first item\'s direction', () => {
    const editor = makeEditor('<ul><li><p>One</p></li><li><p dir="rtl">Two</p></li></ul>');
    editor.chain().setTextSelection(inside(editor, 'Two')).sinkListItem('listItem').run();
    assert.equal(sent(editor), '<ul><li><p>One</p><ul dir="rtl"><li><p dir="rtl">Two</p></li></ul></li></ul>');
  });

  test('a list that has a direction keeps it, whatever its first item says', () => {
    const editor = makeEditor('<ul dir="ltr"><li><p dir="rtl">One</p></li></ul>');
    editor.commands.insertContentAt(inside(editor, 'One'), 'more ');
    assert.equal(sent(editor), '<ul dir="ltr"><li><p dir="rtl">more One</p></li></ul>');
  });

  test('a list with no direction anywhere stays without one', () => {
    const editor = makeEditor('<p>One</p>');
    editor.chain().setTextSelection(inside(editor, 'One')).toggleBulletList().run();
    assert.equal(sent(editor), '<ul><li><p>One</p></li></ul>');
  });
});

describe('a direction already in the HTML (a reopened draft, pasted text)', () => {
  test('is kept on paragraphs, headings and lists', () => {
    const html = '<h1 dir="auto">Title</h1><p dir="rtl">One</p><ol dir="rtl"><li><p>Step</p></li></ol><p dir="ltr">Two</p>';
    assert.equal(sent(makeEditor(html)), html);
  });

  test('is read whatever its case', () => {
    assert.equal(makeEditor('<p dir="RTL">One</p>').getHTML(), '<p dir="rtl">One</p>');
  });

  test('is dropped when it is not a direction', () => {
    assert.equal(makeEditor('<p dir="sideways">One</p><p dir="">Two</p>').getHTML(), '<p>One</p><p>Two</p>');
  });
});
