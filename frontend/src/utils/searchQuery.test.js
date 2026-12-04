import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  SEARCH_OPERATOR_PATTERN,
  last30DaysToken,
  searchTokenActive,
  toggleSearchToken,
} from './searchQuery.js';

describe('last30DaysToken', () => {
  test('computes local YYYY-MM-DD 30 days before now', () => {
    assert.equal(last30DaysToken(new Date(2026, 11, 4, 15, 30)), 'after:2026-11-04');
  });

  test('crosses year, leap-year, and non-leap-year month boundaries', () => {
    assert.equal(last30DaysToken(new Date(2026, 0, 15, 10, 0)), 'after:2025-12-16');
    assert.equal(last30DaysToken(new Date(2024, 2, 1, 12, 0)), 'after:2024-01-31');
    assert.equal(last30DaysToken(new Date(2026, 2, 1, 12, 0)), 'after:2026-01-30');
  });
});

describe('searchTokenActive', () => {
  test('returns false for empty or whitespace queries', () => {
    assert.equal(searchTokenActive('', 'is:unread'), false);
    assert.equal(searchTokenActive('   ', 'is:starred'), false);
  });

  test('matches operators case-insensitively and with quotes', () => {
    assert.equal(searchTokenActive('invoice is:unread', 'is:unread'), true);
    assert.equal(searchTokenActive('IS:UNREAD invoice', 'is:unread'), true);
    assert.equal(searchTokenActive('is:"unread" invoice', 'is:unread'), true);
    assert.equal(searchTokenActive('has:attachment', 'has:attachment'), true);
    assert.equal(searchTokenActive('invoice HAS:ATTACHMENTS', 'has:attachment'), true);
    assert.equal(searchTokenActive('after:"2026-11-04"', 'after:2026-11-04'), true);
  });

  test('is token-bounded and ignores tokens inside other operators', () => {
    assert.equal(searchTokenActive('is:unreadx', 'is:unread'), false);
    assert.equal(searchTokenActive('this:unread', 'is:unread'), false);
    assert.equal(searchTokenActive('phas:attachment', 'has:attachment'), false);
    assert.equal(searchTokenActive('subject:"is:unread"', 'is:unread'), false);
  });

  test('does not light chip for negated tokens', () => {
    assert.equal(searchTokenActive('-is:unread', 'is:unread'), false);
    assert.equal(searchTokenActive('invoice -is:starred', 'is:starred'), false);
    assert.equal(searchTokenActive('-has:attachments', 'has:attachment'), false);
    assert.equal(searchTokenActive('-after:2026-11-04', 'after:2026-11-04'), false);
  });

  test('date chip is active only when an after: token matches the computed date', () => {
    const token = last30DaysToken(new Date(2026, 11, 4, 9, 0));
    assert.equal(searchTokenActive('invoice after:2026-11-03', token), false);
    assert.equal(searchTokenActive('invoice after:2026-11-04', token), true);
    assert.equal(searchTokenActive('after:2025-01-01 after:2026-11-04', token), true);
  });
});

describe('toggleSearchToken', () => {
  test('toggles ON by appending token and collapsing whitespace', () => {
    assert.equal(toggleSearchToken('', 'is:unread'), 'is:unread');
    assert.equal(toggleSearchToken('   ', 'is:starred'), 'is:starred');
    assert.equal(toggleSearchToken('invoice', 'is:unread'), 'invoice is:unread');
    assert.equal(toggleSearchToken('  invoice   from:bob  ', 'has:attachment'), 'invoice from:bob has:attachment');
  });

  test('toggles OFF by removing every matching occurrence and collapsing whitespace', () => {
    assert.equal(toggleSearchToken('is:unread', 'is:unread'), '');
    assert.equal(toggleSearchToken('is:unread invoice IS:UNREAD', 'is:unread'), 'invoice');
    assert.equal(toggleSearchToken('invoice has:attachments is:starred', 'has:attachment'), 'invoice is:starred');
  });

  test('removes negated twin first when toggling ON', () => {
    assert.equal(toggleSearchToken('-is:unread', 'is:unread'), 'is:unread');
    assert.equal(toggleSearchToken('invoice -is:unread from:bob', 'is:unread'), 'invoice from:bob is:unread');
    assert.equal(toggleSearchToken('invoice -has:attachments', 'has:attachment'), 'invoice has:attachment');
  });

  test('leaves unrelated or partial tokens and quoted subject text intact', () => {
    assert.equal(
      toggleSearchToken('this:unread is:unreadx subject:"is:unread" is:unread', 'is:unread'),
      'this:unread is:unreadx subject:"is:unread"',
    );
  });

  test('date chip replaces existing after: tokens on toggle ON and removes all on toggle OFF', () => {
    const token = last30DaysToken(new Date(2026, 11, 4, 9, 0));
    assert.equal(toggleSearchToken('invoice after:2025-01-01', token), 'invoice after:2026-11-04');
    assert.equal(toggleSearchToken('after:2025-01-01 after:"2026-01-01" invoice', token), 'invoice after:2026-11-04');
    assert.equal(toggleSearchToken('invoice -after:2026-11-04', token), 'invoice after:2026-11-04');
    assert.equal(toggleSearchToken('invoice after:2026-11-04', token), 'invoice');
    assert.equal(toggleSearchToken('invoice after:"2026-11-04" after:2025-01-01', token), 'invoice');
  });

  test('exports the shared operator pattern', () => {
    assert.ok(SEARCH_OPERATOR_PATTERN instanceof RegExp);
  });
});
