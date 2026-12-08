import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({ requireAuth: (req, _res, next) => { req.session = { userId: 'owner' }; next(); } }));
vi.mock('../index.js', () => ({ imapManager: { prefetchFolderBodies: async () => {} } }));
import express from 'express';
import { query } from './db.js';
import { listMessages } from './messageService.js';
import mailRoutes from '../routes/mail.js';

// #528 list orders and #196 starred on top. Uses only connection-local temporary tables in an
// explicitly supplied database.
describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('list sort PostgreSQL', () => {
  let database, server, base;
  const account = '22222222-2222-4222-8222-222222222222';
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
        special_use text, total_count integer DEFAULT 0, unread_count integer DEFAULT 0, no_select boolean DEFAULT false);
      CREATE TEMP TABLE messages (id uuid PRIMARY KEY, account_id uuid, folder text,
        uid bigint, message_id text, in_reply_to text, thread_references text,
        thread_id text, thread_key text, date timestamptz, is_deleted boolean DEFAULT false,
        subject text, from_name text, from_email text, to_addresses jsonb, cc_addresses jsonb,
        reply_to jsonb, snippet text, is_read boolean DEFAULT false, is_starred boolean DEFAULT false,
        has_attachments boolean DEFAULT false, category text, list_unsubscribe text,
        list_unsubscribe_post text, delivery_addresses jsonb, spam_verdict text,
        spam_user_override text, spam_score_ml real, flags jsonb, unsubscribed_at timestamptz,
        bimi_domain text, bimi_authserv_id text,
        normalized_subject text GENERATED ALWAYS AS (
          lower(trim(regexp_replace(coalesce(subject, ''), '^(re|fw|fwd)[[:space:]]*:[[:space:]]*', '', 'i')))
        ) STORED);
      CREATE TEMP TABLE contacts (id uuid, user_id text, primary_email text, photo_data text)`);
    query.mockImplementation((sql, values) => database.query(sql, values));
    const app = express();
    app.use('/api/mail', mailRoutes);
    await new Promise(resolve => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    await database?.end();
  });
  beforeEach(async () => {
    await database.query('TRUNCATE messages, folders, email_accounts, contacts');
    await database.query(
      "INSERT INTO email_accounts VALUES ($1,'owner',true,true,'Work','me@example.com','#123456',NULL)",
      [account],
    );
    await database.query("INSERT INTO folders(account_id,path,name,total_count) VALUES ($1,'INBOX','INBOX',100)", [account]);
  });

  const insert = ({ subject, fromName = null, fromEmail = 'x@example.com', date, starred = false, thread = null, folder = 'INBOX' }) =>
    database.query(
      `INSERT INTO messages(id,account_id,folder,message_id,thread_id,thread_key,date,subject,from_name,from_email,is_starred)
       VALUES ($1,$2,$3,$4,$5,$5,$6::timestamptz,$7,$8,$9,$10)`,
      [id(), account, folder, `<${nextId}@t>`, thread ?? `<t${nextId}@t>`, date, subject, fromName, fromEmail, starred],
    );
  const subjects = async (opts) => (await listMessages({ userId: 'owner', accountId: account, folder: 'INBOX', ...opts }))
    .messages.map(m => m.subject);

  const seedFlat = async () => {
    await insert({ subject: 'Re: banana', fromName: 'Carol', date: '2026-10-03T10:00Z' });
    await insert({ subject: 'apple', fromName: null, fromEmail: 'bob@example.com', date: '2026-10-01T10:00Z' });
    await insert({ subject: 'Cherry', fromName: 'alice', date: '2026-10-02T10:00Z' });
  };

  it('orders unread before newer read rows across pages, including threaded conversations', async () => {
    for (let i = 0; i < 60; i++) await insert({ subject: `read ${i}`, date: '2026-10-01T10:00Z' });
    await database.query('UPDATE messages SET is_read = true');
    await insert({ subject: 'old unread', date: '2025-01-01T10:00Z', thread: 'mixed' });
    await insert({ subject: 'new read in thread', date: '2025-02-01T10:00Z', thread: 'mixed' });
    await database.query("UPDATE messages SET is_read = true WHERE subject = 'new read in thread'");
    for (const threaded of [false, true]) {
      const options = { unreadFirst: true, threaded, limit: 50 };
      const first = await listMessages({ userId: 'owner', accountId: account, ...options });
      const second = await listMessages({ userId: 'owner', accountId: account, ...options, offset: 50 });
      expect(threaded ? first.messages[0].unread_count : first.messages[0].subject).toEqual(threaded ? 1 : 'old unread');
      const ids = [...first.messages, ...second.messages].map(m => m.id);
      expect(new Set(ids).size).toBe(threaded ? 61 : 62);
    }
  });

  it('classifies a thread unread when duplicate Inbox copies have mixed flags', async () => {
    await insert({ subject: 'older read copy', date: '2025-01-01T00:00Z', thread: 'mixed-duplicate' });
    await insert({ subject: 'newer unread copy', date: '2025-01-02T00:00Z', thread: 'mixed-duplicate' });
    await database.query("UPDATE messages SET message_id = '<duplicate@example.invalid>', is_read = (subject = 'older read copy') WHERE thread_key = 'mixed-duplicate'");
    await insert({ subject: 'newer read thread', date: '2026-01-01T00:00Z' });
    await database.query("UPDATE messages SET is_read = true WHERE subject = 'newer read thread'");
    for (const accountId of [account, undefined]) {
      const options = { userId: 'owner', accountId, folder: 'INBOX', threaded: true, unreadFirst: true, limit: 1 };
      const first = (await listMessages(options)).messages;
      const second = (await listMessages({ ...options, offset: 1 })).messages;
      expect(first.map(m => [m.thread_id, m.unread_count])).toEqual([['mixed-duplicate', 1]]);
      expect(second.map(m => [m.subject, m.unread_count])).toEqual([['newer read thread', 0]]);
    }
  });

  it('orders All Inboxes across included accounts while excluding opted-out accounts', async () => {
    const second = '33333333-3333-4333-8333-333333333333';
    const excluded = '44444444-4444-4444-8444-444444444444';
    await database.query("INSERT INTO email_accounts VALUES ($1,'owner',true,true,'Two','two@example.invalid','#123456',NULL), ($2,'owner',true,false,'Hidden','hidden@example.invalid','#123456',NULL)", [second, excluded]);
    await insert({ subject: 'recent read', date: '2026-01-01T00:00Z' });
    await database.query("UPDATE messages SET is_read = true WHERE subject = 'recent read'");
    await insert({ subject: 'second unread', date: '2025-01-01T00:00Z' });
    await insert({ subject: 'excluded unread', date: '2025-01-02T00:00Z' });
    await database.query("UPDATE messages SET account_id = $1 WHERE subject = 'second unread'", [second]);
    await database.query("UPDATE messages SET account_id = $1 WHERE subject = 'excluded unread'", [excluded]);
    const result = await listMessages({ userId: 'owner', folder: 'INBOX', unreadFirst: true });
    expect(result.messages.map(m => m.subject)).toEqual(['second unread', 'recent read']);
  });

  it('limits unread ordering to an ordinary Inbox', async () => {
    await insert({ subject: 'archive unread', folder: 'Archive', date: '2025-01-01T10:00Z' });
    await insert({ subject: 'archive read', folder: 'Archive', date: '2026-01-01T10:00Z' });
    await database.query("UPDATE messages SET is_read = true WHERE subject = 'archive read'");
    expect(await subjects({ folder: 'Archive', unreadFirst: true })).toEqual(['archive read', 'archive unread']);
  });
  it('carries each represented message BIMI hint into list and deep-link readers', async () => {
    const first = id(), mid = id(), plain = id();
    await database.query(`INSERT INTO messages(id,account_id,folder,uid,message_id,thread_id,thread_key,date,subject,from_email,bimi_domain,bimi_authserv_id)
      VALUES ($1,$4,'INBOX',1,'<first@example.com>','<bimi@example.com>','<bimi@example.com>','2026-01-01','Synthetic','first@example.com',NULL,NULL),
             ($2,$4,'INBOX',2,'<bimi@example.com>','<bimi@example.com>','<bimi@example.com>','2026-01-02','Synthetic','x@brand.example','brand.example','mx.example'),
             ($3,$4,'INBOX',3,'<plain@example.com>','<plain@example.com>','<plain@example.com>','2026-01-03','Plain','plain@example.com',NULL,NULL)`, [first, mid, plain, account]);
    const flat = await listMessages({ userId: 'owner', accountId: account, folder: 'INBOX' });
    expect(flat.messages.find(row => row.id === mid)?.has_bimi).toBe(true);
    expect(flat.messages.find(row => row.id === first)?.has_bimi).toBe(false);
    expect(flat.messages.find(row => row.id === plain)?.has_bimi).toBe(false);
    const grouped = await listMessages({ userId: 'owner', accountId: account, folder: 'INBOX', threaded: 'true' });
    expect(grouped.messages.find(row => row.id === mid)?.has_bimi).toBe(true);
    expect(grouped.messages.find(row => row.id === plain)?.has_bimi).toBe(false);
    for (const [ref, expected] of [['<bimi@example.com>', true], ['<plain@example.com>', false]]) {
      const deep = await fetch(`${base}/api/mail/resolve-message?ref=${encodeURIComponent(ref)}`);
      expect((await deep.json()).has_bimi).toBe(expected);
    }
    const thread = await fetch(`${base}/api/mail/thread?id=${encodeURIComponent('<bimi@example.com>')}`);
    const messages = (await thread.json()).messages;
    expect(messages.find(row => row.id === first)?.has_bimi).toBe(false);
    expect(messages.find(row => row.id === mid)?.has_bimi).toBe(true);
  });

  it('keeps newest first when no order is given', async () => {
    await seedFlat();
    expect(await subjects({})).toEqual(['Re: banana', 'Cherry', 'apple']);
  });

  it('sorts by date oldest first', async () => {
    await seedFlat();
    expect(await subjects({ sort: 'date', dir: 'asc' })).toEqual(['apple', 'Cherry', 'Re: banana']);
  });

  it('sorts by sender name, or the address without one, ignoring case', async () => {
    await seedFlat();
    expect(await subjects({ sort: 'from', dir: 'asc' })).toEqual(['Cherry', 'apple', 'Re: banana']);
    expect(await subjects({ sort: 'from', dir: 'desc' })).toEqual(['Re: banana', 'apple', 'Cherry']);
  });

  it('sorts by subject without its Re: prefix, ignoring case', async () => {
    await seedFlat();
    expect(await subjects({ sort: 'subject', dir: 'asc' })).toEqual(['apple', 'Re: banana', 'Cherry']);
    expect(await subjects({ sort: 'subject', dir: 'desc' })).toEqual(['Cherry', 'Re: banana', 'apple']);
  });

  it('puts mail with no sender or subject last in either direction', async () => {
    await seedFlat();
    await insert({ subject: '', fromName: '', fromEmail: '', date: '2026-10-09T10:00Z' });
    for (const dir of ['asc', 'desc']) {
      expect((await subjects({ sort: 'from', dir })).at(-1)).toBe('');
      expect((await subjects({ sort: 'subject', dir })).at(-1)).toBe('');
    }
  });

  it('pages equal sort keys without repeating or skipping a message', async () => {
    for (let i = 0; i < 7; i++) await insert({ subject: `s${i}`, fromName: 'Same', date: '2026-10-01T10:00Z' });
    const seen = [];
    for (let offset = 0; offset < 7; offset += 2) {
      seen.push(...await subjects({ sort: 'from', dir: 'asc', limit: 2, offset }));
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
  });

  it('puts starred mail on top, each part in the chosen order', async () => {
    await seedFlat();
    await insert({ subject: 'zebra', fromName: 'Zed', date: '2026-09-01T10:00Z', starred: true });
    await insert({ subject: 'yak', fromName: 'Yan', date: '2026-10-04T10:00Z', starred: true });
    expect(await subjects({ starredFirst: 'true' })).toEqual(['yak', 'zebra', 'Re: banana', 'Cherry', 'apple']);
    expect(await subjects({ starredFirst: 'true', sort: 'subject', dir: 'asc' }))
      .toEqual(['yak', 'zebra', 'apple', 'Re: banana', 'Cherry']);
  });

  describe('conversations', () => {
    const seedThreads = async () => {
      // Thread A: opened by Zoe ("Budget"), latest reply from Adam.
      await insert({ subject: 'Budget', fromName: 'Zoe', date: '2026-10-01T10:00Z', thread: 'A' });
      await insert({ subject: 'Re: Budget', fromName: 'Adam', date: '2026-10-05T10:00Z', thread: 'A' });
      // Thread B: one message from Mia, "agenda".
      await insert({ subject: 'agenda', fromName: 'Mia', date: '2026-10-03T10:00Z', thread: 'B' });
      // Thread C: one message from Bea, "Zoning".
      await insert({ subject: 'Zoning', fromName: 'Bea', date: '2026-10-02T10:00Z', thread: 'C' });
    };
    const threads = async (opts) => (await listMessages({ userId: 'owner', accountId: account, folder: 'INBOX', threaded: 'true', ...opts }))
      .messages.map(m => m.thread_id);

    it('keeps the latest activity first by default', async () => {
      await seedThreads();
      expect(await threads({})).toEqual(['A', 'B', 'C']);
      expect(await threads({ sort: 'date', dir: 'asc' })).toEqual(['C', 'B', 'A']);
    });

    it('sorts by the sender and subject the row shows: the opener\'s', async () => {
      await seedThreads();
      expect(await threads({ sort: 'from', dir: 'asc' })).toEqual(['C', 'B', 'A']);
      expect(await threads({ sort: 'subject', dir: 'asc' })).toEqual(['B', 'A', 'C']);
      expect(await threads({ sort: 'subject', dir: 'desc' })).toEqual(['C', 'A', 'B']);
    });

    it('pages in the same order', async () => {
      await seedThreads();
      const first = await threads({ sort: 'subject', dir: 'asc', limit: 2, offset: 0 });
      const second = await threads({ sort: 'subject', dir: 'asc', limit: 2, offset: 2 });
      expect([...first, ...second]).toEqual(['B', 'A', 'C']);
    });

    it('puts a conversation holding a starred message on top', async () => {
      await seedThreads();
      await database.query("UPDATE messages SET is_starred = true WHERE subject = 'Zoning'");
      expect(await threads({ starredFirst: 'true' })).toEqual(['C', 'A', 'B']);
    });

    // The row shows the newest message; an older starred one still makes the conversation starred.
    it('tells the client when a message other than the row\'s own is starred', async () => {
      await seedThreads();
      await database.query("UPDATE messages SET is_starred = true WHERE subject = 'Budget'");
      const rows = (await listMessages({ userId: 'owner', accountId: account, folder: 'INBOX', threaded: 'true', starredFirst: 'true' })).messages;
      expect(rows.map(m => [m.thread_id, m.is_starred, m.others_starred])).toEqual([['A', false, true], ['B', false, false], ['C', false, false]]);
    });
  });

  it('refuses an unknown sort or direction', async () => {
    await seedFlat();
    expect((await fetch(`${base}/api/mail/messages?accountId=${account}&sort=size`)).status).toBe(400);
    expect((await fetch(`${base}/api/mail/messages?accountId=${account}&sort=from&dir=up`)).status).toBe(400);
    const ok = await fetch(`${base}/api/mail/messages?accountId=${account}&sort=subject&dir=asc`);
    expect(ok.status).toBe(200);
    expect((await ok.json()).messages.map(m => m.subject)).toEqual(['apple', 'Re: banana', 'Cherry']);
  });
});
