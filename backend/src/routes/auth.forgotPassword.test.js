import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/db.js', () => { const query = vi.fn(); return { query, pool: {}, withTransaction: fn => fn({ query }) }; });
vi.mock('../index.js', () => ({ imapManager: {} }));
vi.mock('../services/encryption.js', () => ({
  decrypt: value => value,
  encrypt: value => value,
}));
vi.mock('../services/pushNotifications.js', () => ({ pushConfigured: false }));
vi.mock('../services/hostValidation.js', () => ({
  validateHost: vi.fn(),
  resolveForConnection: vi.fn(),
}));
vi.mock('../services/smtpTransport.js', () => ({ createSmtpTransport: vi.fn() }));
vi.mock('../services/connectionPolicy.js', () => ({
  getConnectionPolicy: vi.fn(),
}));
vi.mock('../services/authLimiter.js', () => ({
  authLimiterConfig: { maxRequests: 10, windowMs: 900000 },
}));
vi.mock('../services/authEvents.js', () => ({ logAuthEvent: vi.fn() }));
vi.mock('../services/mailer.js', () => ({ sendSystemEmail: vi.fn(), systemEmailConfigured: vi.fn(async () => true), SystemEmailNotConfigured: class SystemEmailNotConfigured extends Error {} }));
vi.mock('./oidc.js', () => ({ buildEndSessionUrl: vi.fn() }));
vi.mock('../services/categorizer.js', () => ({
  invalidateGlobalCategorizationCache: vi.fn(),
}));
vi.mock('../services/kvStore.js', () => ({ kv: {} }));
vi.mock('../services/rateLimiter.js', () => ({
  consume: vi.fn(),
  reset: vi.fn(),
}));

import express from 'express';
import authRoutes from './auth.js';
import { query } from '../services/db.js';
import { createSmtpTransport } from '../services/smtpTransport.js';
import { sendSystemEmail, systemEmailConfigured } from '../services/mailer.js';
import { consume } from '../services/rateLimiter.js';

let server;
let base;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  await new Promise(resolve => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise(resolve => server.close(resolve));
});

// No System Email is configured, so the reset link goes out through the account's own
// SMTP credentials, and anyone who knows the recovery address can make that happen.
// The link goes out through System Email only. Sent through a mail account of the user, a session left
// open or taken could collect it: at a server it points the account at, or in its Sent folder.
describe('POST /api/auth/forgot-password', () => {
  const sqls = () => query.mock.calls.map(([sql]) => sql);
  const saved = () => query.mock.calls.filter(([sql]) => /INSERT INTO password_reset_tokens/.test(sql));
  beforeEach(() => {
    vi.clearAllMocks();
    consume.mockResolvedValue({ limited: false });
    sendSystemEmail.mockResolvedValue();
    query.mockImplementation(async sql => (/FROM users WHERE (recovery_email|id)/.test(sql)
      ? { rows: [{ id: 'user-1', password_hash: 'hash', recovery_email: 'alice@example.com' }] } : { rows: [] }));
  });
  const requestReset = async () => {
    const response = await fetch(`${base}/api/auth/forgot-password`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'alice@example.com' }),
    });
    return { status: response.status, json: await response.json() };
  };

  it('sends the link through System Email, then makes it work', async () => {
    expect(await requestReset()).toEqual({ status: 200, json: { ok: true } });
    expect(sendSystemEmail).toHaveBeenCalledTimes(1);
    const { to, text } = sendSystemEmail.mock.calls[0][0];
    expect(to).toBe('alice@example.com');
    const token = text.match(/reset_token=([0-9a-f]{64})/)[1];
    expect(saved()).toHaveLength(1);
    expect(saved()[0][1]).not.toContain(token);
  });

  it('never uses a mail account when System Email is missing or fails, and answers the same', async () => {
    sendSystemEmail.mockRejectedValue(new Error('System email is not configured'));
    expect(await requestReset()).toEqual({ status: 200, json: { ok: true } });
    expect(sqls().some(sql => /email_accounts/.test(sql))).toBe(false);
    expect(createSmtpTransport).not.toHaveBeenCalled();
    expect(saved()).toEqual([]);
  });

  it('the sign-in page is told whether reset emails can be sent', async () => {
    for (const on of [true, false]) {
      systemEmailConfigured.mockResolvedValue(on);
      expect((await (await fetch(`${base}/api/auth/registration-status`)).json()).passwordResetEmail).toBe(on);
    }
  });
});
