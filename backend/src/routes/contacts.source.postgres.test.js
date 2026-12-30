import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

// GET /api/contacts?source= keeps one address book's contacts, in the list and in the total. The
// delegation picker asks for CardDAV only, and a local contact written by sending mail (a high
// send_count) must not push a CardDAV person past the page limit. Temporary tables only.
const database = vi.hoisted(() => ({ client: null }));
vi.mock('../services/db.js', () => ({ query: (text, params) => database.client.query(text, params) }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req, _res, next) => { req.session = { userId: 'owner' }; next(); },
}));

import express from 'express';
import contactsRoutes from './contacts.js';

const LOCAL_BOOK = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const CARDDAV_BOOK = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const row = (n, book, name, sendCount) =>
  [`00000000-0000-4000-8000-00000000000${n}`, 'owner', book, `uid-${n}`, name, `${name.toLowerCase()}@example.invalid`, sendCount];

describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('GET /api/contacts source filter on PostgreSQL', () => {
  let server, base;
  beforeAll(async () => {
    database.client = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await database.client.connect();
    await database.client.query(`
      CREATE TEMP TABLE address_books (id uuid PRIMARY KEY, user_id text, source text, sync_token text, updated_at timestamptz);
      CREATE TEMP TABLE contacts (id uuid PRIMARY KEY, user_id text, address_book_id uuid, uid text,
        display_name text, first_name text, last_name text, primary_email text, emails jsonb, phones jsonb,
        organization text, notes text, photo_data text, is_auto boolean DEFAULT false, send_count int DEFAULT 0,
        last_sent timestamptz, etag text, vcard text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz)`);
    await database.client.query(
      `INSERT INTO address_books (id, user_id, source) VALUES ($1, 'owner', 'local'), ($2, 'owner', 'carddav')`,
      [LOCAL_BOOK, CARDDAV_BOOK]);
    for (const values of [
      row(1, LOCAL_BOOK, 'Sent', 40),
      row(2, LOCAL_BOOK, 'Often', 25),
      row(3, CARDDAV_BOOK, 'Casey', 0),
    ]) {
      await database.client.query(
        `INSERT INTO contacts (id, user_id, address_book_id, uid, display_name, primary_email, send_count)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`, values);
    }
    const app = express();
    app.use('/api/contacts', contactsRoutes);
    await new Promise(resolve => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    await new Promise(resolve => (server ? server.close(resolve) : resolve()));
    await database.client?.end();
  });

  const list = async query => (await fetch(`${base}/api/contacts?${query}`)).json();

  it('keeps a local contact with a high send_count from displacing a CardDAV one', async () => {
    expect((await list('limit=1')).contacts.map(c => c.display_name)).toEqual(['Sent']);
    const carddav = await list('limit=1&source=carddav');
    expect(carddav.contacts.map(c => c.display_name)).toEqual(['Casey']);
    expect(carddav.total).toBe(1);
  });

  it('filters the local book the same way, and ignores an unknown value', async () => {
    const local = await list('source=local');
    expect(local.contacts.map(c => c.display_name)).toEqual(['Sent', 'Often']);
    expect(local.total).toBe(2);
    expect((await list('source=elsewhere')).total).toBe(3);
  });
});
