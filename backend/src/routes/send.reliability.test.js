import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({ requireAuth: (req, _res, next) => { req.session = { userId: 'u1' }; next(); } }));
vi.mock('../services/kvStore.js', () => ({ kv: { get: vi.fn(), set: vi.fn(), del: vi.fn() } }));
vi.mock('../index.js', () => ({ imapManager: {} }));
vi.mock('../services/smtpTransport.js', () => ({ createAccountSmtpTransport: vi.fn() }));
vi.mock('../utils/mailUtils.js', () => ({ resolveSentFolder: vi.fn() }));
import express from 'express';
import routes from './send.js';
import { query } from '../services/db.js';
import { kv } from '../services/kvStore.js';
import { createAccountSmtpTransport } from '../services/smtpTransport.js';
import { resolveSentFolder } from '../utils/mailUtils.js';

const account = { id: 'a1', email_address: 'me@example.com', name: 'Me', oauth_provider: 'google' };
const sendMail = vi.fn();
let server, base;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/mail', routes);
  await new Promise(resolve => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { await new Promise(resolve => server.close(resolve)); });
beforeEach(() => {
  vi.clearAllMocks();
  query.mockImplementation(async sql => ({ rows: sql.includes('FROM email_accounts') ? [account] : [{ preferences: {}, id: 'book1' }] }));
  kv.get.mockResolvedValue(null);
  kv.set.mockResolvedValue('OK');
  kv.del.mockResolvedValue(1);
  createAccountSmtpTransport.mockResolvedValue({ account, transport: { sendMail } });
  sendMail.mockResolvedValue({});
  resolveSentFolder.mockResolvedValue(null);
});
const post = () => fetch(`${base}/api/mail/send`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Idempotency-Key': 'send1' },
  body: JSON.stringify({ accountId: 'a1', to: ['you@example.com'], subject: 'Test', body: 'Hello' }),
});
describe('send failure semantics', () => {
  it('preserves References even when an external draft has no In-Reply-To', async () => {
    const response = await fetch(`${base}/api/mail/send`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: 'a1', to: ['recipient@example.test'], subject: 'Reply',
        body: 'Reply text', references: '<parent@example.test>' }),
    });
    expect(response.status).toBe(200);
    expect(sendMail.mock.calls[0][0].references).toBe('<parent@example.test>');
  });
  it('names no sending software unless SMTP_X_MAILER sets one (#877)', async () => {
    expect((await post()).status).toBe(200);
    expect(sendMail.mock.calls[0][0].xMailer).toBeUndefined();
    const saved = process.env.SMTP_X_MAILER;
    process.env.SMTP_X_MAILER = 'Example Mailer 1.0';
    try {
      expect((await post()).status).toBe(200);
      expect(sendMail.mock.calls.at(-1)[0].xMailer).toBe('Example Mailer 1.0');
    } finally {
      if (saved === undefined) delete process.env.SMTP_X_MAILER; else process.env.SMTP_X_MAILER = saved;
    }
  });

  it('does not deliver when idempotency lookup fails', async () => {
    kv.get.mockRejectedValueOnce(new Error('database unavailable'));
    expect((await post()).status).toBe(503);
    expect(sendMail).not.toHaveBeenCalled();
  });
  it('does not deliver or remove another lock when reservation fails', async () => {
    kv.set.mockRejectedValueOnce(new Error('database unavailable'));
    expect((await post()).status).toBe(503);
    expect(sendMail).not.toHaveBeenCalled();
    expect(kv.del).not.toHaveBeenCalled();
  });
  it('does not clear a concurrent send lock after a pre-reservation failure', async () => {
    createAccountSmtpTransport.mockRejectedValueOnce(new Error('SMTP setup failed'));
    expect((await post()).status).toBe(500);
    expect(kv.del).not.toHaveBeenCalled();
  });
  it('reports delivery success with a Sent-copy warning after post-delivery failure', async () => {
    resolveSentFolder.mockRejectedValueOnce(new Error('database unavailable'));
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, sentCopySaved: false });
    expect(sendMail).toHaveBeenCalledOnce();
    expect(kv.set).toHaveBeenLastCalledWith('send_idem:u1:send1', JSON.stringify({ ok: true, sentCopySaved: false }), { EX: 86400 });
    expect(kv.del).not.toHaveBeenCalled();
  });
  it('reports recipients the server refused while accepting the others', async () => {
    sendMail.mockResolvedValueOnce({ accepted: ['a@b.invalid'], rejected: ['x@y.invalid'] });
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, rejected: ['x@y.invalid'] });
    expect(kv.set).toHaveBeenLastCalledWith('send_idem:u1:send1', JSON.stringify({ ok: true, rejected: ['x@y.invalid'] }), { EX: 86400 });
  });
  it('omits rejected when the server refused nobody', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty('rejected');
  });
  it('releases its own reservation after an SMTP rejection', async () => {
    sendMail.mockRejectedValueOnce(new Error('550 rejected'));
    expect((await post()).status).toBe(500);
    expect(kv.del).toHaveBeenCalledWith('send_idem:u1:send1');
  });
  it('answers an SMTP rejection with the safe message only, whatever the error carries', async () => {
    sendMail.mockRejectedValueOnce(Object.assign(new Error('550 5.1.1 <x@y.invalid> unknown'), { responseCode: 550, code: 'EENVELOPE', command: 'RCPT TO' }));
    const res = await post();
    expect(res.status).toBe(500);
    // The reason by code and a fixed sentence: nothing of the server's reply, which echoes the address.
    expect(await res.text()).toBe(JSON.stringify({ error: 'Not sent: the mail server refused this message.', code: 'smtp_rejected' }));
  });
  it('says a message too large for the server is too large, not "try again" (#939)', async () => {
    sendMail.mockRejectedValueOnce(Object.assign(new Error('552 5.2.3 Your message exceeded Google\'s message size limits'), { responseCode: 552, command: 'DATA' }));
    const res = await post();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Not sent: the message is too large for the mail server.', code: 'smtp_too_large' });
  });
  it('leaves temporary refusals and sign-in failures as they were (#939)', async () => {
    sendMail.mockRejectedValueOnce(Object.assign(new Error('451 4.3.0 Try again later'), { responseCode: 451, command: 'DATA' }));
    expect(await (await post()).json()).toEqual({ error: 'Failed to send message. Please try again.' });
    sendMail.mockRejectedValueOnce(Object.assign(new Error('Invalid login: 535 5.7.8 Bad credentials'), { responseCode: 535, code: 'EAUTH', command: 'AUTH PLAIN' }));
    expect(await (await post()).json()).toEqual({ error: 'Authentication failed. Check your email account credentials.' });
  });
  it('names an account whose SMTP sending Microsoft turned off, by code, and no other error', async () => {
    const reply = '535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled for the Mailbox. Visit https://aka.ms/smtp_auth_disabled for more information.';
    sendMail.mockRejectedValueOnce(Object.assign(new Error(`Invalid login: ${reply}`), { responseCode: 535, code: 'EAUTH', command: 'AUTH XOAUTH2', response: reply }));
    let res = await post();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'Microsoft has turned off sending from mail apps (SMTP) for this account. You can still send from Outlook on the web. For a work or school account, your admin can turn it back on.',
      code: 'smtp_auth_disabled',
    });
    sendMail.mockRejectedValueOnce(Object.assign(new Error('Invalid login: 535 5.7.139 Authentication unsuccessful, basic authentication is disabled.'), { responseCode: 535, code: 'EAUTH' }));
    res = await post();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Authentication failed. Check your email account credentials.' });
  });
  it('blocks a concurrent submission', async () => {
    kv.set.mockResolvedValueOnce(null);
    expect((await post()).status).toBe(409);
    expect(sendMail).not.toHaveBeenCalled();
    expect(kv.del).not.toHaveBeenCalled();
  });
});
