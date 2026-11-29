import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

vi.mock('./db.js', () => ({ query: vi.fn() }));
import { query } from './db.js';
import { listMessages } from './messageService.js';
import { fanOutStarToSiblings } from '../utils/mailUtils.js';

// Exercise the actual selection and count SQL against connection-local synthetic tables.
describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('aggregate targets PostgreSQL', () => {
  let database;
  const plain = '33333333-3333-4333-8333-333333333333';
  const prefixed = '44444444-4444-4444-8444-444444444444';
  let nextId = 1;
  const id = () => `00000000-0000-4000-8000-${String(nextId++).padStart(12, '0')}`;

  beforeAll(async () => {
    database = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await database.connect();
    await database.query(`
      CREATE TEMP TABLE email_accounts (id uuid, user_id text, enabled boolean,
        include_in_unified_inbox boolean, name text, email_address text, color text,
        folder_mappings jsonb);
      CREATE TEMP TABLE folders (account_id uuid, path text, name text, delimiter text,
        special_use text, no_select boolean DEFAULT false, total_count integer DEFAULT 0, unread_count integer DEFAULT 0);
      CREATE TEMP TABLE messages (id uuid PRIMARY KEY, account_id uuid, folder text,
        uid bigint, message_id text, in_reply_to text, thread_references text,
        thread_id text, thread_key text, date timestamptz, is_deleted boolean DEFAULT false,
        subject text, from_name text, from_email text, to_addresses jsonb, cc_addresses jsonb,
        reply_to jsonb, snippet text, is_read boolean DEFAULT false, is_starred boolean DEFAULT false,
        has_attachments boolean DEFAULT false, category text, list_unsubscribe text,
        list_unsubscribe_post text, delivery_addresses jsonb, spam_verdict text,
        spam_user_override text, spam_score_ml real, flags jsonb, unsubscribed_at timestamptz,
        star_changed_at timestamptz);
      CREATE TEMP TABLE contacts (id uuid, user_id text, primary_email text, photo_data text);
      CREATE TEMP TABLE snoozed_messages (account_id uuid, message_id_header text,
        original_folder text, snoozed_folder text, snooze_until timestamptz)`);
    query.mockImplementation((sql, values) => database.query(sql, values));
  });
  afterAll(async () => {
    await database?.end();
  });
  beforeEach(async () => {
    await database.query('TRUNCATE messages, folders, email_accounts, contacts, snoozed_messages');
    await database.query(`INSERT INTO email_accounts VALUES
      ($1,'owner',true,true,'A','a@example.com','#111',NULL),
      ($2,'owner',true,true,'B','b@example.com','#222',NULL),
      ($3,'owner',true,false,'Excluded','c@example.com','#333',NULL),
      ($4,'owner',false,true,'Disabled','d@example.com','#444',NULL),
      ($5,'other',true,true,'Foreign','e@example.com','#555',NULL)`, [plain, prefixed, excluded, disabled, foreign]);
  });
  const excluded = '55555555-5555-4555-8555-555555555555';
  const disabled = '66666666-6666-4666-8666-666666666666';
  const foreign = '77777777-7777-4777-8777-777777777777';
  const insert = (account, folder, mid, starred = false) => database.query(
    `INSERT INTO messages(id,account_id,folder,message_id,thread_key,date,subject,is_starred)
     VALUES ($1,$2,$3,$4,'same-thread','2026-10-10T10:00Z',$5,$6)`,
    [id(), account, folder, mid, mid ?? 'without id', starred],
  );
  const folder = (account, path, special = null, noSelect = false) => database.query(
    "INSERT INTO folders(account_id,path,name,delimiter,special_use,no_select) VALUES ($1,$2,$2,'/',$3,$4)",
    [account, path, special, noSelect],
  );

  it('lists scoped targets as flat rows with row totals and stable paging', async () => {
    for (const [account, path] of [[plain, 'Sent'], [prefixed, 'INBOX.Sent'], [excluded, 'Sent'], [disabled, 'Sent'], [foreign, 'Sent']]) {
      await insert(account, path, `<${account}@x>`);
    }
    await insert(plain, 'INBOX', '<inbox@x>');
    const targets = [[plain, 'Sent'], [prefixed, 'INBOX.Sent'], [excluded, 'Sent'], [disabled, 'Sent'], [foreign, 'Sent']];
    const first = await listMessages({ userId: 'owner', targets, threaded: 'true', limit: 1 });
    const second = await listMessages({ userId: 'owner', targets, threaded: 'true', limit: 1, offset: 1 });
    expect(first.total).toBe(2);
    expect(second.total).toBe(2);
    expect(first.threaded).toBeUndefined();
    expect(first.messages[0].thread_id).toBe('same-thread');
    expect([...first.messages, ...second.messages].map(m => [m.account_id, m.folder])).toEqual([[plain, 'Sent'], [prefixed, 'INBOX.Sent']]);
    expect(await listMessages({ userId: 'owner', targets: [] })).toEqual({ messages: [], total: 0 });
    for (const accountId of [foreign, disabled]) {
      expect(await listMessages({ userId: 'owner', accountId, targets })).toEqual({ messages: [], total: 0 });
    }
  });

  it('lists literal legacy token-shaped folder paths as native folders', async () => {
    for (const path of ['__starred__', '__role:sent__']) {
      await folder(plain, path);
      await insert(plain, path, `<${path}@example.test>`);
      const result = await listMessages({ userId: 'owner', accountId: plain, folder: path });
      expect(result.messages.map(m => m.folder)).toEqual([path]);
    }
  });

  it('deduplicates eligible starred copies before paging and respects mapped and detected roles', async () => {
    await database.query("UPDATE email_accounts SET folder_mappings = '{\"trash\":\"Bin\",\"spam\":\"Bulk\"}' WHERE id = $1", [plain]);
    for (const path of ['INBOX', 'Archive', 'Bin', 'Bulk', 'Trash', 'Spam']) await folder(plain, path);
    await folder(prefixed, 'Junk', '\\Junk');
    await folder(prefixed, 'Deleted', '\\Trash');
    await insert(plain, 'Archive', '<copy@x>', true);
    await insert(plain, 'INBOX', '<copy@x>', true);
    await insert(plain, 'Bin', '<bin@x>', true);
    await insert(plain, 'Bulk', '<bulk@x>', true);
    await insert(plain, 'Trash', '<ordinary@x>', true);
    await insert(prefixed, 'Junk', '<junk@x>', true);
    await insert(prefixed, 'Deleted', '<deleted@x>', true);
    await insert(prefixed, 'INBOX', '<copy@x>', true);
    await insert(plain, 'Archive', null, true);
    await insert(plain, 'Archive', null, true);
    await insert(excluded, 'INBOX', '<excluded@x>', true);
    const opts = { userId: 'owner', starred: 'true', threaded: 'true', limit: 2 };
    const pages = [];
    for (const offset of [0, 2, 4]) pages.push(await listMessages({ ...opts, offset }));
    expect(pages.map(p => p.total)).toEqual([5, 5, 5]);
    const rows = pages.flatMap(p => p.messages);
    expect(rows).toHaveLength(5);
    expect(rows.filter(m => m.message_id === '<copy@x>').map(m => [m.account_id, m.folder])).toEqual([[plain, 'INBOX'], [prefixed, 'INBOX']]);
    expect(rows.filter(m => m.message_id === null)).toHaveLength(2);
    expect(rows.some(m => m.message_id === '<ordinary@x>')).toBe(true);
    await fanOutStarToSiblings(plain, '<copy@x>', false);
    expect((await listMessages(opts)).total).toBe(4);
    await fanOutStarToSiblings(plain, '<copy@x>', true);
    expect((await listMessages(opts)).total).toBe(5);
    expect((await listMessages({ ...opts, accountId: excluded })).messages.map(m => m.message_id)).toEqual(['<excluded@x>']);
    for (const accountId of [foreign, disabled]) {
      expect(await listMessages({ ...opts, accountId })).toEqual({ messages: [], total: 0 });
    }
  });

  it('lists a synthetic 10,000-message Starred mailbox', async () => {
    const start = performance.now();
    await database.query(`INSERT INTO messages(id, account_id, folder, message_id, thread_key, date, subject, is_starred)
      SELECT ('10000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, $1, 'INBOX',
        '<' || n || '@example.test>', 'thread-' || n, now(), 'Synthetic', true
      FROM generate_series(1, 10000) n`, [plain]);
    const result = await listMessages({ userId: 'owner', starred: true, limit: 50 });
    expect(result.total).toBe(10000);
    expect(result.messages).toHaveLength(50);
    console.info(`Synthetic Starred insert and list: ${Math.round(performance.now() - start)} ms`);
  });

  it('falls back to detected roles when mappings are not selectable', async () => {
    await database.query("UPDATE email_accounts SET folder_mappings = '{\"trash\":\"Bin\",\"spam\":\"Bulk\"}' WHERE id = $1", [plain]);
    await folder(plain, 'Bin', null, true);
    await folder(plain, 'Bulk', null, true);
    await folder(plain, 'Trash');
    await folder(plain, 'Junk');
    await insert(plain, 'Trash', '<trash@x>', true);
    await insert(plain, 'Junk', '<junk@x>', true);
    await insert(plain, 'INBOX', '<safe@x>', true);
    const result = await listMessages({ userId: 'owner', starred: 'true' });
    expect(result.messages.map(m => m.message_id)).toEqual(['<safe@x>']);
    expect(result.total).toBe(1);
  });

  it('finds only the selected account snoozes at their recorded namespaced path', async () => {
    await insert(prefixed, 'INBOX.Snoozed', '<snoozed@x>');
    await insert(prefixed, 'INBOX.Snoozed', '<filed@x>');
    await insert(plain, 'INBOX.Snoozed', '<other@x>');
    await database.query(`INSERT INTO snoozed_messages VALUES ($1,'<snoozed@x>','INBOX','INBOX.Snoozed','2026-10-20')`, [prefixed]);
    const result = await listMessages({ userId: 'owner', accountId: prefixed, folder: 'Snoozed' });
    expect(result.total).toBe(1);
    expect(result.messages.map(m => [m.message_id, m.folder, m.snoozed_folder])).toEqual([['<snoozed@x>', 'INBOX.Snoozed', 'INBOX.Snoozed']]);
  });
});
