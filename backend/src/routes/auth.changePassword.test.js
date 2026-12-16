import { beforeEach, describe, expect, it, vi } from 'vitest';

// #816: a signed-in user changes their own password.
vi.mock('../services/db.js', () => {
  const query = vi.fn();
  return { query, pool: {}, withTransaction: vi.fn(async fn => fn({ query })) };
});
vi.mock('../index.js', () => ({ imapManager: {} }));
vi.mock('../services/encryption.js', () => ({ decrypt: value => value, encrypt: value => value }));
vi.mock('../services/pushNotifications.js', () => ({ pushConfigured: false }));
vi.mock('../services/hostValidation.js', () => ({ validateHost: vi.fn(), resolveForConnection: vi.fn() }));
vi.mock('../services/smtpTransport.js', () => ({ createSmtpTransport: vi.fn() }));
vi.mock('../services/connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn() }));
vi.mock('../services/authLimiter.js', () => ({ authLimiterConfig: { maxRequests: 10, windowMs: 900000 } }));
vi.mock('../services/authEvents.js', () => ({ logAuthEvent: vi.fn() }));
vi.mock('../services/mailer.js', () => ({ sendSystemEmail: vi.fn(), SystemEmailNotConfigured: class SystemEmailNotConfigured extends Error {} }));
vi.mock('./oidc.js', () => ({ buildEndSessionUrl: vi.fn() }));
vi.mock('../services/categorizer.js', () => ({ invalidateGlobalCategorizationCache: vi.fn() }));
vi.mock('../services/kvStore.js', () => ({ kv: {} }));
vi.mock('../services/rateLimiter.js', () => ({ consume: vi.fn(async () => ({ limited: false })), reset: vi.fn() }));
vi.mock('../services/userSessions.js', () => ({ destroyUserSessions: vi.fn() }));

import bcrypt from 'bcryptjs';
import { query } from '../services/db.js';
import { destroyUserSessions } from '../services/userSessions.js';
import { logAuthEvent } from '../services/authEvents.js';
import { changeOwnPassword } from './auth.js';

const USER = 'bbbbbbbb-0000-4000-8000-000000000002';
const CURRENT = 'old-password-1';
let storedHash;
const reply = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn(), locals: {} });
const request = (body, session = { userId: USER }) => ({ body, session, sessionID: 'this-session', ip: '203.0.113.7' });
const statements = () => query.mock.calls.map(([sql]) => sql);

beforeEach(async () => {
  storedHash ??= await bcrypt.hash(CURRENT, 4);
  query.mockReset().mockImplementation(async (sql) => (
    sql.startsWith('SELECT username, password_hash') ? { rows: [{ username: 'maria', password_hash: storedHash }] } : { rows: [] }
  ));
  destroyUserSessions.mockReset().mockResolvedValue();
  logAuthEvent.mockReset();
});

describe('POST /auth/change-password', () => {
  it('sets the new password, ends every other session and clears trusted devices and pending codes', async () => {
    const res = reply();
    await changeOwnPassword(request({ currentPassword: CURRENT, newPassword: 'new-password-22' }), res);
    expect(res.json).toHaveBeenCalledWith({ ok: true });
    const update = query.mock.calls.find(([sql]) => sql.startsWith('UPDATE users SET password_hash'));
    expect(await bcrypt.compare('new-password-22', update[1][0])).toBe(true);
    expect(update[1][1]).toBe(USER);
    for (const table of ['trusted_devices', 'password_reset_tokens', 'email_otp_tokens']) {
      expect(statements()).toContain(`DELETE FROM ${table} WHERE user_id = $1`);
    }
    expect(destroyUserSessions).toHaveBeenCalledWith(USER, { exceptSessionId: 'this-session' });
    expect(logAuthEvent).toHaveBeenCalledWith('password_changed', expect.objectContaining({ userId: USER, success: true }));
  });

  it('keeps API tokens and linked sign-in providers: a routine change is not a reset', async () => {
    await changeOwnPassword(request({ currentPassword: CURRENT, newPassword: 'new-password-22' }), reply());
    expect(statements().some(sql => /api_tokens|user_identities/.test(sql))).toBe(false);
  });

  it('refuses a wrong current password, changes nothing and records the attempt', async () => {
    const res = reply();
    await changeOwnPassword(request({ currentPassword: 'guess', newPassword: 'new-password-22' }), res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'wrong_password' }));
    expect(statements().some(sql => sql.startsWith('UPDATE'))).toBe(false);
    expect(destroyUserSessions).not.toHaveBeenCalled();
    expect(logAuthEvent).toHaveBeenCalledWith('password_change_fail', expect.objectContaining({ success: false }));
  });

  it('refuses a missing current password or a weak new one before reading the account', async () => {
    for (const body of [{ newPassword: 'new-password-22' }, { currentPassword: CURRENT, newPassword: 'short' },
      { currentPassword: CURRENT, newPassword: 'ç'.repeat(40) }, {}]) {
      query.mockClear();
      const res = reply();
      await changeOwnPassword(request(body), res);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(query).not.toHaveBeenCalled();
    }
  });

  it('an account without a password (single sign-on only) has none to change', async () => {
    query.mockImplementation(async () => ({ rows: [{ username: 'maria', password_hash: null }] }));
    const res = reply();
    await changeOwnPassword(request({ currentPassword: 'x', newPassword: 'new-password-22' }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'no_password' }));
  });

  it('needs a signed-in session', async () => {
    const res = reply();
    await changeOwnPassword(request({ currentPassword: CURRENT, newPassword: 'new-password-22' }, {}), res);
    expect(res.status).toHaveBeenCalledWith(401);
  });
});
