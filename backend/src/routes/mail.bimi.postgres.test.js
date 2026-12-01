import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

const db = vi.hoisted(() => ({ client: null }));
vi.mock('../services/db.js', () => ({ query: (sql, args) => db.client.query(sql, args) }));
vi.mock('../middleware/auth.js', () => ({ requireAuth: (_req, _res, next) => next() }));
vi.mock('../index.js', () => ({ imapManager: {} }));
import { createBimiHandler } from './mail.js';
import { findOwnedMessage, BIMI_HINT } from '../services/ownership.js';

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('BIMI ownership and hint on PostgreSQL', () => {
  beforeAll(async () => {
    db.client = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await db.client.connect();
    await db.client.query(`CREATE TEMP TABLE users (id text, preferences jsonb);
      CREATE TEMP TABLE email_accounts (id text, user_id text, trusted_authserv_id text);
      CREATE TEMP TABLE messages (id uuid, account_id text, is_deleted boolean, from_email text, bimi_domain text, bimi_authserv_id text);
      INSERT INTO users VALUES ('owner', '{"senderFavicons":true}'), ('other', '{"senderFavicons":true}');
      INSERT INTO email_accounts VALUES ('acct', 'owner', 'mx.example');
      INSERT INTO messages VALUES ('${id}', 'acct', false, 'news@brand.example', 'brand.example', 'mx.example')`);
  });
  afterAll(async () => { await db.client?.end(); });
  const request = async userId => {
    const res = { code: 200, set() { return this; }, status(code) { this.code = code; return this; }, end() { return this; }, send() { return this; } };
    await createBimiHandler({ readLogo: async () => ({ kind: 'image', bytes: Buffer.from('png') }) })({ params: { id }, session: { userId } }, res);
    return res.code;
  };
  it('projects only a hint and checks owner, live row, and current trust', async () => {
    expect(await findOwnedMessage('owner', id, { columns: `m.id, ${BIMI_HINT}`, live: true })).toEqual({ id, has_bimi: true });
    expect(await request('owner')).toBe(200);
    expect(await request('other')).toBe(404);
    await db.client.query("UPDATE email_accounts SET trusted_authserv_id = 'other.example'");
    expect(await request('owner')).toBe(404);
    await db.client.query("UPDATE email_accounts SET trusted_authserv_id = 'mx.example'; UPDATE messages SET is_deleted = true");
    expect(await request('owner')).toBe(404);
  });
});
