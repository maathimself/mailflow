import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

vi.mock('../services/db.js', () => ({ query: vi.fn() }));
import { query } from '../services/db.js';
import * as storage from './storage.js';

// The batch read and the prefix statements against PostgreSQL, over a temp copy of plugin_data
// (the real table's columns, without the users foreign key).
describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('plugin storage PostgreSQL', () => {
  const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const U1 = '11111111-1111-4111-8111-111111111111';
  const U2 = '22222222-2222-4222-8222-222222222222';
  let database;

  beforeAll(async () => {
    database = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await database.connect();
    await database.query(`CREATE TEMP TABLE plugin_data (
      plugin_id VARCHAR(64) NOT NULL, key VARCHAR(255) NOT NULL, owner_id UUID,
      value JSONB NOT NULL DEFAULT '{}', blob BYTEA, blob_mime TEXT,
      visibility VARCHAR(16) NOT NULL DEFAULT 'private',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (plugin_id, key))`);
    query.mockImplementation((sql, values) => database.query(sql, values));
  });
  afterAll(async () => { await database?.end(); });
  beforeEach(async () => {
    await database.query('TRUNCATE plugin_data');
    await storage.put('gtd', `delegation:${A}:t_1%`, { value: { n: 1 }, ownerId: U1 });
    await storage.put('gtd', `delegation:${A}:t2`, { value: { n: 2 }, ownerId: U1 });
    await storage.put('gtd', `delegation:${A}:other-owner`, { value: { n: 3 }, ownerId: U2 });
    await storage.put('gtd', `delegation:${B}:t1`, { value: { n: 4 }, ownerId: U1 });
    await storage.put('notes', `delegation:${A}:t1`, { value: { n: 5 }, ownerId: U1 });
  });

  const allKeys = async () => (await database.query('SELECT plugin_id, key FROM plugin_data ORDER BY plugin_id, key')).rows
    .map(r => `${r.plugin_id}/${r.key}`);

  it('getValues returns the stored rows for the keys that exist', async () => {
    const rows = await storage.getValues('gtd', [`delegation:${A}:t2`, `delegation:${B}:t1`, `delegation:${A}:missing`]);
    expect(rows.map(r => [r.key, r.value.n]).sort()).toEqual([[`delegation:${A}:t2`, 2], [`delegation:${B}:t1`, 4]]);
  });

  it('listKeys returns one owner\'s keys under one account of one plugin, matching _ and % literally', async () => {
    expect((await storage.listKeys('gtd', `delegation:${A}:`, U1)).sort()).toEqual([`delegation:${A}:t2`, `delegation:${A}:t_1%`]);
    expect(await storage.listKeys('gtd', `delegation:${A}:t_`, U1)).toEqual([`delegation:${A}:t_1%`]);
  });

  it('deleteByPrefix removes only one account\'s keys of one plugin', async () => {
    expect(await storage.deleteByPrefix('gtd', `delegation:${A}:`)).toBe(3);
    expect(await allKeys()).toEqual([`gtd/delegation:${B}:t1`, `notes/delegation:${A}:t1`]);
  });
});
