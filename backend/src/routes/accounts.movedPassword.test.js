import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req, _res, next) => { req.session = { userId: 'user-1' }; next(); },
}));
vi.mock('../index.js', () => ({ imapManager: {
  connectAccount: vi.fn().mockResolvedValue(undefined), disconnectAccount: vi.fn().mockResolvedValue(undefined), clearConnectCooldown: vi.fn(),
} }));
vi.mock('../services/connectionPolicy.js', () => ({
  getConnectionPolicy: vi.fn().mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: false, allowNonstandardPorts: false }),
}));
vi.mock('../services/encryption.js', () => ({ encrypt: v => v }));
vi.mock('../services/hostValidation.js', () => ({ validateHost: vi.fn(async () => null) }));

import express from 'express';
import accountRoutes from './accounts.js';
import { query } from '../services/db.js';

// A saved mailbox password is only ever sent to the server it was entered for: naming another
// server takes the password again, so a session left open or taken cannot collect it.
const ID = '66666666-6666-4666-8666-666666666666';
const app = express();
app.use(express.json());
app.use('/api/accounts', accountRoutes);
let base;
await new Promise(resolve => { const srv = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${srv.address().port}/api/accounts`; resolve(); }); });

let stored, conflict;
const updates = () => query.mock.calls.filter(([sql]) => /^UPDATE email_accounts/.test(sql));
beforeEach(() => {
  conflict = false;
  stored = { id: ID, oauth_provider: null, enabled: true, auth_user: 'me', imap_host: 'imap.a.example', imap_port: 993, imap_tls: true, imap_skip_tls_verify: false, smtp_host: 'smtp.a.example', smtp_auth_pass: null };
  query.mockReset().mockImplementation(async sql => {
    if (/^SELECT id, oauth_provider/.test(sql)) return { rows: [stored] };
    if (/^UPDATE email_accounts/.test(sql)) return { rows: conflict ? [] : [{ id: ID, protocol: 'imap', enabled: true }] };
    return { rows: [] };
  });
});
const put = async body => {
  const r = await fetch(`${base}/${ID}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
};
const asked = (res, field) => {
  expect(res).toMatchObject({ status: 400, json: { code: 'password_required', field } });
  expect(updates()).toEqual([]);
};

describe('PUT /api/accounts/:id with another mail server', () => {
  it('asks for the password for another IMAP or SMTP server', async () => {
    asked(await put({ imap_host: 'imap.b.example' }), 'auth_pass');
    asked(await put({ smtp_host: 'smtp.b.example' }), 'auth_pass');
    asked(await put({ imap_host: 'imap.b.example', auth_pass: '' }), 'auth_pass');
    asked(await put({ imap_host: 'imap.b.example', auth_pass: ['x'] }), 'auth_pass');
  });

  it('asks for the separate SMTP password where the account has one', async () => {
    stored.smtp_auth_pass = 'separate';
    asked(await put({ smtp_host: 'smtp.b.example', auth_pass: 'mine' }), 'smtp_auth_pass');
    expect((await put({ smtp_host: 'smtp.b.example', smtp_auth_pass: 'mine' })).status).toBe(200);
  });

  it('asks before the account password takes the place of a removed SMTP one', async () => {
    stored.smtp_auth_pass = 'separate';
    asked(await put({ smtp_auth_user: null, smtp_auth_pass: null }), 'auth_pass');
  });

  it('takes the change with the password, and asks nothing for anything else', async () => {
    for (const body of [
      { imap_host: 'imap.b.example', smtp_host: 'smtp.b.example', auth_pass: 'mine' },
      { imap_host: ' IMAP.A.example ', imap_port: 143, smtp_host: 'smtp.a.example', smtp_port: 465, color: '#123456', smtp_auth_user: null, smtp_auth_pass: null },
      { name: 'Work' },
    ]) expect((await put(body)).status).toBe(200);
  });

  it('refuses when the servers changed while it was checking', async () => {
    conflict = true;
    expect((await put({ name: 'Work' })).status).toBe(409);
    const [sql, params] = updates()[0];
    expect(sql).toMatch(/smtp_auth_pass IS NOT DISTINCT FROM/);
    expect(params.slice(-3)).toEqual(['imap.a.example', 'smtp.a.example', null]);
  });
});
