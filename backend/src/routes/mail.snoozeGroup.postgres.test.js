// #923: snoozing a conversation the list grouped by subject (a follow-up with no In-Reply-To or
// References) takes every message the reader saw, and changing or ending that snooze moves the
// same messages again, while a lookalike snoozed on its own keeps its own time (#271). Runs the
// route's SQL against PostgreSQL, on connection-local temporary tables in an explicitly supplied
// database; IMAP is stubbed.
import 'express-async-errors';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req, _res, next) => { req.session = { userId: '11111111-1111-4111-8111-111111111111' }; next(); },
}));
const imapManager = vi.hoisted(() => ({
  ensureFolder: vi.fn(), bulkMoveMessages: vi.fn(), _guardMoveUid: vi.fn(), _unguardMoveUid: vi.fn(),
  syncFolderOnDemand: vi.fn(), broadcast: vi.fn(), scheduleCountRefresh: vi.fn(), pluginFacade: {},
  snoozedRows: vi.fn(), wakeSnoozed: vi.fn(), isWakingSnooze: vi.fn(() => false),
}));
vi.mock('../index.js', () => ({ imapManager }));

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER_USER = '22222222-2222-4222-8222-222222222222';

import express from 'express';
import mailRoutes from './mail.js';
import { query } from '../services/db.js';

describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('grouped snooze (#923) on PostgreSQL', () => {
  let database, server, base;
  const ACCT = '33333333-3333-4333-8333-333333333333';
  const OTHER_ACCT = '44444444-4444-4444-8444-444444444444';
  let nextId = 1;
  const id = () => `00000000-0000-4000-8000-${String(nextId++).padStart(12, '0')}`;
  let nextUid = 100;

  beforeAll(async () => {
    database = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await database.connect();
    await database.query(`
      CREATE TEMP TABLE email_accounts (id uuid PRIMARY KEY, user_id uuid, enabled boolean DEFAULT true,
        folder_mappings jsonb DEFAULT '{}');
      CREATE TEMP TABLE folders (account_id uuid, path text, total_count integer DEFAULT 0,
        unread_count integer DEFAULT 0);
      CREATE TEMP TABLE messages (id uuid PRIMARY KEY, account_id uuid, folder text, uid bigint,
        message_id text, in_reply_to text, thread_references text, thread_id text, subject text,
        date timestamptz DEFAULT now(), is_read boolean DEFAULT true, is_deleted boolean DEFAULT false);
      CREATE TEMP TABLE snoozed_messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid,
        account_id uuid, message_id_header text NOT NULL, original_folder text NOT NULL,
        snooze_until timestamptz NOT NULL, snoozed_folder text NOT NULL DEFAULT 'Snoozed',
        created_at timestamptz DEFAULT now(), snooze_group uuid)`);
    query.mockImplementation((sql, values) => database.query(sql, values));
    // snoozedRows and wakeSnoozed as imapManager runs them, on the same tables.
    imapManager.snoozedRows.mockImplementation(async (where, params) => (await database.query(`
      SELECT sm.id AS snooze_id, sm.user_id, sm.account_id,
             sm.message_id_header, sm.original_folder, sm.snoozed_folder, m.uid, m.is_read
        FROM snoozed_messages sm
        JOIN messages m ON m.account_id = sm.account_id AND m.message_id = sm.message_id_header
                       AND m.folder = sm.snoozed_folder AND m.is_deleted = false
       WHERE ${where}`, params)).rows);
    imapManager.wakeSnoozed.mockImplementation(async (row) => {
      await database.query('UPDATE messages SET folder = $1 WHERE account_id = $2 AND message_id = $3 AND folder = $4',
        [row.original_folder, row.account_id, row.message_id_header, row.snoozed_folder]);
      await database.query('DELETE FROM snoozed_messages WHERE id = $1', [row.snooze_id]);
      return true;
    });
    imapManager.ensureFolder.mockResolvedValue({ path: 'Snoozed' });
    imapManager.bulkMoveMessages.mockImplementation(async (_account, uids) => ({
      uidMap: new Map(uids.map(uid => [Number(uid), nextUid++])), succeeded: uids, failed: [],
    }));
    await new Promise(resolve => { server = express().use(express.json()).use('/api/mail', mailRoutes).listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await new Promise(resolve => server?.close(resolve));
    await database?.end();
  });

  beforeEach(async () => {
    await database.query('TRUNCATE email_accounts, folders, messages, snoozed_messages');
    await database.query(`INSERT INTO email_accounts (id, user_id) VALUES ($1, $2), ($3, $4)`, [ACCT, USER, OTHER_ACCT, OTHER_USER]);
    await database.query(`INSERT INTO folders (account_id, path) VALUES ($1, 'INBOX'), ($1, 'Snoozed'), ($1, 'Work')`, [ACCT]);
  });

  const insert = async (fields) => {
    const row = { id: id(), account_id: ACCT, folder: 'INBOX', uid: nextUid++, thread_id: 'workshop', in_reply_to: null, thread_references: null, ...fields };
    await database.query(
      `INSERT INTO messages (id, account_id, folder, uid, message_id, in_reply_to, thread_references, thread_id, subject)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [row.id, row.account_id, row.folder, row.uid, row.message_id, row.in_reply_to, row.thread_references, row.thread_id, row.subject ?? 'Workshop planning']);
    return row;
  };
  const call = (method, msgId, path, body) => fetch(`${base}/api/mail/messages/${msgId}/${path}`, {
    method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  const inDays = (d) => new Date(Date.now() + d * 86_400_000).toISOString();
  const folderOf = async (row) => (await database.query('SELECT folder FROM messages WHERE id = $1', [row.id])).rows[0].folder;
  const records = async () => (await database.query(
    'SELECT message_id_header, snooze_group, snooze_until FROM snoozed_messages ORDER BY message_id_header')).rows;

  it('snoozes a subject-grouped follow-up named in `with`, as one group', async () => {
    const original = await insert({ message_id: '<orig@x>' });
    const followUp = await insert({ message_id: '<follow@x>', subject: 'Re: Workshop planning' });
    const until = inDays(1);

    const res = await call('POST', followUp.id, 'snooze', { until, with: [original.id] });
    expect(res.status).toBe(200);
    expect(await folderOf(original)).toBe('Snoozed');
    expect(await folderOf(followUp)).toBe('Snoozed');
    const recs = await records();
    expect(recs.map(r => r.message_id_header)).toEqual(['<follow@x>', '<orig@x>']);
    expect(recs[0].snooze_group).toBeTruthy();
    expect(recs[1].snooze_group).toBe(recs[0].snooze_group);
  });

  it('without `with`, still takes only the reply chain (#271)', async () => {
    const original = await insert({ message_id: '<orig@x>' });
    const followUp = await insert({ message_id: '<follow@x>' });
    expect((await call('POST', followUp.id, 'snooze', { until: inDays(1) })).status).toBe(200);
    expect(await folderOf(followUp)).toBe('Snoozed');
    expect(await folderOf(original)).toBe('INBOX');
  });

  it('changes and ends the snooze for exactly the group, not a lookalike snoozed alone', async () => {
    const original = await insert({ message_id: '<orig@x>' });
    const followUp = await insert({ message_id: '<follow@x>' });
    const lookalike = await insert({ message_id: '<alone@x>' });
    const same = inDays(1);
    expect((await call('POST', lookalike.id, 'snooze', { until: same })).status).toBe(200);
    expect((await call('POST', followUp.id, 'snooze', { until: same, with: [original.id] })).status).toBe(200);

    // Change from the older message: both of its group move, the lookalike keeps its time.
    const later = inDays(3);
    expect((await call('PATCH', original.id, 'snooze', { until: later })).status).toBe(200);
    const byId = Object.fromEntries((await records()).map(r => [r.message_id_header, r.snooze_until.toISOString()]));
    expect(byId['<orig@x>']).toBe(later);
    expect(byId['<follow@x>']).toBe(later);
    expect(byId['<alone@x>']).toBe(same);

    // Bring the group back: both return, the lookalike stays snoozed.
    const res = await call('POST', followUp.id, 'unsnooze');
    expect(res.status).toBe(200);
    expect((await res.json()).restored).toBe(2);
    expect(await folderOf(original)).toBe('INBOX');
    expect(await folderOf(followUp)).toBe('INBOX');
    expect(await folderOf(lookalike)).toBe('Snoozed');
  });

  it('a record from before #923 (no group) still goes by its reply chain', async () => {
    const root = await insert({ message_id: '<root@x>', folder: 'Snoozed' });
    const reply = await insert({ message_id: '<reply@x>', folder: 'Snoozed', in_reply_to: '<root@x>', thread_references: '<root@x>' });
    const unrelated = await insert({ message_id: '<other@x>', folder: 'Snoozed' });
    const until = inDays(1);
    for (const r of [root, reply, unrelated]) {
      await database.query(
        `INSERT INTO snoozed_messages (user_id, account_id, message_id_header, original_folder, snooze_until, snoozed_folder)
         VALUES ($1, $2, $3, 'INBOX', $4, 'Snoozed')`, [USER, ACCT, r.message_id, until]);
    }
    const res = await call('POST', root.id, 'unsnooze');
    expect((await res.json()).restored).toBe(2);
    expect(await folderOf(root)).toBe('INBOX');
    expect(await folderOf(reply)).toBe('INBOX');
    expect(await folderOf(unrelated)).toBe('Snoozed');
  });

  it('leaves out named messages of another folder, another account, another user, or already snoozed', async () => {
    const target = await insert({ message_id: '<t@x>' });
    const elsewhere = await insert({ message_id: '<work@x>', folder: 'Work' });
    const foreign = await insert({ message_id: '<foreign@x>', account_id: OTHER_ACCT });
    const noMid = await insert({ message_id: null });
    const snoozed = await insert({ message_id: '<s@x>' });
    expect((await call('POST', snoozed.id, 'snooze', { until: inDays(2) })).status).toBe(200);

    const res = await call('POST', target.id, 'snooze', { until: inDays(1), with: [elsewhere.id, foreign.id, noMid.id, snoozed.id] });
    expect(res.status).toBe(200);
    expect(await folderOf(target)).toBe('Snoozed');
    expect(await folderOf(elsewhere)).toBe('Work');
    expect(await folderOf(foreign)).toBe('INBOX');
    expect(await folderOf(noMid)).toBe('INBOX');
    const groups = (await database.query(
      `SELECT message_id_header, snooze_until FROM snoozed_messages WHERE message_id_header = '<s@x>'`)).rows;
    expect(groups).toHaveLength(1); // the earlier snooze, untouched
    expect(groups[0].snooze_until.getTime()).toBeGreaterThan(Date.now() + 1.5 * 86_400_000);
  });

  // A row of hundreds of same-subject notifications: one MOVE per message outlasted proxy timeouts,
  // so the snooze moves in batches, and Unsnooze answers once the first ones are back.
  it('snoozes 501 messages in two MOVEs and brings them back, the first 25 before it answers', async () => {
    const target = await insert({ message_id: '<n-target@x>', subject: 'Daily report' });
    const others = [];
    for (let i = 0; i < 500; i++) others.push(await insert({ message_id: `<n${i}@x>`, subject: 'Daily report', thread_id: 'daily' }));
    imapManager.bulkMoveMessages.mockClear();

    const res = await call('POST', target.id, 'snooze', { until: inDays(1), with: others.map(o => o.id) });
    expect(res.status).toBe(200);
    expect(imapManager.bulkMoveMessages.mock.calls.map(([, uids, from, to]) => [uids.length, from, to]))
      .toEqual([[500, 'INBOX', 'Snoozed'], [1, 'INBOX', 'Snoozed']]);
    expect(String(imapManager.bulkMoveMessages.mock.calls[0][1][0])).toBe(String(target.uid));
    const inSnoozed = async () => Number((await database.query(
      "SELECT count(*) FROM messages WHERE folder = 'Snoozed'")).rows[0].count);
    expect(await inSnoozed()).toBe(501);
    expect(new Set((await records()).map(r => r.snooze_group)).size).toBe(1);

    imapManager.wakeSnoozed.mockClear();
    const back = await call('POST', others[200].id, 'unsnooze');
    expect(back.status).toBe(200);
    expect(await back.json()).toEqual({ ok: true, restored: 25, pending: 476 });
    // The message clicked comes back first.
    expect(imapManager.wakeSnoozed.mock.calls[0][0].message_id_header).toBe('<n200@x>');
    for (let i = 0; i < 100 && await inSnoozed(); i++) await new Promise(r => setTimeout(r, 50));
    expect(await inSnoozed()).toBe(0);
    expect(await records()).toEqual([]);
  });

  it('refuses a `with` that is not a list of message ids', async () => {
    const target = await insert({ message_id: '<t@x>' });
    for (const bad of ['x', ['not-a-uuid'], Array.from({ length: 501 }, id)]) {
      const res = await call('POST', target.id, 'snooze', { until: inDays(1), with: bad });
      expect(res.status).toBe(400);
    }
    expect(await folderOf(target)).toBe('INBOX');
  });
});
