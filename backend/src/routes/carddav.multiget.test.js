import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// An addressbook-multiget is answered with the cards it names. Answered with the whole book, a client
// that fetches a large book in parts got all of it every time.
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
  if (sql.startsWith('SELECT uid, vcard, etag FROM contacts')) {
    return { rows: ['c1', 'c 2', 'c3'].filter(uid => !params[1] || params[1].includes(uid)).map(uid => ({ uid, vcard: VCARD, etag: uid })) };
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



describe('CardDAV REPORT', () => {
  const path = name => `/carddav/owner/${BOOK_ID}/${name}`;
  const multiget = hrefs => `<?xml version="1.0"?><C:addressbook-multiget xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"><prop><getetag/></prop>${hrefs.map(h => `<href>${h}</href>`).join('')}</C:addressbook-multiget>`;
  const report = async body => { const r = await dav('owner', 'REPORT', '', body); return { status: r.status, text: await r.text() }; };
  const cards = text => [...text.matchAll(/<D:getetag>"([^"]*)"/g)].map(m => m[1]);

  it('answers a multiget with the cards it names, and 404 for the rest', async () => {
    const { status, text } = await report(multiget([path('c1.vcf'), path('c%202.vcf'), path('gone.vcf'), '/carddav/other/x/c3.vcf']));
    expect(status).toBe(207);
    expect(cards(text)).toEqual(['c1', 'c 2']);
    expect(text.match(/404 Not Found/g)).toHaveLength(2);
    expect(text).toContain(`<D:href>${path('gone.vcf')}</D:href>`);
  });

  it('still answers a query with the whole book', async () => {
    expect(cards((await report('<C:addressbook-query xmlns:C="urn:ietf:params:xml:ns:carddav"/>')).text)).toEqual(['c1', 'c 2', 'c3']);
  });

  it('refuses a multiget that is not XML', async () => {
    expect((await report('<addressbook-multiget><href>')).status).toBe(400);
  });

  it('answers a card once however often and however encoded it is named', async () => {
    const { status, text } = await report(multiget([path('c1.vcf'), path('c1.vcf'), path('&#99;3.vcf'), path('gone.vcf'), path('gone.vcf'), path('bad%00.vcf')]));
    expect(status).toBe(207);
    expect(cards(text)).toEqual(['c1', 'c3']);
    expect(text.match(/404 Not Found/g)).toHaveLength(2);
    const asked = query.mock.calls.find(([sql]) => /uid = ANY/.test(sql))[1][1];
    expect(asked).toEqual(['c1', 'c3', 'gone']);
  });

  it('goes by the kind of report, not by a word in a file name', async () => {
    const { text } = await report(multiget([path('sync-collection.vcf')]));
    expect(text).toContain('404 Not Found');
    expect(text).not.toContain('sync-token');
  });
});
