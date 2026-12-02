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
  it('is a preset of its own; Gmail (#781) is the only other list-first layout', () => {
    assert.equal(normalizeLayout('list'), 'list');
    assert.deepEqual(Object.keys(LAYOUTS).filter(k => LAYOUTS[k].listFirst), ['list', 'gmail']);
    assert.equal(LAYOUTS.list.listWidth, null, 'no fixed list width: the list takes the content area');
  });
});


it('applies the normalized layout as a root CSS hook', () => {
  const attributes = {};
  const properties = {};
  const previous = globalThis.document;
  globalThis.document = { documentElement: {
    setAttribute: (key, value) => { attributes[key] = value; },
    style: { setProperty: (key, value) => { properties[key] = value; } },
  } };
  try {
    applyLayout('list');
    assert.equal(attributes['data-mailflow-layout'], 'list');
    applyLayout('removed-layout');
    assert.equal(attributes['data-mailflow-layout'], DEFAULT_LAYOUT);
    assert.equal(properties['--layout-row-py'], `${LAYOUTS[DEFAULT_LAYOUT].rowPy}px`);
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});
