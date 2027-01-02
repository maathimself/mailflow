import { beforeEach, describe, expect, it, vi } from 'vitest';

// The server filters routes (#374): only the owner's account, the same host, port and TLS rules as
// IMAP, the IMAP login, input limits, and the server's answers mapped to statuses the page can use.
// The ManageSieve session itself is faked; manageSieve.test.js covers the protocol.
const state = vi.hoisted(() => ({
  userId: 'owner',
  account: null,
  policy: { allowPrivateHosts: false, allowInsecureTls: false, allowNonstandardPorts: false },
  session: null,
  openError: null,
  opened: [],
  hold: null,
  limited: false,
}));

vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req, _res, next) => { req.session = { userId: state.userId }; next(); },
}));
vi.mock('../services/db.js', () => ({ query: vi.fn(async () => ({ rows: [], rowCount: 1 })) }));
vi.mock('../services/ownership.js', () => ({
  findOwnedAccount: vi.fn(async (userId, accountId) => (
    state.account && state.account.id === accountId && state.account.user_id === userId ? { ...state.account } : null
  )),
}));
vi.mock('../services/connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn(async () => state.policy) }));
vi.mock('../services/encryption.js', () => ({ decrypt: vi.fn(v => `plain:${v}`) }));
vi.mock('../services/hostValidation.js', () => ({
  resolveForConnection: vi.fn(async (host, { allowPrivate }) => {
    if (host.startsWith('10.') && !allowPrivate) throw new Error('Private or reserved IP addresses are not allowed');
    return { host: '203.0.113.5', servername: host, lookup: () => {} };
  }),
  validateHost: vi.fn(async (host, { allowPrivate }) => (host.startsWith('10.') && !allowPrivate ? 'Private or reserved IP addresses are not allowed' : null)),
}));
vi.mock('../services/rateLimiter.js', () => ({ consume: vi.fn(async () => ({ limited: state.limited, resetMs: 1000 })), reset: vi.fn() }));
vi.mock('../services/manageSieve.js', async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    withSieve: vi.fn(async (target, auth, options, fn) => {
      state.opened.push({ target, auth, options });
      if (state.hold) await state.hold;
      if (state.openError) throw state.openError;
      return fn(state.session);
    }),
  };
});

import express from 'express';
import { query } from '../services/db.js';
import { SieveError } from '../services/manageSieve.js';
import sieveRoutes from './sieve.js';

const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';
const app = express();
app.use(express.json({ limit: '3mb' }));
app.use('/api/sieve', sieveRoutes);
let base;
await new Promise(resolve => { const srv = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${srv.address().port}`; resolve(); }); });

async function call(method, path, body) {
  const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}

function fakeSession() {
  return {
    capabilities: { implementation: 'Dovecot Pigeonhole', sieve: ['fileinto'], version: '1.0', sasl: ['PLAIN'] },
    listScripts: vi.fn(async () => [{ name: 'main', active: true }]),
    getScript: vi.fn(async () => 'keep;'),
    putScript: vi.fn(async () => ({ ok: true, warnings: '' })),
    checkScript: vi.fn(async () => ({ ok: true, message: '', warnings: '' })),
    setActive: vi.fn(async () => {}),
    renameScript: vi.fn(async () => {}),
    deleteScript: vi.fn(async () => {}),
  };
}

beforeEach(() => {
  state.userId = 'owner';
  state.account = {
    id: ACCOUNT_ID, user_id: 'owner', protocol: 'imap', oauth_provider: null, imap_host: 'mail.example.com',
    imap_tls: true, imap_skip_tls_verify: false, auth_user: 'ann@example.com', auth_pass: 'enc', sieve_host: null, sieve_port: null,
  };
  state.policy = { allowPrivateHosts: false, allowInsecureTls: false, allowNonstandardPorts: false };
  state.session = fakeSession();
  state.openError = null;
  state.opened = [];
  state.hold = null;
  state.limited = false;
  query.mockClear();
});

describe('GET /api/sieve/:accountId', () => {
  it('lists the scripts over the IMAP host on port 4190 with the IMAP login and strict TLS', async () => {
    const r = await call('GET', `/api/sieve/${ACCOUNT_ID}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      available: true,
      scripts: [{ name: 'main', active: true }],
      capabilities: { implementation: 'Dovecot Pigeonhole', extensions: ['fileinto'], version: '1.0' },
      settings: { host: null, port: null, defaultHost: 'mail.example.com', defaultPort: 4190 },
    });
    expect(state.opened[0].target).toMatchObject({ host: '203.0.113.5', servername: 'mail.example.com', port: 4190 });
    expect(state.opened[0].auth).toEqual({ user: 'ann@example.com', pass: 'plain:enc' });
    expect(state.opened[0].options).toEqual({ rejectUnauthorized: true, allowPlaintext: false });
  });

  it('uses the saved host and port, and the admin TLS policy with the account\'s skip-verify', async () => {
    state.account.sieve_host = 'sieve.example.com';
    state.account.sieve_port = 2000;
    state.account.imap_skip_tls_verify = true;
    state.policy = { allowPrivateHosts: false, allowInsecureTls: true, allowNonstandardPorts: true };
    await call('GET', `/api/sieve/${ACCOUNT_ID}`);
    expect(state.opened[0].target).toMatchObject({ servername: 'sieve.example.com', port: 2000 });
    expect(state.opened[0].options).toEqual({ rejectUnauthorized: false, allowPlaintext: false });
  });

  it('allows a login without TLS only for an account whose IMAP is not TLS-only, when the admin allows it', async () => {
    state.policy = { allowPrivateHosts: false, allowInsecureTls: true, allowNonstandardPorts: false };
    await call('GET', `/api/sieve/${ACCOUNT_ID}`);
    expect(state.opened[0].options.allowPlaintext).toBe(false);
    state.account.imap_tls = false;
    await call('GET', `/api/sieve/${ACCOUNT_ID}`);
    expect(state.opened[1].options.allowPlaintext).toBe(true);
    state.policy.allowInsecureTls = false;
    await call('GET', `/api/sieve/${ACCOUNT_ID}`);
    expect(state.opened[2].options.allowPlaintext).toBe(false);
  });

  it('skips TLS verification only when the admin allows insecure TLS', async () => {
    state.account.imap_skip_tls_verify = true;
    await call('GET', `/api/sieve/${ACCOUNT_ID}`);
    expect(state.opened[0].options.rejectUnauthorized).toBe(true);
  });

  it('answers 404 for another user\'s account or a malformed id, without connecting', async () => {
    state.userId = 'intruder';
    expect((await call('GET', `/api/sieve/${ACCOUNT_ID}`)).status).toBe(404);
    state.userId = 'owner';
    expect((await call('GET', '/api/sieve/not-a-uuid')).status).toBe(404);
    expect(state.opened).toHaveLength(0);
  });

  it('explains why it is unavailable, without connecting, for OAuth accounts, blocked ports and private hosts', async () => {
    state.account.oauth_provider = 'google';
    let r = await call('GET', `/api/sieve/${ACCOUNT_ID}`);
    expect(r.body).toMatchObject({ available: false, reason: 'oauth', settings: { defaultPort: 4190 } });
    state.account.oauth_provider = null;
    state.account.sieve_port = 2000;
    r = await call('GET', `/api/sieve/${ACCOUNT_ID}`);
    expect(r.body).toMatchObject({ available: false, reason: 'port' });
    state.account.sieve_port = null;
    state.account.sieve_host = '10.0.0.5';
    r = await call('GET', `/api/sieve/${ACCOUNT_ID}`);
    expect(r.body).toMatchObject({ available: false, reason: 'host' });
    expect(state.opened).toHaveLength(0);
  });

  it('reports a connection or login failure as unavailable with its reason', async () => {
    state.openError = new SieveError('connect', 'connect ECONNREFUSED');
    let r = await call('GET', `/api/sieve/${ACCOUNT_ID}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ available: false, reason: 'connect', detail: 'connect ECONNREFUSED', settings: { defaultHost: 'mail.example.com' } });
    state.openError = new SieveError('auth', 'Authentication failed.');
    r = await call('GET', `/api/sieve/${ACCOUNT_ID}`);
    expect(r.body).toMatchObject({ available: false, reason: 'auth' });
  });
});

describe('scripts', () => {
  it('reads a script by name, taken from the query string', async () => {
    const r = await call('GET', `/api/sieve/${ACCOUNT_ID}/script?name=${encodeURIComponent('a/b ✓')}`);
    expect(r).toEqual({ status: 200, body: { name: 'a/b ✓', content: 'keep;' } });
    expect(state.session.getScript).toHaveBeenCalledWith('a/b ✓');
  });

  it('maps the server\'s refusals: missing → 404, active → 409, with its message', async () => {
    state.session.getScript.mockRejectedValueOnce(new SieveError('no', 'Script not found\r\n', { responseCode: 'NONEXISTENT' }));
    expect(await call('GET', `/api/sieve/${ACCOUNT_ID}/script?name=x`)).toEqual({ status: 404, body: { error: 'Script not found', responseCode: 'NONEXISTENT' } });
    state.session.deleteScript.mockRejectedValueOnce(new SieveError('no', 'Cannot delete the active Sieve script.', { responseCode: 'ACTIVE' }));
    expect(await call('DELETE', `/api/sieve/${ACCOUNT_ID}/script?name=main`)).toMatchObject({ status: 409, body: { responseCode: 'ACTIVE' } });
  });

  it('saves a script, activating it when asked, and returns the list', async () => {
    const r = await call('PUT', `/api/sieve/${ACCOUNT_ID}/script`, { name: 'main', content: 'keep;\r\n', activate: true });
    expect(r).toMatchObject({ status: 200, body: { ok: true, scripts: [{ name: 'main', active: true }] } });
    expect(state.session.putScript).toHaveBeenCalledWith('main', 'keep;\r\n');
    expect(state.session.setActive).toHaveBeenCalledWith('main');
  });

  it('reports a script that was saved but that the server would not activate', async () => {
    state.session.setActive.mockRejectedValueOnce(new SieveError('no', 'Quota exceeded\r\n'));
    const r = await call('PUT', `/api/sieve/${ACCOUNT_ID}/script`, { name: 'main', content: 'keep;', activate: true });
    expect(r).toMatchObject({ status: 200, body: { ok: true, activateError: 'Quota exceeded', scripts: [{ name: 'main', active: true }] } });
  });

  it('returns the server\'s error for a script it refuses, and does not activate it', async () => {
    state.session.putScript.mockResolvedValueOnce({ ok: false, message: 'line 1: error: unknown command\r\nerror: validation failed.\r\n' });
    const r = await call('PUT', `/api/sieve/${ACCOUNT_ID}/script`, { name: 'main', content: 'bogus;', activate: true });
    const message = 'line 1: error: unknown command\nerror: validation failed.';
    expect(r).toEqual({ status: 422, body: { ok: false, message, error: message } });
    expect(state.session.setActive).not.toHaveBeenCalled();
  });

  it('refuses bad names and content before connecting', async () => {
    for (const body of [{ name: '', content: 'x' }, { name: 'a\nb', content: 'x' }, { name: 'x'.repeat(129), content: 'x' }, { name: 'ok', content: 42 }]) {
      expect((await call('PUT', `/api/sieve/${ACCOUNT_ID}/script`, body)).status).toBe(400);
    }
    expect((await call('PUT', `/api/sieve/${ACCOUNT_ID}/script`, { name: 'big', content: 'x'.repeat(1024 * 1024 + 1) })).status).toBe(413);
    expect((await call('DELETE', `/api/sieve/${ACCOUNT_ID}/script`)).status).toBe(400);
    expect((await call('POST', `/api/sieve/${ACCOUNT_ID}/rename`, { from: 'a', to: 'a' })).status).toBe(400);
    expect(state.opened).toHaveLength(0);
  });

  it('checks a script, renames, sets or clears the active script, and deletes', async () => {
    state.session.checkScript.mockResolvedValueOnce({ ok: false, message: 'line 3: error\r\n', warnings: '' });
    expect(await call('POST', `/api/sieve/${ACCOUNT_ID}/check`, { content: 'x' })).toEqual({ status: 200, body: { ok: false, message: 'line 3: error', warnings: '' } });
    expect((await call('POST', `/api/sieve/${ACCOUNT_ID}/rename`, { from: 'main', to: 'Main 2' })).status).toBe(200);
    expect(state.session.renameScript).toHaveBeenCalledWith('main', 'Main 2');
    await call('POST', `/api/sieve/${ACCOUNT_ID}/active`, { name: 'other' });
    await call('POST', `/api/sieve/${ACCOUNT_ID}/active`, { name: null });
    expect(state.session.setActive.mock.calls).toEqual([['other'], ['']]);
    expect((await call('DELETE', `/api/sieve/${ACCOUNT_ID}/script?name=other`)).status).toBe(200);
    expect(state.session.deleteScript).toHaveBeenCalledWith('other');
  });

  it('says so when the server cannot check without saving', async () => {
    state.session.capabilities.version = '';
    expect((await call('POST', `/api/sieve/${ACCOUNT_ID}/check`, { content: 'x' })).body.ok).toBeNull();
    expect(state.session.checkScript).not.toHaveBeenCalled();
  });

  it('answers 502 with the reason when the connection fails mid-request', async () => {
    state.openError = new SieveError('timeout', 'did not answer');
    expect(await call('GET', `/api/sieve/${ACCOUNT_ID}/script?name=main`)).toMatchObject({ status: 502, body: { reason: 'timeout' } });
  });

  it('refuses a fourth request in flight for the same user', async () => {
    let release;
    state.hold = new Promise(r => { release = r; });
    const pending = [1, 2, 3].map(() => call('GET', `/api/sieve/${ACCOUNT_ID}/script?name=main`));
    await vi.waitFor(() => expect(state.opened).toHaveLength(3));
    expect((await call('GET', `/api/sieve/${ACCOUNT_ID}/script?name=main`)).status).toBe(429);
    release();
    expect((await Promise.all(pending)).map(r => r.status)).toEqual([200, 200, 200]);
    state.hold = null;
    expect((await call('GET', `/api/sieve/${ACCOUNT_ID}/script?name=main`)).status).toBe(200);
  });
});

describe('PUT /api/sieve/:accountId/settings', () => {
  it('stores a host and port, and stores the defaults as empty', async () => {
    state.policy.allowNonstandardPorts = true;
    let r = await call('PUT', `/api/sieve/${ACCOUNT_ID}/settings`, { host: ' sieve.example.com ', port: '2000', password: 'plain:enc' });
    expect(r.body.settings).toMatchObject({ host: 'sieve.example.com', port: 2000 });
    expect(query.mock.calls[0][1]).toEqual(['sieve.example.com', 2000, ACCOUNT_ID, 'owner', state.account.auth_pass ?? null, state.account.imap_host ?? null, state.account.sieve_host ?? null]);
    r = await call('PUT', `/api/sieve/${ACCOUNT_ID}/settings`, { host: 'MAIL.example.com', port: 4190 });
    expect(r.body.settings).toMatchObject({ host: null, port: null });
    expect(query.mock.calls[1][1].slice(0, 4)).toEqual([null, null, ACCOUNT_ID, 'owner']);
    r = await call('PUT', `/api/sieve/${ACCOUNT_ID}/settings`, { host: '', port: '' });
    expect(r.body.settings).toMatchObject({ host: null, port: null });
  });

  it('takes the mailbox password for another server, and only the saved one', async () => {
    const save = body => call('PUT', `/api/sieve/${ACCOUNT_ID}/settings`, { host: 'sieve.example.com', ...body });
    for (const password of [undefined, '', 'wrong', ['plain:enc']]) {
      expect(await save({ password })).toMatchObject({ status: 400, body: { code: 'password_required' } });
    }
    state.limited = true;
    expect((await save({ password: 'plain:enc' })).status).toBe(429);
    expect(query).not.toHaveBeenCalled();
    state.account.sieve_host = 'sieve.example.com'; // the server it already uses
    expect((await save({ port: '' })).status).toBe(200);
  });

  it('says so when the account changed while it was checking', async () => {
    query.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    expect((await call('PUT', `/api/sieve/${ACCOUNT_ID}/settings`, { host: '', port: '' })).status).toBe(409);
  });

  it('applies the IMAP host and port rules', async () => {
    expect(await call('PUT', `/api/sieve/${ACCOUNT_ID}/settings`, { host: '10.0.0.5' })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/^Sieve: Private/) } });
    expect(await call('PUT', `/api/sieve/${ACCOUNT_ID}/settings`, { port: 2000 })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/not allowed/) } });
    expect((await call('PUT', `/api/sieve/${ACCOUNT_ID}/settings`, { port: 70000 })).status).toBe(400);
    expect((await call('PUT', `/api/sieve/${ACCOUNT_ID}/settings`, { host: 'x'.repeat(256) })).status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses another user\'s account', async () => {
    state.userId = 'intruder';
    expect((await call('PUT', `/api/sieve/${ACCOUNT_ID}/settings`, { host: 'evil.example.com' })).status).toBe(404);
    expect(query).not.toHaveBeenCalled();
  });
});
