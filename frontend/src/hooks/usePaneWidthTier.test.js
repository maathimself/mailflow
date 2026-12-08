import test from 'node:test';
import assert from 'node:assert/strict';
import { paneWidthTier, PANE_NARROW_BELOW, PANE_MEDIUM_BELOW } from './usePaneWidthTier.js';

test('the tier follows the measured pane width', () => {
  assert.equal(paneWidthTier(PANE_NARROW_BELOW - 1), 'narrow');
  assert.equal(paneWidthTier(PANE_NARROW_BELOW), 'medium');
  assert.equal(paneWidthTier(PANE_MEDIUM_BELOW - 1), 'medium');
  assert.equal(paneWidthTier(PANE_MEDIUM_BELOW), 'wide');
});

test('a hidden or unmeasured pane has no tier', () => {
  assert.equal(paneWidthTier(0), null);
  assert.equal(paneWidthTier(undefined), null);
});
