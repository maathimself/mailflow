import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isInteractiveSwipeTarget, isTouchContextMenu } from './useSwipeRow.js';

describe('isInteractiveSwipeTarget', () => {
  it('suppresses row taps that start on an interactive descendant', () => {
    const buttonChild = { closest: selector => selector.includes('button') ? {} : null };
    assert.equal(isInteractiveSwipeTarget(buttonChild), true);
  });

  it('allows row taps that start on ordinary row content', () => {
    const rowText = { closest: () => null };
    assert.equal(isInteractiveSwipeTarget(rowText), false);
  });

  it('handles non-element targets defensively', () => {
    assert.equal(isInteractiveSwipeTarget(null), false);
  });
});

describe('isTouchContextMenu (#873)', () => {
  it('a long press by a finger counts, a mouse or trackpad right-click does not', () => {
    assert.equal(isTouchContextMenu({ nativeEvent: { pointerType: 'touch' } }), true);
    assert.equal(isTouchContextMenu({ nativeEvent: { sourceCapabilities: { firesTouchEvents: true } } }), true);
    assert.equal(isTouchContextMenu({ nativeEvent: { pointerType: 'mouse' } }), false);
    assert.equal(isTouchContextMenu({ nativeEvent: {} }), false);
  });
});
