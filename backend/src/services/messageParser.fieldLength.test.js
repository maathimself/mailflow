import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { parseMessage, capHeaderField, MAX_HEADER_FIELD, capSubject, MAX_SUBJECT_BYTES } from './messageParser.js';

// #584: messages keeps sender names, addresses and the Message-ID in VARCHAR(500) columns. A sender
// name mis-encoded until it decoded to 546 characters made PostgreSQL reject the row, so the message
// never imported and backfill retried it every pass.
const msg = (envelope) => ({ uid: 1, envelope, flags: [] });
const longName = 'Invitation '.repeat(50);              // 550 characters
const emojiAtEdge = 'a'.repeat(MAX_HEADER_FIELD - 1) + '😀' + 'tail';

describe('capHeaderField', () => {
  it('leaves short values and non-strings alone', () => {
    expect(capHeaderField('Alice')).toBe('Alice');
    expect(capHeaderField(null)).toBeNull();
    expect(capHeaderField(undefined)).toBeUndefined();
    expect(capHeaderField('x'.repeat(MAX_HEADER_FIELD))).toHaveLength(MAX_HEADER_FIELD);
  });

  it('cuts at 500 characters without splitting a surrogate pair', () => {
    expect(capHeaderField(longName)).toBe(longName.slice(0, MAX_HEADER_FIELD));
    const cut = capHeaderField(emojiAtEdge);
    expect(cut).toBe('a'.repeat(MAX_HEADER_FIELD - 1));
    expect(cut.isWellFormed()).toBe(true);
  });
});

describe('parseMessage caps every VARCHAR(500) field', () => {
  it('a 550-character sender name, as in the report', async () => {
    const p = await parseMessage(msg({ from: [{ name: longName, address: 'invites@example.com' }] }));
    expect(p.fromName).toHaveLength(MAX_HEADER_FIELD);
    expect(p.fromEmail).toBe('invites@example.com');
  });

  it('the Message-ID, addresses and the Sender name too', async () => {
    const huge = `<${'m'.repeat(900)}@example.com>`;
    const p = await parseMessage(msg({
      messageId: huge,
      from: [{ name: 'Boss', address: `${'b'.repeat(600)}@corp.com` }],
      sender: [{ name: longName, address: `${'s'.repeat(600)}@service.io` }],
    }));
    for (const field of ['messageId', 'fromEmail', 'senderName', 'senderEmail']) {
      expect(p[field].length, field).toBeLessThanOrEqual(MAX_HEADER_FIELD);
    }
    expect(p.messageId).toBe(huge.slice(0, MAX_HEADER_FIELD));
  });
});

// #892: the subject is TEXT, but normalized_subject (derived from it) sits in a btree index, which
// refuses an entry over about 2,700 bytes. A spam subject of several KB made the insert fail, so
// the message never imported and every backfill pass retried it. Cut by UTF-8 bytes.
const bytes = s => Buffer.byteLength(s, 'utf8');
describe('capSubject (#892)', () => {
  it('leaves ordinary subjects and non-strings alone', () => {
    expect(capSubject('Quarterly numbers')).toBe('Quarterly numbers');
    expect(capSubject('')).toBe('');
    expect(capSubject(null)).toBeNull();
    const atLimit = 'x'.repeat(MAX_SUBJECT_BYTES);
    expect(capSubject(atLimit)).toBe(atLimit);
  });

  it('cuts a long subject to the byte limit, never inside a character', () => {
    expect(bytes(capSubject('s'.repeat(9000)))).toBe(MAX_SUBJECT_BYTES);
    for (const unit of ['é', '会議', '😀', 'a😀']) {
      const cut = capSubject(unit.repeat(5000));
      expect(bytes(cut), unit).toBeLessThanOrEqual(MAX_SUBJECT_BYTES);
      expect(bytes(cut), unit).toBeGreaterThan(MAX_SUBJECT_BYTES - 4);
      expect(cut.isWellFormed(), unit).toBe(true);
      expect(unit.repeat(5000).startsWith(cut), unit).toBe(true);
    }
  });

  it('parseMessage stores the capped subject', async () => {
    const p = await parseMessage(msg({ subject: 'Win '.repeat(3000), from: [{ name: 'Spam', address: 'x@spam.example' }] }));
    expect(bytes(p.subject)).toBeLessThanOrEqual(MAX_SUBJECT_BYTES);
    expect(p.subject.startsWith('Win Win')).toBe(true);
  });
});

// The columns are the point, so check against PostgreSQL itself when a database is supplied.
describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('capped fields fit the real column types', () => {
  let database;
  beforeAll(async () => {
    database = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await database.connect();
    await database.query(`CREATE TEMP TABLE m (message_id VARCHAR(500), from_name VARCHAR(500),
      from_email VARCHAR(500), sender_name VARCHAR(500), sender_email VARCHAR(500))`);
  });
  afterAll(async () => { await database?.end(); });

  it('a capped subject fits a btree index on its lowercase form; the raw one does not (#892)', async () => {
    await database.query('CREATE TEMP TABLE s (account_id uuid, subject text, normalized_subject text GENERATED ALWAYS AS (lower(subject)) STORED)');
    await database.query('CREATE INDEX ON s (account_id, normalized_subject)');
    // Random characters, so the index entry cannot be compressed under the limit.
    let raw = '';
    for (let i = 0; i < 3000; i++) raw += String.fromCodePoint(0x4e00 + ((i * 7919) % 20000));
    const id = '00000000-0000-4000-8000-000000000892';
    await database.query('INSERT INTO s (account_id, subject) VALUES ($1, $2)', [id, capSubject(raw)]);
    await expect(database.query('INSERT INTO s (account_id, subject) VALUES ($1, $2)', [id, raw]))
      .rejects.toThrow(/index row/);
  });

  it('inserts what parseMessage returns, and the raw values are what failed before', async () => {
    const p = await parseMessage(msg({
      messageId: `<${'m'.repeat(900)}@example.com>`,
      from: [{ name: emojiAtEdge, address: 'invites@example.com' }],
      sender: [{ name: longName, address: `${'s'.repeat(600)}@service.io` }],
    }));
    await database.query('INSERT INTO m VALUES ($1,$2,$3,$4,$5)',
      [p.messageId, p.fromName, p.fromEmail, p.senderName, p.senderEmail]);
    await expect(database.query('INSERT INTO m (from_name) VALUES ($1)', [longName]))
      .rejects.toThrow(/value too long for type character varying\(500\)/);
  });
});
