import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { sweepBimiPage } from './bimiSweep.js';

describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('BIMI recovery on fixture PostgreSQL', () => {
  let db;
  beforeAll(async () => {
    db = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await db.connect();
    await db.query(`CREATE TEMP TABLE users (id text, preferences jsonb);
      CREATE TEMP TABLE email_accounts (id text, user_id text, trusted_authserv_id text);
      CREATE TEMP TABLE messages (account_id text, bimi_domain text, bimi_authserv_id text, date timestamptz);
      INSERT INTO users VALUES ('a','{"senderFavicons":true}'), ('b','{}'), ('c','{"senderFavicons":true}');
      INSERT INTO email_accounts VALUES ('a','a','mx.example'), ('b','b','mx.example'), ('c','c','revoked');
      INSERT INTO messages SELECT 'a', 'd'||lpad(i::text,3,'0')||'.example', 'mx.example', '2001-01-01' FROM generate_series(1,300) i;
      INSERT INTO messages VALUES ('b','opt.example','mx.example',now()), ('c','revoked.example','mx.example',now());`);
  });
  afterAll(async () => { await db?.end(); });
  it('pages every old proof with bounded concurrency and eligible domains', async () => {
    const seen = []; let active = 0, peak = 0;
    const warm = async domain => { active++; peak = Math.max(peak, active); seen.push(domain); await Promise.resolve(); active--; return false; };
    let cursor = ''; let count;
    do {
      const page = await sweepBimiPage(cursor, { queryFn: (s,p) => db.query(s,p), warm, notify: () => {} });
      expect(page.count).toBeLessThanOrEqual(25);
      if (page.count) expect(page.cursor > cursor).toBe(true);
      cursor = page.cursor; count = page.count;
    } while (count === 25);
    expect(seen).toHaveLength(300);
    expect(new Set(seen).size).toBe(300);
    expect(peak).toBeLessThanOrEqual(2);
    expect(seen).not.toContain('opt.example');
    expect(seen).not.toContain('revoked.example');
  });
  it('returns one proof row for duplicate messages', async () => {
    await db.query("INSERT INTO messages SELECT 'a', 'd001.example', 'mx.example', now() FROM generate_series(1, 1000)");
    let rows;
    await sweepBimiPage('', { queryFn: async (sql, params) => { const result = await db.query(sql, params); rows = result.rows; return result; }, warm: async () => false, notify: () => {} });
    expect(rows.filter(row => row.bimi_domain === 'd001.example')).toHaveLength(1);
  });
  it('notifies each current eligible owner once and continues after a failed warm', async () => {
    await db.query(`INSERT INTO users VALUES ('late','{"senderFavicons":true}'), ('untrusted','{"senderFavicons":true}'), ('disabled','{}');
      INSERT INTO email_accounts VALUES ('late','late','mx.example'), ('untrusted','untrusted','other.example'), ('disabled','disabled','mx.example')`);
    const notifications = []; const warmed = [];
    let written = false; let firstPage = true;
    const options = { queryFn: (s,p) => db.query(s,p), notify: (event, user) => notifications.push([event, user]),
      warm: async domain => {
        warmed.push(domain);
        if (domain === 'd002.example' && firstPage) throw new Error('write failed');
        if (domain === 'd003.example' && firstPage) return true;
        if (domain !== 'd001.example' || written) return false;
        await db.query("INSERT INTO messages VALUES ('late','d001.example','mx.example',now()), ('untrusted','d001.example','mx.example',now()), ('disabled','d001.example','mx.example',now())");
        written = true;
        return true;
      } };
    await sweepBimiPage('', options);
    expect(warmed).toContain('d003.example');
    expect(notifications.sort((a,b) => a[1].localeCompare(b[1]))).toEqual([[{ type: 'bimi_ready' }, 'a'], [{ type: 'bimi_ready' }, 'late']]);
    notifications.length = 0;
    firstPage = false;
    await sweepBimiPage('', options);
    expect(notifications).toEqual([]);
  });

});
