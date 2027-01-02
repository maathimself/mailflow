import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// A CardDAV request body is limited (GHSA-46h8-5m54-fch5): a signed-in user could otherwise make
// the server hold, parse and store 50 MB per request.
vi.mock('../services/kvStore.js', () => ({
  kv: { incr: vi.fn(async () => 1), decr: vi.fn(async () => 0), pExpire: vi.fn(async () => true), pTTL: vi.fn(async () => 60000), del: vi.fn(async () => 1) },
}));
vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../services/authEvents.js', () => ({ logAuthEvent: vi.fn() }));
vi.mock('../services/authLimiter.js', () => ({ authLimiterConfig: { maxRequests: 1000, windowMs: 60000 } }));

import express from 'express';
import bcrypt from 'bcryptjs';
import carddavRouter from './carddav.js';
import { query } from '../services/db.js';

const BOOK_ID = 'e5e5e5e5-5555-4555-8555-e5e5e5e5e5e5';
const HASH = bcrypt.hashSync('pw', 4);
const VCARD = 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:c1\r\nFN:Ann\r\nEMAIL:ann@example.com\r\nEND:VCARD\r\n';

const flat = sql => sql.replace(/\s+/g, ' ').trim();
let writes;
function fakeQuery(rawSql, params = []) {
  const sql = flat(rawSql);
  if (/^(UPDATE|DELETE|INSERT)\b/.test(sql)) writes.push(sql);
  if (sql.startsWith('SELECT id, password_hash, totp_enabled FROM users')) {
    return { rows: [{ id: params[0], password_hash: HASH, totp_enabled: false }] };
  }
  if (/^SELECT .+ FROM address_books WHERE id = \$1 AND user_id = \$2$/.test(sql)) {
    return { rows: params[0] === BOOK_ID && params[1] === 'owner' ? [{ id: BOOK_ID, user_id: 'owner', name: 'Contacts', sync_token: 't1' }] : [] };
  }
  return { rows: [] };
}

let server, base;
beforeAll(async () => {
  const app = express();
  app.use('/carddav', carddavRouter);
  await new Promise(r => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}/carddav`;
});
afterAll(() => new Promise(r => server.close(r)));
beforeEach(() => {
  writes = [];
  query.mockReset().mockImplementation(async (sql, params) => fakeQuery(sql, params));
});

const dav = (user, method, path, body) => fetch(`${base}/${user}/${BOOK_ID}/${path}`, {
  method,
  headers: { Authorization: `Basic ${Buffer.from(`${user}:pw`).toString('base64')}`, Depth: '1', 'Content-Type': 'text/xml' },
  body,
});


const card = extra => VCARD.replace('END:VCARD', `${extra}END:VCARD`);

describe('CardDAV request body limit', () => {
  it('refuses a larger body with 413 and writes nothing, for PUT and REPORT', async () => {
    const big = 'x\n'.repeat(3 * 1024 * 1024);
    for (const [method, path] of [['PUT', 'c1.vcf'], ['REPORT', '']]) {
      expect((await dav('owner', method, path, big)).status, method).toBe(413);
    }
    expect(writes).toEqual([]);
  });

  it('refuses one sent without a Content-Length', async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(10);
    let n = 0;
    const body = new ReadableStream({ pull(c) { if (n++ < 8) c.enqueue(chunk); else c.close(); } });
    const res = await fetch(`${base}/owner/${BOOK_ID}/c1.vcf`, {
      method: 'PUT', duplex: 'half', body,
      headers: { Authorization: `Basic ${Buffer.from('owner:pw').toString('base64')}`, 'Content-Type': 'text/vcard' },
    });
    expect(res.status).toBe(413);
    expect(writes).toEqual([]);
  });

  it('takes a contact with a 3 MB photo, whatever the content type, and text beyond ASCII', async () => {
    expect((await dav('owner', 'PUT', 'c1.vcf', card(`PHOTO;ENCODING=b;TYPE=JPEG:${'A'.repeat(4 * 1024 * 1024)}\r\n`))).status).toBe(201);
    expect((await dav('owner', 'PUT', 'c2.vcf', card('NOTE:Žluťoučký 日本\r\n'))).status).toBe(201);
    const stored = query.mock.calls.filter(([sql]) => /INSERT INTO contacts/.test(sql)).at(-1)[1];
    expect(stored[3]).toContain('Žluťoučký 日本');
  });

  it('answers an empty PUT with 400', async () => {
    expect((await dav('owner', 'PUT', 'c1.vcf', undefined)).status).toBe(400);
  });
});
