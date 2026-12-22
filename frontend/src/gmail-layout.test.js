import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postcss from 'postcss';

const parse = file => postcss.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
const css = parse('./gmail-layout.css');
const reader = parse('./gmail-reader.css');

test('every shell, list and reader skin selector is opt-in', () => {
  for (const sheet of [css, reader]) {
    sheet.walkRules(rule => {
      for (const selector of rule.selectors) {
        assert.ok(selector.startsWith('[data-mailflow-layout="gmail"] '), selector);
      }
    });
  }
});

test('Gmail mobile toolbar wraps without reducing its touch targets', () => {
  const declarations = selector => {
    const values = {};
    css.walkRules(selector, rule => rule.walkDecls(decl => { values[decl.prop] = decl.value; }));
    return values;
  };
  const header = declarations('[data-mailflow-layout="gmail"] .mail-mobile-header');
  const buttons = declarations('[data-mailflow-layout="gmail"] .mail-mobile-header > button');
  assert.equal(header['flex-wrap'], 'wrap');
  assert.equal(buttons['min-width'], '44px');
  assert.equal(buttons['min-height'], '44px');
  assert.equal(header.overflow, undefined, 'controls must not be clipped');
  assert.equal(buttons.display, undefined, 'no controls are hidden');
});

const mediaRules = () => {
  const rules = [];
  css.walkAtRules('media', media => media.walkRules(rule => rules.push({ query: media.params, selector: rule.selector })));
  return rules;
};

test('row columns follow the measured pane width, never the viewport', () => {
  for (const { query, selector } of mediaRules()) {
    assert.doesNotMatch(selector, /\.mail-row-|\.mail-list-row/, `${selector} is sized by @media ${query}`);
  }
  const tiered = [];
  css.walkRules(/\.mail-row-/, rule => { if (rule.selector.includes('[data-pane-width=')) tiered.push(rule.selector); });
  assert.ok(tiered.some(selector => selector.includes('"medium"')));
  assert.ok(tiered.some(selector => selector.includes('"narrow"')));
});

test('a narrow list stacks subject under sender and date instead of squeezing it to nothing', () => {
  const narrow = name => {
    const values = {};
    css.walkRules(`[data-mailflow-layout="gmail"] .gmail-shell [data-pane-width="narrow"] ${name}`,
      rule => rule.walkDecls(decl => { values[decl.prop] = decl.value; }));
    return values;
  };
  assert.equal(narrow('.mail-row-heading').display, 'flex');
  assert.equal(narrow('.mail-row-content').display, 'block');
  assert.equal(narrow('.mail-row-sender').flex, '1 1 0');
  assert.equal(narrow('.mail-row-subject').display, undefined, 'the subject is never hidden');
  assert.equal(narrow('.mail-row-date').display, undefined, 'the date is never hidden');
});

test('the bulk toolbar wraps its actions instead of pushing them off the pane', () => {
  const values = {};
  css.walkRules('[data-mailflow-layout="gmail"] .mail-bulk-toolbar', rule => rule.walkDecls(decl => { values[decl.prop] = decl.value; }));
  assert.equal(values['flex-wrap'], 'wrap');
  assert.equal(values.overflow, undefined, 'actions must not be clipped');
});

test('the sidebar and Compose skin applies only inside the desktop shell, never to the phone drawer', () => {
  let seen = 0;
  css.walkRules(rule => {
    for (const selector of rule.selectors) {
      if (!/\.mail-sidebar|\.mail-compose-launcher/.test(selector)) continue;
      seen += 1;
      assert.match(selector, /\.gmail-shell/, selector);
    }
  });
  assert.ok(seen > 0);
});

test('the collapsed sidebar hides the whole logo, which cannot fit the 64px brand column', () => {
  // The menu button already takes 60px of the column, so a 28px mark left behind would
  // overflow into the search slot and be painted over by the search field.
  const collapsed = '[data-mailflow-layout="gmail"] .gmail-shell[data-sidebar-collapsed] .gmail-logo';
  const values = {};
  css.walkRules(collapsed, rule => rule.walkDecls(decl => { values[decl.prop] = decl.value; }));
  assert.equal(values.display, 'none');
  css.walkRules(rule => {
    for (const selector of rule.selectors) {
      assert.ok(!/data-sidebar-collapsed\] \.gmail-logo \S/.test(selector), `${selector} only hides part of the logo`);
    }
  });
});

test('unread emphasis reaches the elements whose inline weight would otherwise win', () => {
  // The row renderer sets fontWeight inline on the subject, on the sender's child span and
  // never on the date; inline styles beat a plain rule, so only !important gets through.
  const weights = [];
  css.walkRules(rule => {
    if (!rule.selector.includes('.mail-list-row[data-unread] ')) return;
    rule.walkDecls('font-weight', decl => weights.push({ selector: rule.selector, decl }));
  });
  assert.equal(weights.length, 1);
  const [{ selector, decl }] = weights;
  assert.equal(decl.value, '700');
  assert.ok(decl.important, 'the inline weights must be overridden');
  for (const target of ['.mail-row-subject', '.mail-row-sender > span', '.mail-row-date']) {
    assert.ok(selector.includes(target), `${target} is emphasised`);
  }
});

test('the header clears the status bar that the workspace no longer pads for', () => {
  // An iPad home-screen app is wider than 768px, so it takes the desktop shell while --sat is
  // not zero. The workspace drops its own --sat padding under the header, so the header adds it.
  const decls = selector => {
    const values = {};
    css.walkRules(selector, rule => rule.walkDecls(decl => { values[decl.prop] = decl.value; }));
    return values;
  };
  const header = decls('[data-mailflow-layout="gmail"] .gmail-header');
  assert.match(header['padding-top'], /var\(--sat\)/);
  assert.match(header.height, /var\(--sat\)/);
  assert.match(header['min-height'], /var\(--sat\)/);
  assert.match(decls('[data-mailflow-layout="gmail"] .gmail-shell')['grid-template-rows'], /var\(--sat\)/);
});

test('a header search slot with nothing in it takes no room', () => {
  // The Scheduled view has no search of its own to place there, so the slot stays empty.
  const values = {};
  css.walkRules('[data-mailflow-layout="gmail"] .gmail-search-slot:empty', rule => rule.walkDecls(decl => { values[decl.prop] = decl.value; }));
  assert.equal(values.display, 'none');
});
