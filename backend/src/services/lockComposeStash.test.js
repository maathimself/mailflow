import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// kv_store stand-in: the statements lockComposeStash.js runs, over a Map. Rows carry the expiry
// the INSERT computes, as write order (later write = later expiry).
const rows = new Map();
let clock = 0;
vi.mock('./db.js', () => ({
  query: vi.fn(async (sql, params) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('INSERT INTO kv_store')) {
      rows.set(params[0], { value: params[1], expires: ++clock });
      return { rowCount: 1, rows: [] };
    }
    const like = p => new RegExp('^' + p.replace(/\\([\\%_])|%|_/g, (m, esc) => esc ? esc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : m === '%' ? '.*' : '.') + '$');
    if (s.startsWith('DELETE FROM kv_store WHERE key IN')) {
      const keys = [...rows.entries()].filter(([k]) => like(params[0]).test(k)).sort((a, b) => b[1].expires - a[1].expires).slice(params[1]).map(([k]) => k);
      keys.forEach(k => rows.delete(k));
      return { rowCount: keys.length, rows: [] };
    }
    if (s.startsWith('DELETE FROM kv_store WHERE key = $1')) {
      const row = rows.get(params[0]);
      rows.delete(params[0]);
      return { rowCount: row ? 1 : 0, rows: row ? [{ value: row.value }] : [] };
    }
    if (s.startsWith('DELETE FROM kv_store WHERE key LIKE')) {
      const keys = [...rows.keys()].filter(k => like(params[0]).test(k));
      keys.forEach(k => rows.delete(k));
      return { rowCount: keys.length, rows: [] };
    }
    throw new Error(`unexpected SQL: ${s}`);
  }),
}));

let stash;
beforeAll(async () => {
  process.env.ENCRYPTION_KEY = 'a1'.repeat(32);
  stash = await import('./lockComposeStash.js');
});
beforeEach(() => { rows.clear(); clock = 0; });

const TOKEN = 'tok_abcdefghijklmnop123';
const DATA = { subject: 'Quarterly numbers', body: '<p>Draft text</p>', attachments: [{ filename: 'a.pdf', data: 'JVBERi0x' }] };

describe('the composer kept across the screen lock (GHSA-9gm3-4jrr-28mw)', () => {
  it('comes back once, as stored, and is gone after', async () => {
    await stash.putStash({ sessionId: 's1', userId: 'u1', token: TOKEN, data: DATA });
    expect(await stash.takeStash({ sessionId: 's1', userId: 'u1', token: TOKEN })).toEqual({ found: true, data: DATA });
    expect(await stash.takeStash({ sessionId: 's1', userId: 'u1', token: TOKEN })).toEqual({ found: false });
  });

  it('is stored encrypted: no text of the message in the row', async () => {
    await stash.putStash({ sessionId: 's1', userId: 'u1', token: TOKEN, data: DATA });
    const [value] = [...rows.values()].map(r => Buffer.from(r.value, 'base64').toString('latin1'));
    expect(value).not.toMatch(/Quarterly|Draft text|a\.pdf/);
  });

  it('is not readable by another session or another user, even with the token', async () => {
    await stash.putStash({ sessionId: 's1', userId: 'u1', token: TOKEN, data: DATA });
    expect((await stash.takeStash({ sessionId: 's2', userId: 'u1', token: TOKEN })).found).toBe(false);
    // Same session id but another user (a row copied or a session reused): the binding refuses it.
    expect((await stash.takeStash({ sessionId: 's1', userId: 'u2', token: TOKEN })).found).toBe(false);
  });

  it('keeps at most five per session, dropping the oldest', async () => {
    for (let i = 0; i < 7; i++) await stash.putStash({ sessionId: 's1', userId: 'u1', token: `tok_${i}_abcdefghijklmnop`, data: { n: i } });
    await stash.putStash({ sessionId: 's9', userId: 'u9', token: TOKEN, data: { other: true } });
    expect([...rows.keys()].filter(k => k.startsWith('lockstash:s1:')).length).toBe(stash.STASH_MAX_PER_SESSION);
    expect((await stash.takeStash({ sessionId: 's1', userId: 'u1', token: 'tok_0_abcdefghijklmnop' })).found).toBe(false);
    expect(await stash.takeStash({ sessionId: 's1', userId: 'u1', token: 'tok_6_abcdefghijklmnop' })).toEqual({ found: true, data: { n: 6 } });
    expect((await stash.takeStash({ sessionId: 's9', userId: 'u9', token: TOKEN })).found).toBe(true);
  });

  it('goes with the session at sign-out, and only that session', async () => {
    await stash.putStash({ sessionId: 's1', userId: 'u1', token: TOKEN, data: DATA });
    await stash.putStash({ sessionId: 's2', userId: 'u1', token: TOKEN, data: DATA });
    await stash.clearSessionStashes('s1');
    expect([...rows.keys()]).toEqual([`lockstash:s2:${TOKEN}`]);
  });

  it('accepts only well-formed tokens', () => {
    expect(stash.STASH_TOKEN_RE.test(TOKEN)).toBe(true);
    for (const bad of ['short', 'has space in it 123456', '../../etc/passwd/xxxxx', '%'.repeat(20), 'x'.repeat(65)]) {
      expect(stash.STASH_TOKEN_RE.test(bad), bad).toBe(false);
    }
  });
});
