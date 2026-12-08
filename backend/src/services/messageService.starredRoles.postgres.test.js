import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

vi.mock('./db.js', () => ({ query: vi.fn() }));
import { query } from './db.js';
import { listMessages } from './messageService.js';

// The Starred view hides only each account's chosen Trash and Spam folder, the one the sidebar
// shows as Trash or Spam. Any other folder, whatever its name, is a label whose starred mail shows.
describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('Starred canonical Trash and Spam PostgreSQL', () => {
  let database;
  const a = '33333333-3333-4333-8333-333333333333';
  const b = '44444444-4444-4444-8444-444444444444';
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
        spam_user_override text, spam_score_ml real, flags jsonb, unsubscribed_at timestamptz, bimi_domain text, bimi_authserv_id text,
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
      ($2,'owner',true,true,'B','b@example.com','#222',NULL)`, [a, b]);
  });

  const folder = (account, path, special = null, noSelect = false) => database.query(
    "INSERT INTO folders(account_id,path,name,delimiter,special_use,no_select) VALUES ($1,$2,$2,'/',$3,$4)",
    [account, path, special, noSelect],
  );
  // One starred message per folder, its Message-ID named for the account and folder.
  const star = (account, path) => database.query(
    `INSERT INTO messages(id,account_id,folder,message_id,thread_key,date,subject,is_starred)
     VALUES ($1,$2,$3,$4,$4,'2026-10-10T10:00Z','s',true)`,
    [id(), account, path, `<${account === a ? 'a' : 'b'}:${path}@x>`],
  );
  const shown = async (opts = {}) => (await listMessages({ userId: 'owner', starred: 'true', limit: 500, ...opts }))
    .messages.map(m => `${m.account_id === a ? 'a' : 'b'}:${m.folder}`).sort();

  it('lists starred mail in ordinary labels that merely match a role name', async () => {
    for (const [path, special] of [['INBOX'], ['Receipts'], ['Junk Drawer'], ['Bulk orders'], ['Junk', '\\Junk'], ['Trash', '\\Trash']]) {
      await folder(a, path, special);
      await star(a, path);
    }
    // The flagged folders are the account's Spam and Trash; the name rule is only a fallback.
    expect(await shown()).toEqual(['a:Bulk orders', 'a:INBOX', 'a:Junk Drawer', 'a:Receipts']);
    const pages = [];
    for (const offset of [0, 2, 4]) pages.push(await listMessages({ userId: 'owner', starred: 'true', limit: 2, offset }));
    expect(pages.map(p => p.total)).toEqual([4, 4, 4]);
    expect(pages.flatMap(p => p.messages)).toHaveLength(4);
  });

  it('chooses the mapping, then a flagged folder, then the name rule, once per account', async () => {
    await database.query("UPDATE email_accounts SET folder_mappings = '{\"spam\":\"Bulk\",\"trash\":\"Bin\"}' WHERE id = $1", [a]);
    // a: a usable spam mapping wins; the trash mapping points at no-select Bin, so the
    // name-matched "Trash" wins and Bin remains an ordinary label.
    for (const [path, special, noSelect] of [['Bulk'], ['Junk', '\\Junk'], ['Bin', '\\Trash', true], ['Trash']]) {
      await folder(a, path, special, noSelect);
      await star(a, path);
    }
    // b: no mapping, so its flagged Junk wins and "Bulk" is a label, where a's mapping hid it.
    for (const [path, special] of [['Bulk'], ['Junk', '\\Junk']]) {
      await folder(b, path, special);
      await star(b, path);
    }
    expect(await shown()).toEqual(['a:Bin', 'a:Junk', 'b:Bulk']);
    expect(await shown({ accountId: b })).toEqual(['b:Bulk']);
  });

  it('falls back to the name rule only without a selectable flagged folder, first path winning', async () => {
    // a: the flagged Junk cannot be selected, so the name rule picks "Junk Mail" ("Junk Mail" < "Spam").
    await folder(a, 'Junk', '\\Junk', true);
    for (const path of ['Spam', 'Junk Mail']) await folder(a, path);
    for (const path of ['Spam', 'Junk Mail']) await star(a, path);
    expect(await shown()).toEqual(['a:Spam']);
  });

  it('costs the same queries however much starred mail there is', async () => {
    await folder(a, 'INBOX');
    await folder(a, 'Junk', '\\Junk');
    const calls = async () => {
      query.mockClear();
      await listMessages({ userId: 'owner', starred: 'true', limit: 500 });
      return query.mock.calls.length;
    };
    await star(a, 'INBOX');
    const few = await calls();
    for (let i = 0; i < 25; i++) {
      await database.query(
        `INSERT INTO messages(id,account_id,folder,message_id,thread_key,date,subject,is_starred)
         VALUES ($1,$2,$3,$4,$4,'2026-10-10T10:00Z','s',true)`,
        [id(), a, i % 2 ? 'INBOX' : 'Junk', `<bulk-${i}@x>`],
      );
    }
    expect(await calls()).toBe(few);
  });
});
