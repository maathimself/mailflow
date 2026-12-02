import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import postcss from 'postcss';

const css = postcss.root();
for (const file of readdirSync(new URL('.', import.meta.url)).filter(name => /^gmail-.*\.css$/.test(name))) {
  css.append(postcss.parse(readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')).nodes);
}

test('every Gmail stylesheet selector is opt-in', () => {
  css.walkRules(rule => {
    for (const selector of rule.selectors) {
      assert.ok(selector.startsWith('[data-mailflow-layout="gmail"] '), selector);
    }
  });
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

  // The reader's grid is part of the same pane-width contract. Keep this check here with the row
  // rules so every Gmail stylesheet, including a future third one, shares one viewport guarantee.
  css.walkDecls(/^(grid-template-columns|grid-column)$/, declaration => {
    for (const selector of declaration.parent.selectors) {
      if (/\.mail-(?:message|conversation)-pane/.test(selector)) {
        assert.ok(selector.startsWith('[data-mailflow-layout="gmail"] [data-pane-width="wide"] '), selector);
      }
    }
  });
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

const declarationsOf = selector => {
  const values = {};
  css.walkRules(rule => { if (rule.selectors.includes(selector)) rule.walkDecls(decl => { values[decl.prop] = decl.value; }); });
  return values;
};

test('the account picker is findable, its name does not shift between scopes, and the collapsed rail hides its select by opacity', () => {
  const picker = declarationsOf('[data-mailflow-layout="gmail"] .gmail-account-switcher');
  assert.doesNotMatch(picker.border, /--border\b/, 'a divider grey is under 3:1 for a control');
  assert.match(picker.border, /var\(--text-secondary\)/);
  const mark = declarationsOf('[data-mailflow-layout="gmail"] .gmail-account-switcher-mark');
  assert.equal(mark.flex, '0 0 16px', 'the people icon and an account dot share one width');
  // Retro themes force select colours with !important, and Windows/Linux popups inherit the
  // select's colour, so the collapsed rail hides its select by opacity, never by colour.
  const rail = declarationsOf('[data-mailflow-layout="gmail"] .gmail-sidebar-collapsed .gmail-account-switcher select');
  assert.equal(rail.opacity, '0');
  assert.equal(rail.color, undefined);
});

test('row text, toolbar controls and footer icons read in the secondary text colour, not the tertiary grey', () => {
  for (const selector of [
    '[data-mailflow-layout="gmail"] .gmail-shell .mail-row-content',
    '[data-mailflow-layout="gmail"] .gmail-shell .mail-list-header',
    '[data-mailflow-layout="gmail"] .gmail-sidebar .mail-sidebar-footer',
  ]) assert.equal(declarationsOf(selector)['--text-tertiary'], 'var(--text-secondary)', selector);
  assert.equal(declarationsOf('[data-mailflow-layout="gmail"] .gmail-row-controls .gmail-row-star').color, 'var(--text-secondary)');
  let tertiary = [];
  css.walkDecls(decl => { if (decl.prop === 'color' && decl.value === 'var(--text-tertiary)') tertiary.push(decl.parent.selector); });
  assert.deepEqual(tertiary, [], 'no Gmail rule sets the tertiary grey as a text colour');
  // The override stays inside the row content: a disabled hover action keeps its dimmer grey.
  tertiary = [];
  css.walkDecls('--text-tertiary', decl => tertiary.push(...decl.parent.selectors));
  assert.ok(tertiary.every(selector => !/\.mail-list-row\s*$|\.mail-message-list\s*$/.test(selector)), tertiary.join(', '));
});
