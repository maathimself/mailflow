import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pollAfterApproval } from './oauth.testHelpers.js';

const mocks = vi.hoisted(() => ({
  imapManager: { clearConnectCooldown: vi.fn(), connectAccount: vi.fn() },
  query: vi.fn(),
  withTransaction: vi.fn(),
  jwtVerify: vi.fn(),
  checkImapLogin: vi.fn(),
}));

vi.mock('../index.js', () => ({ imapManager: mocks.imapManager }));
vi.mock('../services/db.js', () => ({ query: mocks.query, withTransaction: mocks.withTransaction }));
vi.mock('../services/encryption.js', () => ({ encrypt: (v) => v, decrypt: (v) => v }));
vi.mock('jose', () => ({ createRemoteJWKSet: vi.fn(() => ({})), jwtVerify: mocks.jwtVerify }));
vi.mock('../services/microsoftBuiltinApp.js', () => ({ MAILFLOW_MS_CLIENT_ID: 'builtin-app-id' }));
vi.mock('../services/imapManager.js', async (importOriginal) => ({
  ...(await importOriginal()),
  checkImapLogin: mocks.checkImapLogin,
}));

import express from 'express';
import oauthRoutes from './oauth.js';

const realFetch = globalThis.fetch;
const ENV_KEYS = ['MS_CLIENT_ID', 'MS_CLIENT_SECRET', 'MS_TENANT_ID', 'MS_REDIRECT_URI', 'MS_BUILTIN_APP'];
// The tenant id Microsoft puts in tokens for personal Microsoft accounts.
const MSA_TID = '9188040d-6c67-4c5b-b112-36a304b66dad';
const PERSONAL_MAILBOX_ERROR = 'Microsoft would not open that mailbox for this account. It may belong to a different Microsoft account, or IMAP may be turned off for it (Settings > Mail > Forwarding and IMAP in Outlook.com). Check the address, then sign in again.';

const QQ_ROW = { id: '99999999-9999-4999-8999-999999999999', user_id: 'user-1', email_address: '10000001@qq.com', imap_host: 'imap.qq.com', oauth_provider: null };
const ALIAS_ROW = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', user_id: 'user-1', email_address: 'mailbox.two@outlook.com', auth_user: 'mailbox.two@outlook.com', imap_host: 'outlook.office365.com', oauth_provider: 'microsoft', oauth_client_id: 'builtin-app-id', oauth_tenant_id: 'consumers' };
const ROWS = [QQ_ROW, ALIAS_ROW];
// Rows a test adds for itself, cleared before each.
const extraRows = [];
const allRows = () => [...ROWS, ...extraRows];

let session;
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.session = session; next(); });
  app.use('/oauth', oauthRoutes);
  return app;
}

function answer(sql, params) {
  const byId = sql.match(/SELECT ([\w\s,*]+?) FROM email_accounts WHERE id = \$1 AND user_id = \$2/);
  if (byId) {
    const row = allRows().find(r => r.id === params[0] && r.user_id === params[1]);
    if (!row) return { rows: [] };
    const cols = byId[1].split(',').map(c => c.trim());
    return { rows: [cols.includes('*') ? row : Object.fromEntries(cols.map(c => [c, row[c]]))] };
  }
  // The address as PostgreSQL compares it: exactly, or lower() of the column against $2.
  if (/FROM email_accounts WHERE user_id = \$1 AND lower\(email_address\) = \$2/.test(sql)) {
    return { rows: allRows().filter(r => r.user_id === params[0] && r.email_address.toLowerCase() === params[1]) };
  }
  if (/FROM email_accounts WHERE user_id = \$1 AND email_address = \$2/.test(sql)) {
    return { rows: allRows().filter(r => r.user_id === params[0] && r.email_address === params[1]) };
  }
  return null;
}

// A personal Microsoft account whose sign-in name is not an Outlook address (10000001@qq.com)
// has an Outlook mailbox under another address (mailboxone@outlook.com). The sign-in names the
// mailbox to connect; Outlook accepting a login to it with this account's token is the proof it
// is this account's.
describe('connecting a Microsoft mailbox whose address is not the account\'s sign-in name', () => {
  let server;
  let base;
  let statements;
  let claims;
  const saved = {};

  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    await new Promise(resolve => { server = buildApp().listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  beforeEach(() => {
    for (const k of ENV_KEYS) delete process.env[k];
    session = { userId: 'user-1', save: (cb) => cb() };
    extraRows.length = 0;
    statements = [];
    claims = { email: '10000001@qq.com', preferred_username: '10000001@qq.com', name: 'Test User', tid: MSA_TID };
    mocks.query.mockReset().mockImplementation(async (sql, params) => answer(sql, params) || { rows: [] });
    const client = {
      query: vi.fn(async (sql, params) => {
        statements.push([sql, params]);
        if (/INSERT INTO email_accounts/.test(sql)) return { rows: [{ id: 'new-1' }] };
        if (/^SELECT \* FROM email_accounts WHERE id = \$1$/.test(sql)) {
          return { rows: [allRows().find(r => r.id === params[0]) || { id: params[0], email_address: statements.find(([s]) => /INSERT/.test(s))?.[1][2] }] };
        }
        return answer(sql, params) || { rows: [] };
      }),
    };
    mocks.withTransaction.mockReset().mockImplementation(fn => fn(client));
    mocks.jwtVerify.mockReset().mockImplementation(async () => ({ payload: claims }));
    mocks.imapManager.connectAccount.mockReset().mockResolvedValue(true);
    mocks.imapManager.clearConnectCooldown.mockReset();
    mocks.checkImapLogin.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.endsWith('/devicecode')) {
        return { ok: true, json: async () => ({ device_code: 'dc', user_code: 'K7QWZP2M', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 5 }) };
      }
      return { ok: true, json: async () => ({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, id_token: 'idt' }) };
    }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  const writes = () => statements.filter(([sql]) => /UPDATE email_accounts|INSERT INTO email_accounts/.test(sql));
  const startDevice = (body) => realFetch(`${base}/oauth/microsoft/device`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const poll = () => pollAfterApproval(async () => (await realFetch(`${base}/oauth/microsoft/device/poll`)).json());

  it('adds the named Outlook mailbox, not the QQ account that shares the sign-in name', async () => {
    expect((await startDevice({ kind: 'personal', mailbox: ' mailboxone@outlook.com ' })).status).toBe(200);
    expect(await poll()).toEqual({ status: 'checking', accountId: 'new-1', email: 'mailboxone@outlook.com' });

    // Outlook was asked to log in to the named mailbox with this sign-in's token, before anything was stored.
    expect(mocks.checkImapLogin).toHaveBeenCalledTimes(1);
    expect(mocks.checkImapLogin.mock.calls[0][0]).toMatchObject({
      email_address: 'mailboxone@outlook.com', auth_user: 'mailboxone@outlook.com',
      imap_host: 'outlook.office365.com', imap_port: 993, imap_tls: true,
      oauth_provider: 'microsoft', oauth_access_token: 'at', oauth_tenant_id: 'consumers',
    });
    // One new account under the Outlook address, logging in with it; the QQ account is untouched.
    const [[sql, params], ...rest] = writes();
    expect(rest).toEqual([]);
    expect(sql).toMatch(/INSERT INTO email_accounts/);
    expect(params[2]).toBe('mailboxone@outlook.com');
    expect(sql).toMatch(/auth_user,[\s\S]*VALUES[\s\S]*'smtp.office365.com', 587, 'STARTTLS',\s*\$3,/);
    expect(statements.some(([, p]) => p?.includes(QQ_ROW.id))).toBe(false);
    // Logged with the address redacted as elsewhere.
    expect(console.log.mock.calls.flat().join('\n')).toContain('m***@outlook.com');
  });

  it('without a mailbox, says what the account\'s address is and asks for the Outlook one', async () => {
    await startDevice({ kind: 'personal' });
    const res = await poll();
    expect(res).toEqual({
      status: 'mailbox_needed', signedInAs: '10000001@qq.com',
      error: 'This Microsoft account\'s main address is 1***@qq.com. Enter the Outlook address you want to connect.',
    });
    expect(res.error).not.toMatch(/non-Microsoft/);
    expect(writes()).toEqual([]);
    expect(mocks.checkImapLogin).not.toHaveBeenCalled();
    expect(mocks.imapManager.connectAccount).not.toHaveBeenCalled();
  });

  it('refuses an address Outlook does not let this account log in to, and stores nothing', async () => {
    mocks.checkImapLogin.mockRejectedValue(Object.assign(new Error('Command failed'), { responseText: 'AUTHENTICATE failed. someone.else@outlook.com' }));
    await startDevice({ kind: 'personal', mailbox: 'someone.else@outlook.com' });
    expect(await poll()).toEqual({
      status: 'error',
      error: 'Could not log in to the specified mailbox with this Microsoft account. The address may belong to another account, or IMAP login may have failed.',
    });
    // Neither the logs nor the answer carry the full address, nor the server's own text.
    const logged = [...console.log.mock.calls, ...console.error.mock.calls].flat().map(String).join('\n');
    expect(logged).not.toContain('someone.else@outlook.com');
    expect(logged).toContain('s***@outlook.com');
    // Only the named address is tried: a login as the account's own sign-in name would succeed
    // and prove nothing about the address.
    expect(mocks.checkImapLogin).toHaveBeenCalledTimes(1);
    expect(mocks.checkImapLogin.mock.calls[0][0].auth_user).toBe('someone.else@outlook.com');
    expect(writes()).toEqual([]);
    expect(mocks.imapManager.connectAccount).not.toHaveBeenCalled();
  });

  it('explains both causes and gives personal IMAP instructions for a custom-domain mailbox', async () => {
    mocks.checkImapLogin.mockRejectedValue(new Error('User is authenticated but not connected.'));
    await startDevice({ kind: 'personal', mailbox: 'mailbox@example.test' });
    const res = await poll();
    expect(res.status).toBe('error');
    expect(res.error).toBe(PERSONAL_MAILBOX_ERROR);
    expect(writes()).toEqual([]);
    expect(mocks.imapManager.connectAccount).not.toHaveBeenCalled();
  });

  it('with no mailbox named, an account signed in as an Outlook address connects as before', async () => {
    claims = { email: 'new.person@outlook.com', preferred_username: 'new.person@outlook.com', tid: MSA_TID };
    await startDevice({ kind: 'personal' });
    expect(await poll()).toEqual({ status: 'checking', accountId: 'new-1', email: 'new.person@outlook.com' });
    expect(mocks.checkImapLogin).not.toHaveBeenCalled();
    expect(writes()[0][1][2]).toBe('new.person@outlook.com');
  });

  // A mailbox other than the sign-in name is logged in to before anything is stored.
  it('a named mailbox is logged in to with its own address as the user', async () => {
    claims = { email: '10000001@qq.com', tid: MSA_TID };
    await startDevice({ kind: 'personal', mailbox: 'new.person@outlook.com' });
    expect((await poll()).status).toBe('checking');
    expect(mocks.checkImapLogin).toHaveBeenCalledTimes(1);
    expect(mocks.checkImapLogin.mock.calls[0][0].auth_user).toBe('new.person@outlook.com');
    expect(writes()).toHaveLength(1);
  });

  // Naming the Outlook address the token already carries is no new claim: the sign-in connects
  // as before, and a failing IMAP login is the account's own error afterwards.
  it.each([
    ['exactly', 'new.person@outlook.com'],
    ['in other case', 'New.Person@Outlook.com'],
  ])('a mailbox equal to an Outlook sign-in name %s connects as before, with no extra login', async (_l, mailbox) => {
    claims = { email: 'new.person@outlook.com', tid: MSA_TID };
    await startDevice({ kind: 'personal', mailbox });
    expect(await poll()).toEqual({ status: 'checking', accountId: 'new-1', email: 'new.person@outlook.com' });
    expect(mocks.checkImapLogin).not.toHaveBeenCalled();
    expect(writes()).toHaveLength(1);
  });

  // Microsoft 365 personalized email: the sign-in name is the mailbox, on the person's own domain.
  it.each([
    ['exactly', 'mailbox@example.test', 'mailbox@example.test'],
    ['in other case', 'mailbox@example.test', 'Mailbox@Example.test'],
  ])('checks and connects a named mailbox equal to a sign-in name outside Microsoft %s', async (_label, email, mailbox) => {
    claims = { email, tid: MSA_TID };
    await startDevice({ kind: 'personal', mailbox });
    expect(await poll()).toEqual({ status: 'checking', accountId: 'new-1', email: mailbox });
    expect(mocks.checkImapLogin).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ email_address: mailbox, auth_user: mailbox }));
    expect(writes()[0][1][2]).toBe(mailbox);
  });

  it('refuses a named mailbox equal to a custom-domain sign-in when the login check fails', async () => {
    const email = 'mailbox@example.test';
    claims = { email, tid: MSA_TID };
    mocks.checkImapLogin.mockRejectedValue(new Error('AUTHENTICATE failed.'));
    await startDevice({ kind: 'personal', mailbox: email });
    expect((await poll()).status).toBe('error');
    expect(mocks.checkImapLogin).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ auth_user: email }));
    expect(writes()).toEqual([]);
    expect(mocks.imapManager.connectAccount).not.toHaveBeenCalled();
  });

  it('refuses to name a mailbox for a work or school account, and stores nothing', async () => {
    process.env.MS_CLIENT_ID = 'own-app-id';
    process.env.MS_TENANT_ID = 'organizations';
    claims = { email: 'j.smith@contoso.example', tid: '72f988bf-86f1-41af-91ab-2d7cd011db47' };
    await startDevice({ kind: 'work', mailbox: 'shared.desk@contoso.example' });
    expect(await poll()).toEqual({ status: 'error', error: 'A mailbox can only be named for a personal Microsoft account.' });
    expect(mocks.checkImapLogin).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
  });

  // An own app that admits personal accounts signs the personal tile in through it, so a work
  // account can arrive there with the address typed in Add account as its mailbox.
  describe('a work account signed in through the personal tile', () => {
    beforeEach(() => {
      process.env.MS_CLIENT_ID = 'own-app-id';
      process.env.MS_TENANT_ID = 'common';
      claims = { email: 'bob@corp.example', tid: '72f988bf-86f1-41af-91ab-2d7cd011db47' };
    });

    it.each([['exactly', 'bob@corp.example'], ['in other case', 'Bob@Corp.example']])(
      'connects as before when the mailbox is its sign-in name %s', async (_l, mailbox) => {
        expect((await startDevice({ kind: 'personal', mailbox })).status).toBe(200);
        expect(await poll()).toEqual({ status: 'checking', accountId: 'new-1', email: 'bob@corp.example' });
        expect(mocks.checkImapLogin).not.toHaveBeenCalled();
        const [[sql, params], ...rest] = writes();
        expect(rest).toEqual([]);
        expect(sql).toMatch(/INSERT INTO email_accounts/);
        expect(params[2]).toBe('bob@corp.example');
      });

    it('is still refused a mailbox other than its sign-in name', async () => {
      await startDevice({ kind: 'personal', mailbox: 'shared.desk@corp.example' });
      expect(await poll()).toEqual({ status: 'error', error: 'A mailbox can only be named for a personal Microsoft account.' });
      expect(mocks.checkImapLogin).not.toHaveBeenCalled();
      expect(writes()).toEqual([]);
    });
  });

  it('updates the account an address in other case belongs to rather than adding a second', async () => {
    extraRows.push({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', user_id: 'user-1', email_address: 'alias@outlook.com', imap_host: 'outlook.office365.com', oauth_provider: 'microsoft' });
    claims = { email: 'Alias@Outlook.com', tid: MSA_TID };
    await startDevice({ kind: 'personal' });
    expect(await poll()).toMatchObject({ status: 'checking', accountId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' });
    const [[sql, params], ...rest] = writes();
    expect(rest).toEqual([]);
    expect(sql).toMatch(/^\s*UPDATE email_accounts SET/);
    expect(params[5]).toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  });

  it('naming the mailbox of an existing account makes the login that was checked the account\'s login', async () => {
    extraRows.push({ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', user_id: 'user-1', email_address: 'alias@outlook.com', auth_user: 'other@outlook.com', imap_host: 'outlook.office365.com', oauth_provider: 'microsoft' });
    await startDevice({ kind: 'personal', mailbox: 'alias@outlook.com' });
    expect((await poll()).status).toBe('checking');
    expect(mocks.checkImapLogin.mock.calls[0][0].auth_user).toBe('alias@outlook.com');
    const [[sql, params]] = writes();
    expect(sql).toMatch(/auth_user = \$9/);
    expect(params[8]).toBe('alias@outlook.com');
  });

  it('an address in other case on a non-Microsoft server is refused as before', async () => {
    claims = { email: 'mailboxone@outlook.com', tid: MSA_TID };
    extraRows.push({ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', user_id: 'user-1', email_address: 'MailboxOne@outlook.com', imap_host: 'imap.example.com', oauth_provider: null });
    await startDevice({ kind: 'personal' });
    expect(await poll()).toEqual({ status: 'error', error: 'An account with this address is already set up on a non-Microsoft mail server' });
    expect(writes()).toEqual([]);
  });

  it('several accounts matching the address without case are reported, and nothing is stored', async () => {
    claims = { email: 'Dup@Outlook.com', tid: MSA_TID };
    extraRows.push(
      { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', user_id: 'user-1', email_address: 'dup@outlook.com', imap_host: 'outlook.office365.com', oauth_provider: 'microsoft' },
      { id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', user_id: 'user-1', email_address: 'DUP@outlook.com', imap_host: 'outlook.office365.com', oauth_provider: 'microsoft' },
    );
    await startDevice({ kind: 'personal' });
    expect(await poll()).toEqual({ status: 'error', error: 'Several accounts already use this address. Remove the extra ones under Accounts, then sign in again.' });
    expect(writes()).toEqual([]);
  });

  it('of several accounts for the address, the one spelled exactly as signed in is updated', async () => {
    claims = { email: 'dup@outlook.com', tid: MSA_TID };
    extraRows.push(
      { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', user_id: 'user-1', email_address: 'dup@outlook.com', imap_host: 'outlook.office365.com', oauth_provider: 'microsoft' },
      { id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', user_id: 'user-1', email_address: 'DUP@outlook.com', imap_host: 'outlook.office365.com', oauth_provider: 'microsoft' },
    );
    await startDevice({ kind: 'personal' });
    expect(await poll()).toMatchObject({ status: 'checking', accountId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' });
    expect(writes()).toHaveLength(1);
  });

  it('a work account on its own domain is not asked for a mailbox', async () => {
    process.env.MS_CLIENT_ID = 'own-app-id';
    process.env.MS_TENANT_ID = 'organizations';
    claims = { email: 'j.smith@contoso.example', tid: '72f988bf-86f1-41af-91ab-2d7cd011db47' };
    expect((await startDevice({ kind: 'work' })).status).toBe(200);
    expect((await poll()).status).toBe('checking');
    expect(mocks.checkImapLogin).not.toHaveBeenCalled();
  });

  it('signing in again for such a mailbox logs in to the address it was connected with', async () => {
    await startDevice({ accountId: ALIAS_ROW.id });
    expect(await poll()).toEqual({ status: 'checking', accountId: ALIAS_ROW.id, email: 'mailbox.two@outlook.com' });
    expect(mocks.checkImapLogin.mock.calls[0][0].auth_user).toBe('mailbox.two@outlook.com');
    const [[sql, params]] = writes();
    expect(sql).toMatch(/^\s*UPDATE email_accounts SET/);
    expect(params[5]).toBe(ALIAS_ROW.id);
  });

  it('signing in again logs in as the account\'s own login name when it differs from its address', async () => {
    const saved = ALIAS_ROW.auth_user;
    ALIAS_ROW.auth_user = 'login.name@outlook.com';
    try {
      await startDevice({ accountId: ALIAS_ROW.id });
      expect((await poll()).status).toBe('checking');
      expect(mocks.checkImapLogin.mock.calls[0][0].auth_user).toBe('login.name@outlook.com');
    } finally { ALIAS_ROW.auth_user = saved; }
  });

  // Outlook refusing this sign-in's token for the stored mailbox means another account signed in.
  it('signing in again with a login the mailbox refuses is reported as the wrong account, storing nothing', async () => {
    mocks.checkImapLogin.mockRejectedValue(new Error('AUTHENTICATE failed.'));
    await startDevice({ accountId: ALIAS_ROW.id });
    expect(await poll()).toEqual({ status: 'wrong_account', signedInAs: '10000001@qq.com', expected: 'mailbox.two@outlook.com' });
    expect(writes()).toEqual([]);
    expect(mocks.imapManager.connectAccount).not.toHaveBeenCalled();
  });

  it.each(['device', 'redirect'])('repairs the stored alias with its saved login after a Microsoft-domain %s sign-in', async (method) => {
    claims = { email: 'primary@outlook.com', tid: MSA_TID };
    const alias = { ...ALIAS_ROW, id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      email_address: 'alias@outlook.com', auth_user: 'mailbox-login@outlook.com' };
    extraRows.push(alias);
    if (method === 'device') {
      expect((await startDevice({ accountId: alias.id })).status).toBe(200);
      expect(await poll()).toEqual({ status: 'checking', accountId: alias.id, email: alias.email_address });
    } else {
      const cb = await redirectSignIn(alias.id);
      expect(cb.headers.get('location')).toBe('/?oauth_success=microsoft&oauth_result=1');
      expect(session.oauthResult).toMatchObject({ accountId: alias.id, email: alias.email_address });
    }
    expect(mocks.checkImapLogin).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      email_address: alias.email_address, auth_user: alias.auth_user, oauth_tenant_id: 'consumers',
    }));
    expect(writes()).toHaveLength(1);
    const [[sql, params]] = writes();
    expect(sql).toMatch(/^\s*UPDATE email_accounts SET/);
    expect(sql).not.toContain('auth_user =');
    expect(params[5]).toBe(alias.id);
  });

  it.each([
    ['not an address', 'mailboxone'], ['not a string', 42],
    ['carrying SOH', 'mail\x01box@outlook.com'], ['carrying DEL', 'mailboxone@outlook.com\x7f'],
    ['carrying a tab inside', 'mail\tbox@outlook.com'], ['ending in a control character', 'mailboxone@outlook.com\x1f'],
    ['starting with a newline', '\nmailboxone@outlook.com'],
    ['non-ASCII in the user name', 'máilbox@example.test'], ['non-ASCII in the domain', 'mailbox@éxample.test'],
  ])('refuses a mailbox that is %s', async (_l, mailbox) => {
    const res = await startDevice({ kind: 'personal', mailbox });
    expect(res.status).toBe(400);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  const redirectSignIn = async (accountId) => {
    process.env.MS_CLIENT_ID = 'own-app-id';
    process.env.MS_CLIENT_SECRET = 'secret';
    process.env.MS_TENANT_ID = 'common';
    process.env.MS_REDIRECT_URI = 'https://mail.example/oauth/microsoft/callback';
    const query = accountId ? `?accountId=${accountId}` : '';
    expect((await realFetch(`${base}/oauth/microsoft${query}`, { redirect: 'manual' })).status).toBe(302);
    return realFetch(`${base}/oauth/microsoft/callback?code=c&state=${session.oauthNonce}`, { redirect: 'manual' });
  };

  it('keeps case-ambiguous addresses out of the redirect URL', async () => {
    claims = { email: 'Dup@example.test', tid: MSA_TID };
    extraRows.push(
      { ...ALIAS_ROW, email_address: 'dup@example.test' },
      { ...ALIAS_ROW, email_address: 'DUP@example.test' },
    );
    const cb = await redirectSignIn();
    const location = new URL(cb.headers.get('location'), base);
    const error = location.searchParams.get('oauth_error');
    expect(error).toMatch(/^Several accounts already use this address\./);
    expect(decodeURIComponent(location.search)).not.toMatch(/@|example\.test/);
    expect(writes()).toEqual([]);
  });

  it('keeps mailbox login failures free of addresses in the redirect URL', async () => {
    claims = { email: 'primary@outlook.com', tid: MSA_TID };
    mocks.checkImapLogin.mockRejectedValue(new Error('User is authenticated but not connected. mailbox.two@outlook.com'));
    const cb = await redirectSignIn(ALIAS_ROW.id);
    const location = new URL(cb.headers.get('location'), base);
    expect(location.searchParams.get('oauth_error')).toBe(PERSONAL_MAILBOX_ERROR);
    expect(decodeURIComponent(location.search)).not.toMatch(/@|outlook\.com\s+over/i);
    expect(writes()).toEqual([]);
  });

  // Microsoft's own page (redirect) has nowhere to name a mailbox for a new account.
  it('a redirect sign-in under a non-Microsoft address adds that address as before', async () => {
    claims = { email: 'someone@gmail.com', tid: MSA_TID };
    const cb = await redirectSignIn();
    expect(cb.headers.get('location')).toBe('/?oauth_success=microsoft&oauth_result=1');
    expect(mocks.checkImapLogin).not.toHaveBeenCalled();
    const [[sql, params]] = writes();
    expect(sql).toMatch(/INSERT INTO email_accounts/);
    expect(params[2]).toBe('someone@gmail.com');
  });

  it('a redirect sign-in whose address is on another server is refused as before, with no address in the URL', async () => {
    const cb = await redirectSignIn();
    const location = cb.headers.get('location');
    expect(location).toBe(`/?oauth_error=${encodeURIComponent('An account with this address is already set up on a non-Microsoft mail server')}`);
    expect(location).not.toMatch(/qq\.com|mailbox/i);
    expect(writes()).toEqual([]);
  });
});
