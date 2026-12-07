import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describePushFailure, isBraveBrowser, PUSH_TIMEOUT_MESSAGE } from './pushFailure.js';

const braveAbort = Object.assign(new Error('Registration failed - push service error'), { name: 'AbortError' });

test('Brave rejecting the subscription explains the Brave setting', () => {
  assert.deepEqual(describePushFailure(braveAbort, 'subscribe', { brave: true }),
    { kind: 'brave', detail: 'Registration failed - push service error' });
});

test("another browser's push service refusing gives its own error", () => {
  assert.deepEqual(describePushFailure(braveAbort, 'subscribe', { brave: false }),
    { kind: 'service', detail: 'Registration failed - push service error' });
});

test('a push service that never answers is a timeout, in Brave too', () => {
  assert.equal(describePushFailure(new Error(PUSH_TIMEOUT_MESSAGE), 'subscribe', { brave: true }).kind, 'timeout');
});

test('the push service refusing for lack of permission explains permission, in Brave too', () => {
  // Chromium rejects with an AbortError, the same name as Brave's push service error.
  const denied = Object.assign(new Error('Registration failed - permission denied'), { name: 'AbortError' });
  assert.equal(describePushFailure(denied, 'subscribe', { brave: true }).kind, 'permission');
  assert.equal(describePushFailure(denied, 'subscribe').kind, 'permission');
  const notAllowed = Object.assign(new Error('Permission not granted'), { name: 'NotAllowedError' });
  assert.equal(describePushFailure(notAllowed, 'subscribe', { brave: true }).kind, 'permission');
});

test('a dismissed permission prompt and a failed save are told apart', () => {
  assert.equal(describePushFailure(null, 'permission').kind, 'permission');
  assert.deepEqual(describePushFailure(new Error('Request failed (500)'), 'server', { brave: true }),
    { kind: 'server', detail: 'Request failed (500)' });
});

test('the detail is capped, and an error with no message still says something', () => {
  assert.equal(describePushFailure(new Error('x'.repeat(500)), 'subscribe').detail.length, 200);
  assert.equal(describePushFailure({ name: 'InvalidStateError' }, 'subscribe').detail, 'InvalidStateError');
  assert.equal(describePushFailure(undefined, 'elsewhere').kind, 'other');
});

test('Brave is recognized by navigator.brave, not the user agent', () => {
  assert.equal(isBraveBrowser({ brave: { isBrave: async () => true } }), true);
  assert.equal(isBraveBrowser({ userAgent: 'Mozilla/5.0 Chrome/131' }), false);
  assert.equal(isBraveBrowser(undefined), false);
});
