import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postcss from 'postcss';

const css = postcss.parse(readFileSync(new URL('./gmail-reader.css', import.meta.url), 'utf8'));

test('every reader rule is opt-in to the Gmail layout', () => {
  let rules = 0;
  css.walkRules(rule => {
    rules++;
    for (const selector of rule.selectors) {
      assert.ok(selector.startsWith('[data-mailflow-layout="gmail"] '), selector);
    }
  });
  assert.ok(rules > 20);
});

test('it styles the reader alone: not compose, not the email inside the frame', () => {
  css.walkRules(rule => {
    assert.doesNotMatch(rule.selector, /compose|iframe|data-mailflow-email|ProseMirror|\.email-/i);
  });
});

test('it uses theme colors and fonts', () => {
  css.walkDecls(declaration => {
    if (declaration.prop === 'font-family') assert.match(declaration.value, /^var\(--font-/);
    assert.doesNotMatch(declaration.value, /#[\da-f]{3,8}\b|\b(?:white|black)\b|rgba?\(/i);
  });
});

test('geometry follows the measured reader, never the viewport', () => {
  css.walkAtRules('media', media => assert.fail(`@media ${media.params}`));
  for (const prop of ['grid-template-columns', 'grid-column']) {
    css.walkDecls(prop, declaration => {
      for (const selector of declaration.parent.selectors) {
        assert.ok(selector.startsWith('[data-mailflow-layout="gmail"] [data-pane-width="wide"] '), selector);
      }
    });
  }
});

test('a narrow reader puts the date under the name without overhanging the pane', () => {
  const values = {};
  css.walkRules('[data-mailflow-layout="gmail"] [data-pane-width="narrow"] .mail-reader-date',
    rule => rule.walkDecls(decl => { values[decl.prop] = decl.value; }));
  // Basis plus margin is the row's width: the block has flexShrink 0 and must not overhang.
  assert.equal(values['flex-basis'], `calc(100% - ${values['margin-left']})`);
});
