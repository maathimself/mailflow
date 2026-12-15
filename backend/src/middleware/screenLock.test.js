import { describe, expect, it, vi } from 'vitest';
import { screenLockGate } from './screenLock.js';

// The gate decides from the method, the path and the session's lock flag.
function run({ method = 'GET', url, locked }) {
  const next = vi.fn();
  const res = { status: vi.fn(() => res), json: vi.fn(() => res) };
  screenLockGate({ method, originalUrl: url, session: { userId: 'u1', locked } }, res, next);
  return { passed: next.mock.calls.length === 1, status: res.status.mock.calls[0]?.[0] };
}

describe('the screen lock gate', () => {
  it('lets a locked session hand over the open composer (write only)', () => {
    expect(run({ method: 'PUT', url: '/api/auth/compose-stash', locked: true }).passed).toBe(true);
  });

  it('refuses a locked session reading it back, by any method or spelling (GHSA-9gm3-4jrr-28mw)', () => {
    for (const [method, url] of [
      ['GET', '/api/auth/compose-stash/abcdefghijklmnop1234'],
      ['GET', '/api/auth/compose-stash'],
      ['POST', '/api/auth/compose-stash'],
      ['PUT', '/api/auth/compose-stash/abcdefghijklmnop1234'],
      ['PUT', '/api/auth/compose-stash/'],
      ['PUT', '/api/auth/Compose-Stash'],
      ['GET', '/api/mail/messages'],
    ]) {
      expect(run({ method, url, locked: true }), `${method} ${url}`).toEqual({ passed: false, status: 423 });
    }
  });

  it('keeps the existing allowances, with a query string too', () => {
    for (const url of ['/api/auth/unlock', '/api/auth/logout', '/api/auth/me?x=1', '/api/health', '/api/version']) {
      expect(run({ method: 'POST', url, locked: true }).passed, url).toBe(true);
    }
  });

  it('passes everything for an unlocked session', () => {
    expect(run({ method: 'GET', url: '/api/auth/compose-stash/abcdefghijklmnop1234', locked: false }).passed).toBe(true);
  });
});
