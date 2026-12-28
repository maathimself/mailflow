import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'fs';

// GHSA-wp63-87pv-m7v5, GHSA-g4q2-76h7-mph6: someone with an invite registered with a colleague's
// address as the username, and the colleague's first single sign-on went into that account, admin
// rights from the group claim included, while the registrant's password and session kept working.
// The real registration and SSO routes against every migration in a database of its own.
const boundary = vi.hoisted(() => ({ pool: null }));
vi.mock('../services/db.js', () => ({
  query: (text, params) => boundary.pool.query(text, params),
  pool: { connect: () => boundary.pool.connect(), query: (text, params) => boundary.pool.query(text, params) },
  withTransaction: async (fn) => {
    const client = await boundary.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },
}));
vi.mock('../index.js', () => ({ imapManager: { connectAllForUser: vi.fn() } }));
vi.mock('../services/encryption.js', () => ({ decrypt: v => v, encrypt: v => v, isEncrypted: () => false }));
vi.mock('../services/pushNotifications.js', () => ({ pushConfigured: false }));
vi.mock('../services/hostValidation.js', () => ({ validateHost: vi.fn(async () => null), resolveForConnection: vi.fn() }));
vi.mock('../services/smtpTransport.js', () => ({ createSmtpTransport: vi.fn() }));
vi.mock('../services/connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn(async () => ({ allowPrivateHosts: false })) }));
vi.mock('../services/authLimiter.js', () => ({ authLimiterConfig: { maxRequests: 100, windowMs: 900000 } }));
vi.mock('../services/authEvents.js', () => ({ logAuthEvent: vi.fn() }));
vi.mock('../services/mailer.js', () => ({ sendSystemEmail: vi.fn(), SystemEmailNotConfigured: class extends Error {} }));
vi.mock('../services/categorizer.js', () => ({ invalidateGlobalCategorizationCache: vi.fn() }));
vi.mock('../services/redis.js', () => ({ redisClient: {} }));
vi.mock('../services/kvStore.js', () => ({ kv: {} }));
vi.mock('../services/rateLimiter.js', () => ({ consume: vi.fn(async () => ({ limited: false })), reset: vi.fn() }));
// Token signatures are not what is under test here.
vi.mock('jose', async (importOriginal) => ({ ...(await importOriginal()), jwtVerify: vi.fn() }));

const issuer = 'https://idp.example.com';
const discoveryDoc = {
  issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
};

describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('SSO joins only an account whose username is confirmed', () => {
  const dbName = `mf_username_confirmed_${process.pid}_${Date.now()}`;
  const realFetch = global.fetch;
  let admin, server, base, jwtVerify, logAuthEvent, createUser, providerId;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(process.env.MAILFLOW_TEST_DATABASE_URL);
    url.pathname = `/${dbName}`;
    boundary.pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
    const { runMigrations } = await import('../services/migrations.js');
    await runMigrations();

    ({ jwtVerify } = await import('jose'));
    ({ logAuthEvent } = await import('../services/authEvents.js'));
    ({ createUser } = await import('./admin.js'));
    const express = (await import('express')).default;
    const session = (await import('express-session')).default;
    const { buildSessionOptions } = await import('../utils/sessionConfig.js');
    const authRoutes = (await import('./auth.js')).default;
    const { oidcBrowserRouter } = await import('./oidc.js');

    process.env.APP_URL = 'https://mail.example.com';
    global.fetch = vi.fn(async (u) => {
      if (String(u) === `${issuer}/.well-known/openid-configuration`) return { ok: true, status: 200, json: async () => discoveryDoc };
      if (String(u) === `${issuer}/token`) return { ok: true, status: 200, json: async () => ({ id_token: 'id-token' }) };
      throw new Error(`unexpected fetch: ${u}`);
    });
    const app = express();
    app.use(express.json());
    app.use(session(buildSessionOptions(new session.MemoryStore(), 'test-secret-'.padEnd(40, 'x'))));
    app.get('/session', (req, res) => res.json({ oidcPending: req.session.oidcPending ?? null }));
    app.use('/api/auth', authRoutes);
    app.use('/auth/oidc', oidcBrowserRouter);
    await new Promise(r => { server = app.listen(0, r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    global.fetch = realFetch;
    delete process.env.APP_URL;
    if (server) {
      server.closeAllConnections();
      await new Promise(r => server.close(r));
    }
    await boundary.pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  const db = (sql, params) => boundary.pool.query(sql, params);
  const user = async (username) => (await db(
    'SELECT id, username, is_admin, username_confirmed, password_hash IS NOT NULL AS has_password FROM users WHERE username = $1', [username])).rows[0];
  const identities = async (userId) => (await db('SELECT subject FROM user_identities WHERE user_id = $1', [userId])).rows;
  const setMode = (mode) => db('UPDATE oidc_providers SET provisioning_mode = $1 WHERE id = $2', [mode, providerId]);

  const register = (username, inviteToken) => realFetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: 'Correct-Horse-9-Battery', inviteToken }),
  });
  let inviteCount = 0;
  const invite = async (email) => {
    const token = `invite-${++inviteCount}`.padEnd(32, 'x');
    const { rows: [setup] } = await db("SELECT id FROM users WHERE username = 'owner'");
    await db("INSERT INTO invites (email, token, created_by, expires_at) VALUES ($1, $2, $3, NOW() + interval '1 day')", [email, token, setup.id]);
    return token;
  };
  const get = (path, cookie) => realFetch(`${base}${path}`, { headers: cookie ? { cookie } : {}, redirect: 'manual' });
  // A first SSO sign-in as `email`, a verified address in the provider's admin group. Returns where it lands.
  let subjects = 0;
  const ssoSignIn = async (email) => {
    const start = await get('/auth/oidc/idp/start');
    const cookie = start.headers.get('set-cookie').split(';')[0];
    const { oidcPending } = await (await get('/session', cookie)).json();
    jwtVerify.mockResolvedValue({ payload: {
      iss: issuer, sub: `sub-${++subjects}`, nonce: oidcPending.nonce, email, email_verified: true, groups: ['mail-admins'],
    } });
    const done = await get(`/auth/oidc/idp/callback?code=c1&state=${oidcPending.state}`, cookie);
    return done.headers.get('location');
  };

  beforeAll(async () => {
    // The setup account, then single sign-on with an admin group.
    expect((await register('owner')).status).toBe(200);
    const { rows: [p] } = await db(`
      INSERT INTO oidc_providers (name, slug, issuer_url, client_id, client_secret, admin_group_claim, admin_group_value)
      VALUES ('Corp', 'idp', $1, 'mailflow', 'secret', 'groups', 'mail-admins') RETURNING id`, [issuer]);
    providerId = p.id;
  });
  beforeEach(() => {
    logAuthEvent.mockClear();
  });

  it('the setup account is confirmed; the registration stays closed after it', async () => {
    expect(await user('owner')).toMatchObject({ is_admin: true, username_confirmed: true });
    expect((await register('walk-in@corp.test')).status).toBe(403);
  });

  for (const mode of ['login_existing_only', 'open']) {
    it(`"${mode}": an invited registrant using a colleague's address does not receive that colleague's sign-in`, async () => {
      await setMode(mode);
      const victim = `alice-${mode}@corp.test`;
      expect((await register(victim, await invite(`mallory-${mode}@corp.test`))).status).toBe(200);
      const squatted = await user(victim);
      expect(squatted).toMatchObject({ username_confirmed: false, is_admin: false, has_password: true });

      const landing = await ssoSignIn(victim);
      expect(landing).toMatch(/^\/login\?oidc_error=/);
      expect(decodeURIComponent(landing)).toContain('cannot be joined to single sign-on automatically');
      expect(await user(victim)).toMatchObject({ is_admin: false, username_confirmed: false });
      expect(await identities(squatted.id)).toEqual([]);
      expect(logAuthEvent).toHaveBeenCalledWith('sso_match_refused', expect.objectContaining({ userId: squatted.id, success: false }));
      // "Open" did not make a second account for the same address either.
      expect((await db('SELECT COUNT(*)::int AS n FROM users WHERE username = $1', [victim])).rows[0].n).toBe(1);
    });

    it(`"${mode}": an invited registrant using the invited address is joined, as before`, async () => {
      await setMode(mode);
      const own = `carol-${mode}@corp.test`;
      expect((await register(` ${own.toUpperCase()} `, await invite(own))).status).toBe(200);
      expect(await user(own)).toMatchObject({ username_confirmed: true });

      expect(await ssoSignIn(own)).toBe('/?oidc_success=login');
      const joined = await user(own);
      expect(joined.is_admin).toBe(true);
      expect(await identities(joined.id)).toHaveLength(1);
    });
  }

  it('"open" still makes a new, confirmed account for an address nobody has', async () => {
    await setMode('open');
    expect(await ssoSignIn('dave@corp.test')).toBe('/?oidc_success=login');
    expect(await user('dave@corp.test')).toMatchObject({ username_confirmed: true, has_password: false });
  });

  it('a user an admin adds, or renames, is confirmed and is joined', async () => {
    await setMode('login_existing_only');
    const { rows: [owner] } = await db("SELECT id FROM users WHERE username = 'owner'");
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    await createUser({ session: { userId: owner.id, username: 'owner' }, body: { username: 'erin@corp.test', password: 'Correct-Horse-9-Battery' }, ip: '127.0.0.1' }, res);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(await user('erin@corp.test')).toMatchObject({ username_confirmed: true });
    expect(await ssoSignIn('erin@corp.test')).toBe('/?oidc_success=login');

    const { updateUser } = await import('./admin.js');
    expect((await register('frank-typo@corp.test', await invite('frank@corp.test'))).status).toBe(200);
    const typo = await user('frank-typo@corp.test');
    expect(typo.username_confirmed).toBe(false);
    // Saving the record with the name unchanged confirms nothing.
    const same = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    await updateUser({ params: { id: typo.id }, session: { userId: owner.id, username: 'owner' }, body: { username: 'frank-typo@corp.test', aiEnabled: false }, ip: '127.0.0.1' }, same);
    expect(same.json).toHaveBeenCalledWith({ ok: true });
    expect(await user('frank-typo@corp.test')).toMatchObject({ username_confirmed: false });
    const res2 = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    await updateUser({ params: { id: typo.id }, session: { userId: owner.id, username: 'owner' }, body: { username: 'frank@corp.test' }, ip: '127.0.0.1' }, res2);
    expect(res2.json).toHaveBeenCalledWith({ ok: true });
    expect(await user('frank@corp.test')).toMatchObject({ username_confirmed: true });
    expect(await ssoSignIn('frank@corp.test')).toBe('/?oidc_success=login');
  });

  it('migration 0087 confirms existing accounts only where ownership is known', async () => {
    const backfill = readFileSync(new URL('../../migrations/0087_users_username_confirmed.sql', import.meta.url), 'utf8')
      .replace(/^--.*$/gm, '').split(';').map(s => s.trim()).find(s => s.startsWith('UPDATE users'));
    const { rows: [owner] } = await db("SELECT id FROM users WHERE username = 'owner'");
    const make = async (username, { password = true, isAdmin = false } = {}) => (await db(
      'INSERT INTO users (username, password_hash, is_admin) VALUES ($1, $2, $3) RETURNING id', [username, password ? 'hash' : null, isAdmin])).rows[0].id;
    const ids = {
      squatter: await make('old-squat@corp.test'),
      openRegistration: await make('old-open@corp.test'),
      invitedSame: await make('old-invited@corp.test'),
      ssoMade: await make('old-sso@corp.test', { password: false }),
      admin: await make('old-admin@corp.test', { isAdmin: true }),
      linked: await make('old-linked@corp.test'),
      adminAdded: await make('old-added@corp.test'),
    };
    await db("INSERT INTO invites (email, token, created_by, used_by, used_at, expires_at) VALUES ('someone-else@corp.test', 'old-1', $1, $2, NOW(), NOW())", [owner.id, ids.squatter]);
    await db("INSERT INTO invites (email, token, created_by, used_by, used_at, expires_at) VALUES (' Old-Invited@corp.test ', 'old-2', $1, $2, NOW(), NOW())", [owner.id, ids.invitedSame]);
    await db("INSERT INTO user_identities (user_id, provider_id, issuer, subject, email, email_verified) VALUES ($1, $2, $3, 'old-sub', 'Old-Linked@corp.test', true)", [ids.linked, providerId, issuer]);
    await db("INSERT INTO auth_events (event_type, username, user_id, success) VALUES ('admin_user_create', 'old-added@corp.test', $1, true)", [ids.adminAdded]);
    await db("UPDATE users SET username_confirmed = false WHERE username LIKE 'old-%'");

    await db(backfill);
    const { rows } = await db("SELECT username, username_confirmed FROM users WHERE username LIKE 'old-%' ORDER BY username");
    expect(Object.fromEntries(rows.map(r => [r.username, r.username_confirmed]))).toEqual({
      'old-added@corp.test': true,
      'old-admin@corp.test': true,
      'old-invited@corp.test': true,
      // An SSO link on a password account may be the takeover itself, so it confirms nothing.
      'old-linked@corp.test': false,
      'old-open@corp.test': false,
      'old-squat@corp.test': false,
      'old-sso@corp.test': true,
    });
  });
});
