import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

vi.mock('./db.js', () => ({ query: vi.fn() }));
import { query } from './db.js';
import { folderCacheMatchesServer } from './mailAccess.js';

// The count and the is_deleted filter run in SQL, so only a real database can tell them apart.
describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('folderCacheMatchesServer PostgreSQL', () => {
  const account = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  let database;

  beforeAll(async () => {
    database = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await database.connect();
    await database.query(`CREATE TEMP TABLE folders (
      account_id uuid, path text, server_total_count bigint, server_counts_at timestamptz)`);
    await database.query(`CREATE TEMP TABLE messages (
      account_id uuid, folder text, is_deleted boolean DEFAULT false)`);
    query.mockImplementation((sql, values) => database.query(sql, values));
  });
  afterAll(async () => { await database?.end(); });
  beforeEach(async () => { await database.query('TRUNCATE folders, messages'); });

  const folder = (total, sampled = true) => database.query(
    'INSERT INTO folders VALUES ($1, $2, $3, $4)', [account, 'Delegated', total, sampled ? new Date() : null]);
  const rows = async (n, { deleted = false, acct = account, path = 'Delegated' } = {}) => {
    for (let i = 0; i < n; i++) await database.query('INSERT INTO messages VALUES ($1, $2, $3)', [acct, path, deleted]);
  };

  it('is false without a folder row', async () => {
    await rows(2);
    expect(await folderCacheMatchesServer(account, 'Delegated')).toBe(false);
  });

  it('is false without a server sample', async () => {
    await folder(2, false);
    await rows(2);
    expect(await folderCacheMatchesServer(account, 'Delegated')).toBe(false);
    await database.query('UPDATE folders SET server_counts_at = NOW(), server_total_count = NULL');
    expect(await folderCacheMatchesServer(account, 'Delegated')).toBe(false);
  });

  it('is false when the cached rows fall short of the server count', async () => {
    await folder(5);
    await rows(2);
    await rows(3, { acct: other });
    await rows(3, { path: 'Todo' });
    expect(await folderCacheMatchesServer(account, 'Delegated')).toBe(false);
  });

  it('is false when only deleted rows would make up the count', async () => {
    await folder(4);
    await rows(2);
    await rows(2, { deleted: true });
    expect(await folderCacheMatchesServer(account, 'Delegated')).toBe(false);
  });

  it('is true when the live rows match the server count', async () => {
    await folder(2);
    await rows(2);
    await rows(1, { deleted: true });
    expect(await folderCacheMatchesServer(account, 'Delegated')).toBe(true);
  });
});
