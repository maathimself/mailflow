import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'fs';

// #940: a rule forwards a message once, even when the message is stored again under a new row id,
// as after the server renumbers the Inbox (UIDVALIDITY changes) or a setup backup is restored.
// The real reservation SQL against every migration in a database of its own.
const boundary = vi.hoisted(() => ({ pool: null }));
vi.mock('./db.js', () => ({
  query: (text, params) => boundary.pool.query(text, params),
  pool: { connect: () => boundary.pool.connect(), query: (text, params) => boundary.pool.query(text, params) },
}));
vi.mock('./smtpTransport.js', () => ({ createAccountSmtpTransport: vi.fn() }));

describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('rule forwards survive a new row id (#940)', () => {
  const dbName = `mf_forward_identity_${process.pid}_${Date.now()}`;
  let admin, forwardRuleMessage, createAccountSmtpTransport, sendMail;
  let USER, ACCOUNT, OTHER_ACCOUNT, RULE, account;
  const DATE = '2026-12-20T10:00:00.000Z';

  const q = (text, params) => boundary.pool.query(text, params);
  const store = async ({ messageId = '<m1@example.com>', date = DATE, accountId = ACCOUNT, uid = 1, subject = 'Invoice', from = 'shop@example.com' } = {}) =>
    (await q(`INSERT INTO messages (account_id, uid, folder, message_id, subject, from_email, date, body_text)
              VALUES ($1, $2, 'INBOX', $3, $5, $6, $4, 'Pay now') RETURNING id`,
    [accountId, uid, messageId, date, subject, from])).rows[0].id;
  const forward = (id, acct = account) => forwardRuleMessage({
    ruleId: RULE, message: { id }, account: acct, imapManager: {}, recipient: 'me@elsewhere.example',
  });
  // What a UIDVALIDITY change does to the folder: its rows go, and the messages come back as new rows.
  const renumber = (accountId = ACCOUNT) => q(`DELETE FROM messages WHERE account_id = $1 AND folder = 'INBOX'`, [accountId]);

  beforeAll(async () => {
    vi.stubEnv('ENCRYPTION_KEY', 'a1'.repeat(32));
    admin = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(process.env.MAILFLOW_TEST_DATABASE_URL);
    url.pathname = `/${dbName}`;
    boundary.pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
    const { runMigrations } = await import('./migrations.js');
    await runMigrations();
    ({ forwardRuleMessage } = await import('./ruleForwarder.js'));
    ({ createAccountSmtpTransport } = await import('./smtpTransport.js'));

    USER = (await q(`INSERT INTO users (username, password_hash) VALUES ('u', 'x') RETURNING id`)).rows[0].id;
    ACCOUNT = (await q(`INSERT INTO email_accounts (user_id, name, email_address) VALUES ($1, 'A', 'a@example.com') RETURNING id`, [USER])).rows[0].id;
    OTHER_ACCOUNT = (await q(`INSERT INTO email_accounts (user_id, name, email_address) VALUES ($1, 'B', 'b@example.com') RETURNING id`, [USER])).rows[0].id;
    RULE = (await q(`INSERT INTO inbox_rules (user_id, actions) VALUES ($1, '[{"type":"forward","value":"me@elsewhere.example"}]') RETURNING id`, [USER])).rows[0].id;
    account = { id: ACCOUNT, user_id: USER, email_address: 'a@example.com', sender_name: 'A' };
  });
  afterAll(async () => {
    await boundary.pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin?.end();
  });
  beforeEach(async () => {
    await q('DELETE FROM inbox_rule_forwards');
    await q('DELETE FROM messages');
    sendMail = vi.fn(async () => ({ accepted: true }));
    createAccountSmtpTransport.mockResolvedValue({ account, transport: { sendMail } });
  });

  it('does not forward the same message again after the Inbox is renumbered', async () => {
    expect(await forward(await store())).toBe('sent');
    await renumber();
    expect(await forward(await store({ uid: 7 }))).toBe('duplicate');
    expect(sendMail).toHaveBeenCalledTimes(1);
    const rows = (await q('SELECT status, account_id, rfc_message_id, message_date, message_from, message_subject FROM inbox_rule_forwards')).rows;
    expect(rows).toEqual([{ status: 'sent', account_id: ACCOUNT, rfc_message_id: '<m1@example.com>', message_date: new Date(DATE), message_from: 'shop@example.com', message_subject: 'Invoice' }]);
  });

  it('still recognizes it with a date a fraction of a second off', async () => {
    expect(await forward(await store())).toBe('sent');
    await renumber();
    expect(await forward(await store({ date: '2026-12-20T10:00:00.900Z' }))).toBe('duplicate');
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('recognizes it after a migration that reset its arrival date, by sender and subject', async () => {
    expect(await forward(await store())).toBe('sent');
    await renumber();
    expect(await forward(await store({ uid: 7, date: '2027-01-05T08:00:00Z', from: 'Shop@Example.com' }))).toBe('duplicate');
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('forwards a different message that reuses the Message-ID', async () => {
    expect(await forward(await store())).toBe('sent');
    // Another day and another subject from the same sender.
    expect(await forward(await store({ uid: 2, date: '2026-12-21T09:00:00Z', subject: 'Invoice 2' }))).toBe('sent');
    // Another sender reusing it, even at the same moment with the same subject.
    expect(await forward(await store({ uid: 3, from: 'other@example.net' }))).toBe('sent');
    expect(sendMail).toHaveBeenCalledTimes(3);
  });

  it('keeps the old behavior for a message without a Message-ID', async () => {
    expect(await forward(await store({ messageId: null }))).toBe('sent');
    await renumber();
    expect(await forward(await store({ messageId: null, uid: 7 }))).toBe('sent');
    expect(sendMail).toHaveBeenCalledTimes(2);
  });

  it('keeps accounts apart', async () => {
    expect(await forward(await store())).toBe('sent');
    const other = { ...account, id: OTHER_ACCOUNT, email_address: 'b@example.com' };
    expect(await forward(await store({ accountId: OTHER_ACCOUNT }), other)).toBe('sent');
    expect(sendMail).toHaveBeenCalledTimes(2);
  });

  it('sends nothing while the earlier copy may have gone out but was not recorded', async () => {
    const first = await store();
    await q(`INSERT INTO inbox_rule_forwards (rule_id, message_id, account_id, rfc_message_id, message_date, message_from, message_subject)
             VALUES ($1, $2, $3, '<m1@example.com>', $4, 'shop@example.com', 'Invoice')`, [RULE, first, ACCOUNT, DATE]);
    await renumber();
    await expect(forward(await store({ uid: 7 }))).rejects.toThrow('Forward delivery pending');
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('still forwards the same row once, and retries after a failed delivery', async () => {
    const id = await store();
    sendMail.mockRejectedValueOnce(new Error('421 try later'));
    await expect(forward(id)).rejects.toThrow('Forward delivery failed');
    expect(await forward(id)).toBe('sent');
    expect(await forward(id)).toBe('duplicate');
    expect(sendMail).toHaveBeenCalledTimes(2);
  });

  it('the migration gives past forwards their identity while the message is still stored', async () => {
    const id = await store();
    await q(`INSERT INTO inbox_rule_forwards (rule_id, message_id, status, sent_at) VALUES ($1, $2, 'sent', now())`, [RULE, id]);
    const orphan = '99999999-9999-4999-8999-999999999999';
    await q(`INSERT INTO inbox_rule_forwards (rule_id, message_id, status, sent_at) VALUES ($1, $2, 'sent', now())`, [RULE, orphan]);
    await q(readFileSync(new URL('../../migrations/0088_inbox_rule_forwards_identity.sql', import.meta.url), 'utf8'));
    const rows = (await q('SELECT message_id, account_id, rfc_message_id, message_from, message_subject FROM inbox_rule_forwards ORDER BY rfc_message_id NULLS LAST')).rows;
    expect(rows).toEqual([
      { message_id: id, account_id: ACCOUNT, rfc_message_id: '<m1@example.com>', message_from: 'shop@example.com', message_subject: 'Invoice' },
      { message_id: orphan, account_id: null, rfc_message_id: null, message_from: null, message_subject: null },
    ]);
    await renumber();
    expect(await forward(await store({ uid: 7 }))).toBe('duplicate');
    expect(sendMail).not.toHaveBeenCalled();
  });
});
