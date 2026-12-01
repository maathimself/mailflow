import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { sweepBimiPage } from './bimiSweep.js';
import { warmBimiLogo } from './senderBimi.js';
import crypto from 'node:crypto';

describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('BIMI recovery on fixture PostgreSQL', () => {
  let db;
  beforeAll(async () => {
    db = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await db.connect();
    await db.query(`CREATE TEMP TABLE users (id text, preferences jsonb);
      CREATE TEMP TABLE email_accounts (id text, user_id text, trusted_authserv_id text);
      CREATE TEMP TABLE messages (account_id text, bimi_domain text, bimi_authserv_id text, date timestamptz);
      CREATE TEMP TABLE kv_store (key text PRIMARY KEY, value text, expires_at timestamptz);
      INSERT INTO users VALUES ('a','{"senderFavicons":true}'), ('b','{}'), ('c','{"senderFavicons":true}');
      INSERT INTO email_accounts VALUES ('a','a','mx.example'), ('b','b','mx.example'), ('c','c','revoked');
      INSERT INTO messages SELECT 'a', 'd'||lpad(i::text,3,'0')||'.example', 'mx.example', '2001-01-01' FROM generate_series(1,300) i;
      INSERT INTO messages VALUES ('b','opt.example','mx.example',now()), ('c','revoked.example','mx.example',now());`);
  });
  afterAll(async () => { await db?.end(); });
  it('pages every old proof, respects opt-in and trust, preserves live cache and recovers expiry', async () => {
    const seen = []; let active = 0, peak = 0;
    const cache = {
      get: async key => (await db.query('SELECT value FROM kv_store WHERE key=$1 AND (expires_at IS NULL OR expires_at > now())', [key])).rows[0]?.value ?? null,
      set: async (key,value,{ EX }) => (await db.query(`INSERT INTO kv_store VALUES ($1,$2,now()+$3*interval '1 second') ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, expires_at=EXCLUDED.expires_at WHERE kv_store.expires_at <= now()`, [key,value,EX])).rowCount ? 'OK' : null,
    };
    const key = domain => `sender-bimi:v1:${crypto.createHash('sha256').update(domain).digest('hex')}`;
    await db.query('INSERT INTO kv_store VALUES ($1,$2,now()+interval \'1 hour\')', [key('d001.example'), '{"v":99}']);
    const resolve = async name => { active++; peak = Math.max(peak, active); seen.push(name); await Promise.resolve(); active--; return []; };
    const warm = domain => warmBimiLogo(domain, { cache, resolve });
    const cycle = async () => { let cursor = ''; let count; do { const page = await sweepBimiPage(cursor, { queryFn: (s,p) => db.query(s,p), warm, notify: () => {} }); expect(page.count).toBeLessThanOrEqual(25); cursor = page.cursor; count = page.count; } while (count === 25); };
    await cycle();
    expect(seen).toHaveLength(299); expect(peak).toBeLessThanOrEqual(2);
    expect((await cache.get(key('d001.example')))).toBe('{"v":99}');
    await cycle(); expect(seen).toHaveLength(299);
    await db.query("UPDATE kv_store SET expires_at=now()-interval '1 second' WHERE key=$1", [key('d002.example')]);
    await db.query("UPDATE users SET preferences='{\"senderFavicons\":true}' WHERE id='b'");
    await cycle(); expect(seen).toHaveLength(301);
    expect(seen).toContain('default._bimi.opt.example');
    expect(seen).not.toContain('default._bimi.revoked.example');
  });
  it('returns one proof row for duplicate messages', async () => {
    await db.query("INSERT INTO messages SELECT 'a', 'd001.example', 'mx.example', now() FROM generate_series(1, 1000)");
    let rows;
    await sweepBimiPage('', { queryFn: async (sql, params) => { const result = await db.query(sql, params); rows = result.rows; return result; }, warm: async () => false, notify: () => {} });
    expect(rows.filter(row => row.bimi_domain === 'd001.example')).toHaveLength(1);
  });
  it('notifies each qualified owner once and does not retry a failed write within a page', async () => {
    const calls = []; const notifications = [];
    const page = await sweepBimiPage('', { queryFn: (s,p) => db.query(s,p),
      warm: async domain => { calls.push(domain); if (domain === 'd002.example') throw new Error('write failed'); return domain === 'd003.example'; },
      notify: (event, user) => notifications.push([event, user]) });
    expect(page.count).toBe(25);
    expect(calls.filter(domain => domain === 'd002.example')).toHaveLength(1);
    expect(notifications).toEqual([[{ type: 'bimi_ready' }, 'a']]);
  });

  it('notifies current eligible owners after a new write, but not on a cache hit', async () => {
    await db.query(`INSERT INTO users VALUES ('late','{"senderFavicons":true}'), ('untrusted','{"senderFavicons":true}'), ('disabled','{}');
      INSERT INTO email_accounts VALUES ('late','late','mx.example'), ('untrusted','untrusted','other.example'), ('disabled','disabled','mx.example')`);
    const notifications = [];
    let written = false;
    const options = { queryFn: (s,p) => db.query(s,p), notify: (event, user) => notifications.push([event, user]),
      warm: async domain => {
        if (domain !== 'd001.example' || written) return false;
        await db.query("INSERT INTO messages VALUES ('late','d001.example','mx.example',now()), ('untrusted','d001.example','mx.example',now()), ('disabled','d001.example','mx.example',now())");
        written = true;
        return true;
      } };
    await sweepBimiPage('', options);
    expect(notifications.sort((a,b) => a[1].localeCompare(b[1]))).toEqual([[{ type: 'bimi_ready' }, 'a'], [{ type: 'bimi_ready' }, 'late']]);
    notifications.length = 0;
    await sweepBimiPage('', options);
    expect(notifications).toEqual([]);
  });

});
