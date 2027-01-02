import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

vi.mock('./db.js', () => ({ query: vi.fn() }));
import { query } from './db.js';
import { listMessages } from './messageService.js';

// Sent, Drafts and Archive across All Inboxes' accounts (#856): each account's own folder for the
// role, found by its folder mapping or the server's special-use flag, listed together and counted
// from those folders. Checked against PostgreSQL, since the pairs are matched in SQL. Uses only
// connection-local temporary tables in an explicitly supplied database.
describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('Sent, Drafts and Archive across accounts PostgreSQL', () => {
  let database;
  const flagged = '55555555-5555-4555-8555-555555555555';
  const mapped = '66666666-6666-4666-8666-666666666666';
  const excluded = '77777777-7777-4777-8777-777777777777';
  let nextId = 1;
  let minute = 0;
  const id = () => `00000000-0000-4000-8000-${String(nextId++).padStart(12, '0')}`;

  beforeAll(async () => {
    database = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await database.connect();
    await database.query(`
      CREATE TEMP TABLE email_accounts (id uuid, user_id text, enabled boolean,
        include_in_unified_inbox boolean, name text, email_address text, color text,
        folder_mappings jsonb);
      CREATE TEMP TABLE folders (account_id uuid, path text, name text, delimiter text,
        special_use text, no_select boolean DEFAULT false,
        total_count integer DEFAULT 0, unread_count integer DEFAULT 0);
      CREATE TEMP TABLE messages (bimi_logo text, id uuid PRIMARY KEY, account_id uuid, folder text,
        uid bigint, message_id text, in_reply_to text, thread_references text,
        thread_id text, thread_key text, date timestamptz, is_deleted boolean DEFAULT false,
        subject text, from_name text, from_email text, to_addresses jsonb, cc_addresses jsonb,
        reply_to jsonb, snippet text, is_read boolean DEFAULT false, is_starred boolean DEFAULT false,
        has_attachments boolean DEFAULT false, category text, list_unsubscribe text,
        list_unsubscribe_post text, delivery_addresses jsonb, spam_verdict text,
        spam_user_override text, spam_score_ml real, flags jsonb, unsubscribed_at timestamptz);
      CREATE TEMP TABLE contacts (id uuid, user_id text, primary_email text, photo_data text)`);
    query.mockImplementation((sql, values) => database.query(sql, values));
  });
  afterAll(async () => {
    await database?.end();
  });
  beforeEach(async () => {
    minute = 0;
    await database.query('TRUNCATE messages, folders, email_accounts, contacts');
    await database.query(
      `INSERT INTO email_accounts VALUES
        ($1,'owner',true,true,'Flagged','flagged@example.com','#111111',NULL),
        ($2,'owner',true,true,'Mapped','mapped@example.com','#222222',
          '{"sent":"Sent Items","drafts":"Brouillons"}'),
        ($3,'owner',true,false,'Excluded','excluded@example.com','#333333',NULL)`,
      [flagged, mapped, excluded],
    );
    // The flagged account's roles come from special-use flags. The mapped one's Sent and Drafts
    // from its mapping (it also has a \Sent it does not use), and its archive is Gmail's All Mail.
    await folder(flagged, 'INBOX', null, 1, 0);
    await folder(flagged, 'Sent', '\\Sent', 2, 0);
    await folder(flagged, 'Drafts', '\\Drafts', 1, 0);
    await folder(flagged, 'Archive', '\\Archive', 1, 1);
    await folder(mapped, 'INBOX', null, 1, 1);
    await folder(mapped, 'Sent Items', null, 1, 0);
    await folder(mapped, 'Sent', '\\Sent', 1, 0);
    await folder(mapped, 'Brouillons', null, 1, 0);
    await folder(mapped, '[Gmail]/All Mail', '\\All', 1, 0);
    await folder(excluded, 'Sent', '\\Sent', 1, 0);

    await message(flagged, 'INBOX', '<in-f@x>');
    await message(flagged, 'Sent', '<sent-f1@x>');
    await message(mapped, 'Sent Items', '<sent-m@x>');
    await message(flagged, 'Sent', '<sent-f2@x>');
    await message(mapped, 'Sent', '<unused-sent@x>');
    await message(excluded, 'Sent', '<sent-excluded@x>');
    await message(flagged, 'Drafts', '<draft-f@x>');
    await message(mapped, 'Brouillons', '<draft-m@x>');
    await message(flagged, 'Archive', '<arch-f@x>', false);
    await message(mapped, '[Gmail]/All Mail', '<allmail@x>');
  });

  const folder = (account, path, specialUse, total, unread) => database.query(
    `INSERT INTO folders(account_id,path,name,delimiter,special_use,total_count,unread_count)
     VALUES ($1,$2,$2,'/',$3,$4,$5)`,
    [account, path, specialUse, total, unread],
  );
  // Each message a minute after the one before, so the newest-first order is known.
  const message = (account, path, messageId, isRead = true) => database.query(
    `INSERT INTO messages(id,account_id,folder,message_id,thread_id,thread_key,date,subject,is_read)
     VALUES ($1,$2,$3,$4,$4,$4,'2026-12-01T10:00Z'::timestamptz + make_interval(mins => $5),$4,$6)`,
    [id(), account, path, messageId, minute++, isRead],
  );

  it("lists every All Inboxes account's own Sent, newest first, and counts them", async () => {
    const { messages, total, roleFolders } = await listMessages({ userId: 'owner', folder: 'role:sent' });

    expect(messages.map(m => m.message_id)).toEqual(['<sent-f2@x>', '<sent-m@x>', '<sent-f1@x>']);
    expect(total).toBe(3);
    expect(roleFolders).toEqual([
      { accountId: flagged, path: 'Sent' },
      { accountId: mapped, path: 'Sent Items' },
    ]);
  });

  it('lists Drafts from the folder each account saves drafts to', async () => {
    const { messages, roleFolders } = await listMessages({ userId: 'owner', folder: 'role:drafts' });

    expect(messages.map(m => m.message_id)).toEqual(['<draft-m@x>', '<draft-f@x>']);
    expect(roleFolders.map(f => f.path)).toEqual(['Drafts', 'Brouillons']);
  });

  it("leaves out an account that archives into Gmail's All Mail, which is not listed", async () => {
    const { messages, total, roleFolders } = await listMessages({ userId: 'owner', folder: 'role:archive' });

    expect(messages.map(m => m.message_id)).toEqual(['<arch-f@x>']);
    expect(total).toBe(1);
    expect(roleFolders).toEqual([{ accountId: flagged, path: 'Archive' }]);
  });

  it('counts unread only from the folders when the view is unread only', async () => {
    const { messages, total } = await listMessages({ userId: 'owner', folder: 'role:archive', unreadOnly: 'true' });

    expect(messages.map(m => m.message_id)).toEqual(['<arch-f@x>']);
    expect(total).toBe(1);
  });

  it('groups the view into conversations when the list is threaded', async () => {
    const { messages, total, threaded } = await listMessages({ userId: 'owner', folder: 'role:sent', threaded: 'true' });

    expect(threaded).toBe(true);
    expect(messages.map(m => m.message_id)).toEqual(['<sent-f2@x>', '<sent-m@x>', '<sent-f1@x>']);
    expect(total).toBe(3);
  });

  it("with an account named, the name is a folder path like any other, not the view", async () => {
    const { messages, roleFolders } = await listMessages({ userId: 'owner', accountId: flagged, folder: 'role:sent' });

    expect(messages).toEqual([]);
    expect(roleFolders).toBeUndefined();
  });

  it('is empty when no account in All Inboxes has the folder', async () => {
    await database.query("DELETE FROM folders WHERE special_use = '\\Archive'");
    const { messages, total } = await listMessages({ userId: 'owner', folder: 'role:archive' });

    expect(messages).toEqual([]);
    expect(total).toBe(0);
  });
});
