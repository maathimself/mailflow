import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { isTextField, settingsEscapeAction } from './settingsEscape.js';

const { document } = new JSDOM('<body></body>').window;
const el = (html) => { const box = document.createElement('div'); box.innerHTML = html; return box.firstElementChild; };
const esc = (target, extra = {}) => ({ key: 'Escape', defaultPrevented: false, target, ...extra });

test('text fields are left, everything else closes Settings', () => {
  for (const html of ['<input>', '<input type="search">', '<input type="email">', '<input type="password">', '<textarea></textarea>']) {
    assert.equal(isTextField(el(html)), true, html);
    assert.equal(settingsEscapeAction(esc(el(html)), document), 'blur', html);
  }
  for (const html of ['<input type="checkbox">', '<input type="radio">', '<input type="range">', '<button></button>', '<select></select>', '<div></div>']) {
    assert.equal(isTextField(el(html)), false, html);
    assert.equal(settingsEscapeAction(esc(el(html)), document), 'close', html);
  }
  assert.equal(settingsEscapeAction(esc(document.body), document), 'close');
});

test('a key someone else used, another key, or an open menu or dialog: nothing', () => {
  assert.equal(settingsEscapeAction(esc(document.body, { defaultPrevented: true }), document), null);
  assert.equal(settingsEscapeAction({ key: 'Enter', target: document.body }, document), null);
  for (const role of ['menu', 'dialog', 'listbox']) {
    const open = el(`<div role="${role}"></div>`);
    document.body.appendChild(open);
    assert.equal(settingsEscapeAction(esc(document.body), document), null, role);
    open.remove();
  }
});
