import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

vi.mock('./db.js', () => ({ query: vi.fn() }));
import { query } from './db.js';
import { inboxUnreadTotal, stillNewMessages, MAX_RECONCILE_MESSAGES } from './notificationReconcile.js';

// #865: a push notification comes down once its messages were read, archived, moved or deleted.
// Which of them are still new is matched in SQL, so this runs against PostgreSQL, using only
// connection-local temporary tables in an explicitly supplied database.
describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('still-new messages PostgreSQL', () => {
  let database;
  const mine = '11111111-1111-4111-8111-111111111111';
  const disabled = '22222222-2222-4222-8222-222222222222';
  const theirs = '33333333-3333-4333-8333-333333333333';
  let nextId = 1;
  const id = () => `00000000-0000-4000-8000-${String(nextId++).padStart(12, '0')}`;
  const message = async (account, folder, { read = false, deleted = false, subject = 'Hi' } = {}) => {
    const messageId = id();
    await database.query(
      `INSERT INTO messages (id, account_id, folder, is_read, is_deleted, subject, from_name, from_email)
       VALUES ($1, $2, $3, $4, $5, $6, 'Ann', 'ann@example.com')`,
      [messageId, account, folder, read, deleted, subject],
    );
    return messageId;
  };

  beforeAll(async () => {
    database = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await database.connect();
    await database.query(`
      CREATE TEMP TABLE email_accounts (id uuid, user_id text, enabled boolean);
      CREATE TEMP TABLE messages (id uuid PRIMARY KEY, account_id uuid, folder text,
        is_read boolean DEFAULT false, is_deleted boolean DEFAULT false,
        subject text, from_name text, from_email text)`);
    query.mockImplementation((sql, values) => database.query(sql, values));
  });
  afterAll(async () => { await database?.end(); });
  beforeEach(async () => {
    await database.query('TRUNCATE messages, email_accounts');
    await database.query(
      `INSERT INTO email_accounts VALUES ($1, 'owner', true), ($2, 'owner', false), ($3, 'other', true)`,
      [mine, disabled, theirs],
    );
  });

  it('keeps the unread ones still where they arrived, in the order asked, with what the card shows', async () => {
    const waiting = await message(mine, 'INBOX', { subject: 'Invoice' });
    const filed = await message(mine, 'Receipts', { subject: 'Filed by a Notify me rule' });
    const read = await message(mine, 'INBOX', { read: true });
    const archived = await message(mine, 'Archive');
    const deleted = await message(mine, 'INBOX', { deleted: true });
    const left = await stillNewMessages('owner', [
      { id: filed, folder: 'Receipts' },
      { id: read, folder: 'INBOX' },
      // Archived unread: still unread, but no longer where the notification found it.
      { id: archived, folder: 'INBOX' },
      { id: deleted, folder: 'INBOX' },
      { id: waiting, folder: 'INBOX' },
    ]);
    expect(left).toEqual([
      { id: filed, fromName: 'Ann', fromEmail: 'ann@example.com', subject: 'Filed by a Notify me rule' },
      { id: waiting, fromName: 'Ann', fromEmail: 'ann@example.com', subject: 'Invoice' },
    ]);
  });

  it("never answers for another user's message", async () => {
    const other = await message(theirs, 'INBOX');
    expect(await stillNewMessages('owner', [{ id: other, folder: 'INBOX' }])).toEqual([]);
  });

  it('ignores malformed entries and asks about at most the cap', async () => {
    const ids = [];
    for (let i = 0; i < MAX_RECONCILE_MESSAGES + 5; i++) ids.push(await message(mine, 'INBOX'));
    const asked = [
      null, { id: 'not-a-uuid', folder: 'INBOX' }, { id: ids[0] }, { id: ids[0], folder: '' },
      ...ids.map(messageId => ({ id: messageId, folder: 'INBOX' })),
      { id: ids[0], folder: 'INBOX' },
    ];
    const left = await stillNewMessages('owner', asked);
    expect(left).toHaveLength(MAX_RECONCILE_MESSAGES);
    expect(left[0].id).toBe(ids[0]);
    expect(await stillNewMessages('owner', 'nonsense')).toEqual([]);
  });

  it("counts unread in enabled accounts' inboxes for the badge", async () => {
    await message(mine, 'INBOX');
    await message(mine, 'INBOX', { read: true });
    await message(mine, 'Receipts');
    await message(disabled, 'INBOX');
    await message(theirs, 'INBOX');
    expect(await inboxUnreadTotal('owner')).toBe(1);
  });
});
