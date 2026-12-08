import { describe, expect, it, vi } from 'vitest';

vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../index.js', () => ({ imapManager: {} }));

const { refuseLockedSession } = await import('./oauth.js');

function run({ method = 'GET', path, locked }) {
  const next = vi.fn();
  const res = { status: vi.fn(() => res), json: vi.fn(() => res), redirect: vi.fn() };
  refuseLockedSession({ method, path, session: { userId: 'u1', locked } }, res, next);
  return { passed: next.mock.calls.length === 1, status: res.status.mock.calls[0]?.[0], redirect: res.redirect.mock.calls[0]?.[0] };
}

describe('mailbox sign-in (/oauth) for a locked session', () => {
  it('refuses starting or polling a sign-in, and reading its result', () => {
    for (const [method, path] of [['GET', '/microsoft'], ['POST', '/microsoft/device'], ['GET', '/microsoft/device/poll'], ['GET', '/google'], ['GET', '/result']]) {
      expect(run({ method, path, locked: true }), `${method} ${path}`).toMatchObject({ passed: false, status: 423 });
    }
  });

  it('sends a provider callback back to the app, which shows the lock screen', () => {
    for (const path of ['/microsoft/callback', '/google/callback']) {
      expect(run({ path, locked: true })).toEqual({ passed: false, status: undefined, redirect: `/?oauth_error=${encodeURIComponent('MailFlow locked during sign-in. Please try again.')}` });
    }
  });

  it('lets an unlocked session through', () => {
    expect(run({ path: '/microsoft', locked: false }).passed).toBe(true);
    expect(run({ path: '/google/callback' }).passed).toBe(true);
  });
});
