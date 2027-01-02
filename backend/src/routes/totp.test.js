import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/db.js', () => {
  const query = vi.fn();
  // The transaction client runs its statements through the same mock, so they are recorded in order.
  return { query, withTransaction: vi.fn(async fn => fn({ query })) };
});

const settings = vi.hoisted(() => ({ values: {} }));
vi.mock('../services/encryption.js', () => ({ encrypt: v => `enc:${v}`, decrypt: v => v.replace(/^enc:/, '') }));
vi.mock('../services/kvStore.js', () => ({ kv: { set: vi.fn(async () => 'OK') } }));
vi.mock('../services/rateLimiter.js', () => ({ consume: vi.fn(async () => ({ limited: false })), release: vi.fn(), reset: vi.fn() }));
vi.mock('../services/authEvents.js', () => ({ logAuthEvent: vi.fn() }));

import bcrypt from 'bcryptjs';
import { authenticator } from 'otplib';
import express from 'express';
import totpRoutes from './totp.js';
import { query } from '../services/db.js';

describe('POST /api/totp/disable', () => {
  let srv, base, passwordHash, userId, now;
  let users = 0;
  beforeAll(async () => {
    passwordHash = await bcrypt.hash('right password', 4);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.session = { userId }; next(); });
    app.use('/api/totp', totpRoutes);
    await new Promise(r => { srv = app.listen(0, r); });
    base = `http://127.0.0.1:${srv.address().port}`;
  });
  afterAll(async () => { await new Promise(r => srv.close(r)); });
  beforeEach(() => {
    // A new user each time, so the route's per-user attempt limit never decides a result.
    userId = `user-${++users}`;
    now = {};
    query.mockReset().mockImplementation(async (sql) => {
      if (sql.includes('SELECT id FROM users')) return { rows: [{ id: userId }] };
      const row = { password_hash: passwordHash, totp_enabled: true, totp_secret: 'enc:s' };
      if (sql.startsWith('SELECT id, username, password_hash')) return { rows: [{ id: userId, username: 'alice', ...row }] };
      if (sql.startsWith('SELECT password_hash, totp_enabled, totp_secret')) return { rows: [{ ...row, ...now }] };
      return { rows: [] };
    });
  });

  const disable = async (password) => {
    const res = await fetch(`${base}/api/totp/disable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    return { status: res.status, json: await res.json() };
  };
  const turnedOff = () => query.mock.calls.some(([sql]) => sql.includes('totp_enabled = false'));
  const tokensRevoked = () => query.mock.calls.some(([sql]) => sql === "DELETE FROM api_tokens WHERE user_id = $1 AND confirmed_with = 'totp'");

  it('refuses a wrong password with 403, not the 401 the client takes for a lost session', async () => {
    // request() in frontend/src/utils/api.js signs the browser out on any 401 outside
    // /auth/, so a mistyped password here dropped a signed-in user to the login page.
    const res = await disable('wrong password');

    expect(res).toEqual({ status: 403, json: { error: 'Incorrect password' } });
    expect(turnedOff()).toBe(false);
    expect(tokensRevoked()).toBe(false);
  });

  it('turns 2FA off for the right password', async () => {
    const res = await disable('right password');

    expect(res).toEqual({ status: 200, json: { ok: true } });
    expect(turnedOff()).toBe(true);
  });

  it('leaves an authenticator set up, or a password replaced, while the password was being checked', async () => {
    for (now of [{ totp_secret: 'enc:newer' }, { password_hash: 'replaced' }]) {
      expect((await disable('right password')).status).toBe(409);
      expect(turnedOff()).toBe(false);
      expect(tokensRevoked()).toBe(false);
    }
  });

  it('deletes the API tokens the authenticator confirmed, with the same transaction, and no others', async () => {
    await disable('right password');
    const sqls = query.mock.calls.map(([sql]) => sql);
    expect(tokensRevoked()).toBe(true);
    expect(sqls.indexOf("DELETE FROM api_tokens WHERE user_id = $1 AND confirmed_with = 'totp'")).toBe(sqls.findIndex(sql => sql.includes('totp_enabled = false')) + 1);
    expect(query.mock.calls.find(([sql]) => sql.startsWith('DELETE FROM api_tokens'))[1]).toEqual([userId]);
  });
});

// Turning two-factor on (GHSA-wf23-6xpw-pjf5): a session alone must not put an authenticator in
// place, since that authenticator then confirms the recovery email, API tokens and SSO links.
describe('GET /api/totp/setup and POST /api/totp/enable', () => {
  let srv, base, passwordHash, session, user, now;
  let users = 0;
  beforeAll(async () => {
    passwordHash = await bcrypt.hash('right password', 4);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.session = session; next(); });
    app.use('/api/totp', totpRoutes);
    await new Promise(r => { srv = app.listen(0, r); });
    base = `http://127.0.0.1:${srv.address().port}/api/totp`;
  });
  afterAll(async () => { await new Promise(r => srv.close(r)); });
  beforeEach(() => {
    settings.values = {};
    user = { id: `enroll-${++users}`, username: 'alice', password_hash: passwordHash, totp_enabled: false, totp_secret: null };
    session = { userId: user.id };
    now = {};
    query.mockReset().mockImplementation(async (sql, params) => {
      if (sql.includes('SELECT id FROM users')) return { rows: [{ id: user.id }] };
      if (sql.startsWith('SELECT id, username, password_hash')) return { rows: [{ ...user }] };
      if (sql.startsWith('SELECT password_hash, totp_enabled, totp_secret')) return { rows: [{ ...user, ...now }] };
      if (sql.startsWith('SELECT value FROM system_settings')) return { rows: [{ value: now.ssoOnly ? 'true' : 'false' }] };
      if (sql.startsWith('SELECT username FROM users')) return { rows: [{ username: user.username }] };
      if (sql.includes('FROM system_settings')) return { rows: Object.entries(settings.values).map(([key, value]) => ({ key, value })) };
      if (sql.startsWith('UPDATE users SET totp_secret')) {
        if (sql.includes('totp_enabled = false') && user.totp_enabled) return { rows: [] };
        Object.assign(user, { totp_secret: params[0], totp_enabled: true });
        return { rows: [{ id: user.id }] };
      }
      if (sql.includes('FROM user_identities')) return { rows: [{ id: 'p1', slug: 'idp', name: 'IdP' }] };
      return { rows: [] };
    });
  });
  const setup = async () => { const r = await fetch(`${base}/setup`); return { status: r.status, json: await r.json() }; };
  const enable = async (secret, confirm = {}) => {
    const r = await fetch(`${base}/enable`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: authenticator.generate(secret), ...confirm }) });
    return { status: r.status, json: await r.json() };
  };

  it('a session with a valid code but no password, or a wrong one, turns nothing on', async () => {
    const { json } = await setup();
    expect(json.reauth).toBe('password');
    for (const confirm of [{}, { password: 'wrong' }, { password: ['right password'] }]) {
      const res = await enable(json.secret, confirm);
      expect(res.status).toBe(400);
      expect(res.json.reauth).toBe('password');
    }
    expect(user.totp_enabled).toBe(false);
  });

  it('the password turns it on, also where two-factor is required', async () => {
    settings.values = { mfa_enforcement: 'required' };
    const { json } = await setup();
    expect(json.reauth).toBe('password');
    expect((await enable(json.secret, { password: 'right password' })).status).toBe(200);
    expect(user.totp_secret).toBe(`enc:${json.secret}`);
  });

  it('an authenticator that is on is never replaced, even with the password or its own code', async () => {
    const { json } = await setup(); // started before the owner turned theirs on
    const own = authenticator.generateSecret(20);
    Object.assign(user, { totp_enabled: true, totp_secret: `enc:${own}` });
    expect((await setup()).status).toBe(409);
    expect((await enable(json.secret, { password: 'right password', totpCode: authenticator.generate(own) })).status).toBe(409);
    expect(user.totp_secret).toBe(`enc:${own}`);
  });

  it('a password replaced, or password sign-in turned off, while it was being checked turns nothing on', async () => {
    const { json } = await setup();
    for (now of [{ password_hash: 'replaced' }, { ssoOnly: true }]) {
      expect((await enable(json.secret, { password: 'right password' })).status).toBe(409);
      expect(user.totp_enabled).toBe(false);
    }
  });

  it('an account without a password needs a fresh single sign-on confirmation', async () => {
    user.password_hash = null;
    const { json } = await setup();
    expect(json).toMatchObject({ reauth: 'oidc', oidc: { providers: [{ slug: 'idp', name: 'IdP' }], confirmedUntil: null } });
    expect((await enable(json.secret, { password: 'right password' })).json.reauth).toBe('oidc');
    expect(user.totp_enabled).toBe(false);
  });
});
