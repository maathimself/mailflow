import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

// #941: the contact lookup the spam rule FROM_IN_USER_CONTACTS gets, against every migration in
// a database of its own. Only real contacts count: someone the user wrote to or saved.
const boundary = vi.hoisted(() => ({ pool: null }));
vi.mock('./db.js', () => ({
  query: (text, params) => boundary.pool.query(text, params),
  pool: { connect: () => boundary.pool.connect(), query: (text, params) => boundary.pool.query(text, params) },
}));

describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('senderContacts (#941)', () => {
  const dbName = `mf_spam_contacts_${process.pid}_${Date.now()}`;
  let admin, senderContacts, USER, OTHER;
  const q = (text, params) => boundary.pool.query(text, params);
  const contact = async (userId, { primary, emails = [], isAuto = false, sendCount = 0 }) => {
    const book = (await q(`INSERT INTO address_books (user_id, name) VALUES ($1, 'Personal')
                           ON CONFLICT (user_id, name) DO UPDATE SET updated_at = NOW() RETURNING id`, [userId])).rows[0].id;
    await q(`INSERT INTO contacts (address_book_id, user_id, uid, primary_email, emails, is_auto, send_count)
             VALUES ($1, $2, gen_random_uuid()::text, $3, $4, $5, $6)`,
    [book, userId, primary, JSON.stringify(emails), isAuto, sendCount]);
  };

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(process.env.MAILFLOW_TEST_DATABASE_URL);
    url.pathname = `/${dbName}`;
    boundary.pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
    const { runMigrations } = await import('./migrations.js');
    await runMigrations();
    ({ senderContacts } = await import('./spamContacts.js'));
    USER = (await q(`INSERT INTO users (username, password_hash) VALUES ('u', 'x') RETURNING id`)).rows[0].id;
    OTHER = (await q(`INSERT INTO users (username, password_hash) VALUES ('o', 'x') RETURNING id`)).rows[0].id;
    await contact(USER, { primary: 'saved@example.com' });
    await contact(USER, { primary: 'auto@example.com', isAuto: true });
    await contact(USER, { primary: 'wrote-to@example.com', isAuto: true, sendCount: 3 });
    await contact(USER, { primary: 'main@example.com', emails: [{ value: 'Main@Example.com' }, { value: 'Second.Address+x@Example.com' }] });
    await contact(USER, { primary: 'john.doe@gmail.com' });
    await contact(USER, { primary: 'Synced.Mixed@Example.com' }); // a CardDAV contact can keep its case
    await contact(OTHER, { primary: 'theirs@example.com' });
  });
  afterAll(async () => {
    await boundary.pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin?.end();
  });

  const known = async (from, userId = USER) => [...(await senderContacts(userId, from))];

  it('credits a saved contact and someone the user wrote to, by the rule\'s normalized form', async () => {
    expect(await known('saved@example.com')).toEqual(['saved@example.com']);
    expect(await known('Saved@Example.COM')).toEqual(['saved@example.com']);
    expect(await known('wrote-to@example.com')).toEqual(['wrote-to@example.com']);
    expect(await known('john.doe@gmail.com')).toEqual(['johndoe@gmail.com']);
    expect(await known('synced.mixed@example.com')).toEqual(['synced.mixed@example.com']);
  });

  it('finds a contact\'s other addresses', async () => {
    expect(await known('second.address+x@example.com')).toEqual(['second.address@example.com']);
  });

  it('does not credit a sender MailFlow saved on its own, a stranger, or another user\'s contact', async () => {
    expect(await known('auto@example.com')).toEqual([]);
    expect(await known('stranger@example.com')).toEqual([]);
    expect(await known('theirs@example.com')).toEqual([]);
    expect(await known('', USER)).toEqual([]);
    expect(await known(null, USER)).toEqual([]);
  });

  it('works with the real rule end to end', async () => {
    const { scoreRules } = await import('./spamRules.js');
    const fired = async (from) => scoreRules({ subject: 'Hi', body: 'Hello', from: `<${from}>`, headers: [] },
      { userContacts: await senderContacts(USER, from) }).fired.map(r => r.name);
    expect(await fired('wrote-to@example.com')).toContain('FROM_IN_USER_CONTACTS');
    expect(await fired('auto@example.com')).not.toContain('FROM_IN_USER_CONTACTS');
  });
});
