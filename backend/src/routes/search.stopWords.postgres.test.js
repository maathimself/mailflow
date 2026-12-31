import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import express from 'express';
import { readFileSync } from 'node:fs';

vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({ requireAuth: (req, _res, next) => { req.session = { userId: 'owner' }; next(); } }));
vi.mock('../services/gmailServerSearch.js', () => ({ gmailServerMatches: vi.fn(async () => null) }));
import routes, { freeTextTermCondition, englishBodyCondition } from './search.js';
import { query } from '../services/db.js';
import { gmailServerMatches } from '../services/gmailServerSearch.js';

// All fixtures are connection-local temporary tables in an explicitly supplied database.
describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('stop-word body search PostgreSQL', () => {
  let database, server, base;
  async function search(q, scope = {}) {
    const response = await fetch(`${base}/?${new URLSearchParams({ q, ...scope })}`);
    expect(response.status).toBe(200);
    return (await response.json()).messages.map(message => message.id).sort();
  }
  beforeAll(async () => {
    database = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await database.connect();
    await database.query(`
      CREATE TEMP TABLE email_accounts (id text, user_id text, enabled boolean,
        include_in_unified_inbox boolean, name text, email_address text, color text, imap_host text);
      CREATE TEMP TABLE folders (account_id text, path text, special_use text, name text);
      CREATE TEMP TABLE messages (id text, account_id text DEFAULT 'main', folder text DEFAULT 'INBOX',
        uid bigint, message_id text, subject text DEFAULT 'Status', from_name text DEFAULT 'Sender',
        from_email text DEFAULT 'sender@example.test', to_addresses jsonb, cc_addresses jsonb, reply_to jsonb, delivery_addresses jsonb, thread_id text,
        in_reply_to text, thread_references text, date timestamptz DEFAULT now(), snippet text,
        is_read boolean, is_starred boolean, has_attachments boolean, is_deleted boolean DEFAULT false,
        search_vector tsvector, body_text text, provider_msgid text);
      CREATE TEMP TABLE message_search (message_id text PRIMARY KEY, body_text text NOT NULL);
      INSERT INTO email_accounts VALUES
        ('main','owner',true,true,'Primary','owner@example.test',NULL),
        ('other','stranger',true,true,'Other','other@example.test',NULL),
        ('excluded','owner',true,false,'Excluded','excluded@example.test',NULL),
        ('disabled','owner',false,true,'Disabled','disabled@example.test',NULL);
      INSERT INTO folders VALUES ('main','Trash','\\Trash','Trash');
      INSERT INTO messages(id,body_text) VALUES ('body','How are we doing Orion?'),
        ('unrelated','Orion runners run swiftly.'), ('null',NULL), ('empty','');
      INSERT INTO messages(id,subject,body_text) VALUES ('split','Orion','How are we doing?'),
        ('substring','Weaver somewhere',''), ('punctuation','!!!','');
      INSERT INTO messages(id,account_id,body_text) VALUES
        ('foreign','other','How are we doing Orion?'),
        ('opted-out','excluded','How are we doing Orion?'),
        ('disabled','disabled','How are we doing Orion?');
      INSERT INTO messages(id,folder,body_text) VALUES ('trash','Trash','How are we doing Orion?');
      INSERT INTO messages(id,is_deleted,body_text) VALUES ('deleted',true,'How are we doing Orion?');
      INSERT INTO messages(id,search_vector) VALUES ('vector',to_tsvector('english','nebula'));
    `);
    query.mockImplementation((sql, values) => database.query(sql, values));
    const app = express();
    app.use(routes);
    await new Promise(resolve => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    await database?.end();
  });

  it('finds sent mail by To and Cc values, not JSON keys or another account’s mail', async () => {
    await database.query('BEGIN');
    try {
      await database.query(`
        INSERT INTO messages(id, account_id, folder, to_addresses, cc_addresses) VALUES
          ('direct', 'main', 'Sent', '[{"name":"Linden","email":"sales@acme.test"}]', NULL),
          ('copy', 'main', 'Sent', NULL, '[{"name":"Maple","address":"info@acme.test"}]'),
          ('private', 'other', 'Sent', '[{"email":"sales@acme.test"}]', NULL);
      `);
      const scope = { folder: 'Sent' };
      expect(await search('ACME', scope)).toEqual(['copy', 'direct']);
      expect(await search('linden', scope)).toEqual(['direct']);
      expect(await search('acme -maple', scope)).toEqual(['direct']);
      expect(await search('email', scope)).toEqual([]);
      expect(await search('to:acme', scope)).toEqual(['copy', 'direct']);
    } finally {
      await database.query('ROLLBACK');
    }
  });

  it('matches every word across hydrated bodies and metadata within the authorized scope', async () => {
    expect(await search('how are we doing Orion')).toEqual(['body', 'split']);
    expect(await search('how are we doing Orion', { accountId: 'other' })).toEqual(['body', 'split']);
    expect(await search('how are we doing Orion', { accountId: 'excluded' })).toEqual(['opted-out']);
    expect(await search('how are we doing Orion', { folder: 'Trash' })).toEqual(['trash']);
    expect(await search('in:trash how are we doing Orion')).toEqual(['trash']);
  });

  it('requires positive stop words and excludes negative stop words only when present', async () => {
    expect(await search('we')).toEqual(['body', 'split', 'substring']);
    expect(await search('Orion -we')).toEqual(['unrelated']);
    expect(await search('Orion -the')).toEqual(['body', 'split', 'unrelated']);
    expect(await search('-we')).toEqual(['empty', 'null', 'punctuation', 'unrelated', 'vector']);
  });

  it('retains English stemming, stored vectors and metadata substring matching', async () => {
    expect(await search('running')).toEqual(['unrelated']);
    expect(await search('nebula')).toEqual(['vector']);
    expect(await search('where')).toEqual(['substring']);
    expect(await search('sender@exam')).toEqual(['body', 'empty', 'null', 'punctuation', 'split', 'substring', 'unrelated', 'vector']);
  });

  it('does not turn empty dictionaries into body wildcards', async () => {
    expect(await search('???')).toEqual([]);
    expect(await search('!!!')).toEqual(['punctuation']);
    expect(await search('Orion -???')).toEqual(['body', 'split', 'unrelated']);
  });

  it("accepts Gmail's own body matches for mail whose body was never downloaded (D#320)", async () => {
    await database.query(`INSERT INTO messages(id,subject,body_text,provider_msgid,message_id) VALUES
      ('gmail-unopened','Geofence alert',NULL,'1801',NULL), ('gmail-by-mid','Geofence alert',NULL,NULL,'<b@x>'),
      ('gmail-excluded','Geofence alert YARD',NULL,'1803',NULL)`);
    gmailServerMatches.mockImplementation(async (accounts, terms) => {
      expect(accounts.map(a => a.id)).toEqual(['main']); // the search's account scope only
      expect(terms).toEqual(['5037']);
      return { accountIds: ['main'], providerIds: ['1801', '1803'], messageIds: ['<b@x>'] };
    });
    try {
      expect(await search('5037')).toEqual(['gmail-by-mid', 'gmail-excluded', 'gmail-unopened']);
      expect(await search('5037 -yard')).toEqual(['gmail-by-mid', 'gmail-unopened']);
      gmailServerMatches.mockImplementation(async () => ({ accountIds: ['other'], providerIds: ['1801'], messageIds: [] }));
      expect(await search('5037')).toEqual([]); // only for the accounts Gmail answered for
    } finally {
      gmailServerMatches.mockImplementation(async () => null);
      await database.query(`DELETE FROM messages WHERE id LIKE 'gmail-%'`);
    }
  });

  it('finds a word inside an unspaced CJK run of body text, down to one character', async () => {
    await database.query(`INSERT INTO messages(id,body_text) VALUES ('cjk','今天的會議記錄已經準備好'),
      ('cjk-hello','你好世界'), ('kana','会議の資料を送ります'), ('hangul','회의를 시작합니다'), ('cjk-html',NULL);
      INSERT INTO message_search VALUES ('cjk-html','請查閱附件中的會議記錄')`);
    try {
      expect(await search('會議記錄')).toEqual(['cjk', 'cjk-html']);
      expect(await search('好')).toEqual(['cjk', 'cjk-hello']);
      expect(await search('會議記錄 -附件')).toEqual(['cjk']);
      expect(await search('資料')).toEqual(['kana']);
      expect(await search('회의')).toEqual(['hangul']);
    } finally {
      await database.query(`DELETE FROM messages WHERE id IN ('cjk','cjk-hello','kana','hangul','cjk-html');
        DELETE FROM message_search WHERE message_id = 'cjk-html'`);
    }
  });

  it('keeps English stemming when a term contains both stop words and significant words', async () => {
    await database.query(`INSERT INTO messages(id,body_text) VALUES ('stem','runs swiftly')`);
    try {
      const result = await database.query(`SELECT ${freeTextTermCondition(1, 2)} AS matched FROM
        (SELECT ''::text AS from_name, ''::text AS from_email, ''::text AS subject,
          NULL::jsonb AS to_addresses, NULL::jsonb AS cc_addresses,
          ''::tsvector AS search_vector, 'runs swiftly'::text AS body_text, 'stem'::text AS id) m`,
      ['%the running%', 'the running']);
      expect(result.rows[0].matched).toBe(true);
    } finally {
      await database.query(`DELETE FROM messages WHERE id = 'stem'`);
    }
  });

  it('looks English body matches up through the real body indexes', async () => {
    const migration = name => readFileSync(new URL(`../../migrations/${name}`, import.meta.url), 'utf8');
    const bodyIndex = migration('0001_baseline.sql').match(/CREATE INDEX IF NOT EXISTS idx_messages_body ON[^;]+;/)[0];
    await database.query('BEGIN');
    try {
      await database.query(bodyIndex); // the temp tables shadow the real ones
      await database.query(migration('0089_message_search_fts_index.sql'));
      // The real table's primary key, and enough rows that an index beats reading the table.
      await database.query(`CREATE UNIQUE INDEX ON messages (id);
        INSERT INTO messages(id) SELECT 'filler' || g FROM generate_series(1, 3000) g;
        INSERT INTO message_search SELECT 'filler' || g, 'filler text ' || g FROM generate_series(1, 3000) g`);
      await database.query('ANALYZE messages; ANALYZE message_search');
      const plan = (await database.query(`EXPLAIN SELECT id FROM messages m WHERE ${englishBodyCondition(1, 2)}`,
        ['orion', ['main']])).rows.map(row => row['QUERY PLAN']).join('\n');
      expect(plan).toContain('idx_messages_body');
      expect(plan).toContain('idx_message_search_body_fts');
    } finally {
      await database.query('ROLLBACK');
    }
  });

  it('caps simple-dictionary matching at the same character boundary as English', async () => {
    const condition = freeTextTermCondition(1, 2);
    for (const [padding, expected] of [[599997, true], [599998, false], [600000, false]]) {
      const result = await database.query(`SELECT ${condition} AS matched FROM
        (SELECT ''::text AS from_name, ''::text AS from_email, ''::text AS subject,
          NULL::jsonb AS to_addresses, NULL::jsonb AS cc_addresses,
          ''::tsvector AS search_vector, repeat('界', $3::int) || ' we ' AS body_text, NULL::text AS id) m`,
      ['%we%', 'we', padding]);
      expect(result.rows[0].matched, String(padding)).toBe(expected);
    }
  });

  it('agrees with literal stop-word membership and its complement for generated bodies', async () => {
    let seed = 0x51a7;
    const draw = n => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % n; };
    const words = ['we', 'are', 'how', 'the', 'and', 'theory', 'candy', 'often', 'orion', 'quartz'];
    const condition = freeTextTermCondition(1, 2);
    for (let i = 0; i < 80; i++) {
      const term = words[draw(5)];
      const tokens = Array.from({ length: draw(20) }, () => words[draw(words.length)]);
      const body = i === 0 ? null : tokens.map(word => draw(2) ? word.toUpperCase() : word).join(' , ');
      const result = await database.query(`SELECT ${condition} AS positive,
        NOT coalesce(${condition},false) AS negative FROM
        (SELECT NULL::text AS from_name, NULL::text AS from_email, NULL::text AS subject,
          NULL::jsonb AS to_addresses, NULL::jsonb AS cc_addresses,
          NULL::tsvector AS search_vector, $3::text AS body_text, NULL::text AS id) m`, [`%${term}%`, term, body]);
      const present = body !== null && tokens.includes(term);
      // Absent body matches may be SQL NULL through nullable metadata; route negation coalesces it.
      expect(result.rows[0].positive === true, JSON.stringify({ i, term, body })).toBe(present);
      expect(result.rows[0].negative).toBe(!present);
    }
  });
});
