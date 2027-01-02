// Run with: node --test src/layouts.test.js
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LAYOUTS, DEFAULT_LAYOUT, normalizeLayout, applyLayout } from './layouts.js';

describe('normalizeLayout', () => {
  it('passes through every currently-valid preset key', () => {
    for (const key of Object.keys(LAYOUTS)) {
      assert.equal(normalizeLayout(key), key);
    }
  });

  it('coerces removed/legacy presets to the default (#207)', () => {
    for (const stale of ['classic', 'wide_reader', 'wide_list']) {
      assert.equal(normalizeLayout(stale), DEFAULT_LAYOUT);
    }
  });

  it('coerces unknown, empty, null, and undefined keys to the default', () => {
    assert.equal(normalizeLayout('nonsense'), DEFAULT_LAYOUT);
    assert.equal(normalizeLayout(''), DEFAULT_LAYOUT);
    assert.equal(normalizeLayout(null), DEFAULT_LAYOUT);
    assert.equal(normalizeLayout(undefined), DEFAULT_LAYOUT);
  });

  it('has a default that is itself a valid preset', () => {
    assert.ok(LAYOUTS[DEFAULT_LAYOUT], 'DEFAULT_LAYOUT must exist in LAYOUTS');
  });
});

// #596: List first is a full-width list with no reading pane beside it.
describe('List first', () => {
  it('is a preset of its own, joined by the opt-in Gmail and Superhuman layouts', () => {
    assert.equal(normalizeLayout('list'), 'list');
    assert.deepEqual(Object.keys(LAYOUTS).filter(k => LAYOUTS[k].listFirst), ['list', 'gmail', 'superhuman']);
    assert.equal(LAYOUTS.list.listWidth, null, 'no fixed list width: the list takes the content area');
  });
});

describe('Superhuman', () => {
  it('is the only preset with a rail', () => {
    assert.equal(normalizeLayout('superhuman'), 'superhuman');
    assert.deepEqual(Object.keys(LAYOUTS).filter(k => LAYOUTS[k].rail), ['superhuman']);
  });
});

it('uses the default for non-string and inherited property names', () => {
  for (const value of [42, ['list'], {}, 'constructor', 'toString', '__proto__']) {
    assert.equal(normalizeLayout(value), DEFAULT_LAYOUT);
  }
});

describe('Gmail', () => {
  it('is opt-in, full width and opens a message in place of the list', () => {
    assert.equal(DEFAULT_LAYOUT, 'comfortable');
    assert.equal(normalizeLayout('gmail'), 'gmail');
    assert.equal(LAYOUTS.gmail.listWidth, null);
    assert.equal(LAYOUTS.gmail.listFirst, true);
  });

  it('is carried to the document root by the shared contract, and removed when switching away', () => {
    const previous = globalThis.document;
    const root = { attributes: {}, style: { setProperty() {} }, setAttribute(k, v) { this.attributes[k] = v; } };
    globalThis.document = { documentElement: root };
    try {
      applyLayout('gmail');
      assert.equal(root.attributes['data-mailflow-layout'], 'gmail');
      applyLayout('comfortable');
      assert.equal(root.attributes['data-mailflow-layout'], 'comfortable');
    } finally { globalThis.document = previous; }
  });
});
