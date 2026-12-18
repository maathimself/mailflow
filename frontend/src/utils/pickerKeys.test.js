import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { pickerKeyDown } from './pickerKeys.js';

function picker() {
  const { document, KeyboardEvent } = new JSDOM('<body></body>').window;
  const box = document.createElement('div');
  box.innerHTML = '<input><div data-picker-row="action" tabindex="-1">New folder</div><div data-picker-row="folder" tabindex="-1">Projects</div><div data-picker-row="folder" tabindex="-1">Receipts</div>';
  document.body.appendChild(box);
  const clicked = [];
  box.querySelectorAll('[data-picker-row]').forEach(row => row.addEventListener('click', () => clicked.push(row.textContent)));
  const field = box.querySelector('input');
  const rows = [...box.querySelectorAll('[data-picker-row]')];
  const typed = [];
  const press = (key, init = {}) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    let stopped = false;
    event.stopPropagation = () => { stopped = true; };
    pickerKeyDown(event, box, { onType: ch => typed.push(ch) });
    return { prevented: event.defaultPrevented, stopped };
  };
  field.focus();
  return { document, field, rows, clicked, typed, press };
}

test('the arrows move from the filter through the rows and back', () => {
  const p = picker();
  p.press('ArrowDown');
  assert.equal(p.document.activeElement, p.rows[0]);
  p.press('ArrowDown'); p.press('ArrowDown'); p.press('ArrowDown');
  assert.equal(p.document.activeElement, p.rows[2], 'stops at the last');
  p.press('ArrowUp'); p.press('ArrowUp'); p.press('ArrowUp');
  assert.equal(p.document.activeElement, p.field, 'and goes back to the filter above the first');
});

test('Enter picks the focused row, or from the filter the first folder or contact it matched', () => {
  const p = picker();
  assert.equal(p.press('Enter').prevented, false, 'an empty filter picks nothing');
  assert.deepEqual(p.clicked, []);
  p.field.value = 'rec';
  p.press('Enter');
  assert.deepEqual(p.clicked, ['Projects'], 'the first folder row, not the plugin action above it');
  p.press('ArrowDown'); p.press('ArrowDown'); p.press('ArrowDown');
  assert.equal(p.press('Enter').prevented, true);
  assert.deepEqual(p.clicked, ['Projects', 'Receipts']);
  // A contact picker's rows are marked "contact": Enter in the filter takes the first one, still not the action row.
  const box = p.field.parentElement;
  box.querySelectorAll('[data-picker-row="folder"]').forEach(row => row.remove());
  box.insertAdjacentHTML('beforeend', '<button data-picker-row="contact" tabindex="-1">Casey Lee</button>');
  box.querySelector('[data-picker-row="contact"]').addEventListener('click', () => p.clicked.push('Casey Lee'));
  p.field.focus();
  p.field.value = 'ca';
  p.press('Enter');
  assert.deepEqual(p.clicked, ['Projects', 'Receipts', 'Casey Lee']);
});

test('keys stay in the picker, a letter on a row goes to the filter, Escape is left to close it', () => {
  const p = picker();
  p.press('ArrowDown');
  const letter = p.press('e');
  assert.deepEqual(letter, { prevented: true, stopped: true }, 'e never reaches the archive shortcut');
  assert.equal(p.document.activeElement, p.field);
  assert.deepEqual(p.typed, ['e']);
  assert.equal(p.press('j').stopped, true, 'typed into the filter, kept from the list');
  assert.deepEqual(p.press('Escape'), { prevented: false, stopped: false });
});
