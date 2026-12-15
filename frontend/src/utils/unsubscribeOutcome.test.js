import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openUnsubscribeTarget, unsubscribeOutcome } from './unsubscribeOutcome.js';

// #841: only a one-click POST unsubscribes on the server; a URL or mailto is the user's to finish.
describe('unsubscribeOutcome', () => {
  it('one-click is done', () => {
    assert.deepEqual(unsubscribeOutcome({ ok: true, type: 'one-click' }), { kind: 'done' });
  });
  it('a URL is opened, and the notice says to confirm on that page', () => {
    assert.deepEqual(unsubscribeOutcome({ type: 'url', url: 'https://x.test/u', mailto: 'mailto:a@x.test' }),
      { kind: 'open', target: 'https://x.test/u', noticeKey: 'message.unsubscribe.manual' });
  });
  it('a mailto is opened, and the notice says to send the message', () => {
    assert.deepEqual(unsubscribeOutcome({ type: 'mailto', url: null, mailto: 'mailto:a@x.test' }),
      { kind: 'open', target: 'mailto:a@x.test', noticeKey: 'message.unsubscribe.manualMailto' });
  });
  it('anything else, or a type without its target, is an error', () => {
    for (const r of [null, {}, { type: 'url' }, { type: 'mailto', mailto: '' }, { type: 'other' }]) {
      assert.deepEqual(unsubscribeOutcome(r), { kind: 'error' });
    }
  });
  it('opens without an opener or referrer', () => {
    const calls = [];
    openUnsubscribeTarget('https://x.test/u', (...a) => { calls.push(a); return null; });
    assert.deepEqual(calls, [['https://x.test/u', '_blank', 'noopener,noreferrer']]);
  });
});
