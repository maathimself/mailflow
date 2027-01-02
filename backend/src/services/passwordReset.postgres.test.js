import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

// Emailed credentials against a real server: what locks do cannot be seen with mocked queries.
const boundary = vi.hoisted(() => ({ pool: null }));
vi.mock('./db.js', () => ({
  query: (text, params) => boundary.pool.query(text, params),
  withTransaction: async (fn) => {
    const client = await boundary.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
  },
}));
import { withTransaction } from './db.js';
import { newResetLink, saveResetLink } from './passwordReset.js';
import { newSignInCode, storeSignInCode } from './signInCodes.js';

describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('emailed credentials and a changing account', () => {
  const dbName = `mf_password_reset_${process.pid}_${Date.now()}`;
  const ID = '11111111-1111-4111-8111-111111111111';
  let admin;
  beforeAll(async () => {
    admin = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(process.env.MAILFLOW_TEST_DATABASE_URL);
    url.pathname = `/${dbName}`;
    boundary.pool = new pg.Pool({ connectionString: url.toString(), max: 8 });
    await boundary.pool.query(`
      CREATE TABLE users (id uuid PRIMARY KEY, recovery_email text, password_hash text);
      CREATE TABLE password_reset_tokens (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash varchar(64) NOT NULL UNIQUE, expires_at timestamptz NOT NULL);
      CREATE TABLE email_otp_tokens (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash text NOT NULL, expires_at timestamptz NOT NULL, used_at timestamptz)`);
  });
  afterAll(async () => {
    await boundary.pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin?.end();
  });
  beforeEach(async () => {
    await boundary.pool.query('TRUNCATE users CASCADE');
    await boundary.pool.query("INSERT INTO users VALUES ($1, 'old@example.com', 'hash')", [ID]);
  });
  const count = async table => (await boundary.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
  // As routes/auth.js does: the user first, then what was sent.
  const changeRecovery = to => withTransaction(async client => {
    await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [ID]);
    await client.query('UPDATE users SET recovery_email = $1 WHERE id = $2', [to, ID]);
    await client.query('DELETE FROM password_reset_tokens WHERE user_id = $1', [ID]);
    await client.query('DELETE FROM email_otp_tokens WHERE user_id = $1', [ID]);
  });

  it('never deadlocks with an account change, and leaves one link and one code at most', async () => {
    for (let round = 0; round < 15; round++) {
      await Promise.all(Array.from({ length: 6 }, (_, i) => [
        saveResetLink(ID, newResetLink()), storeSignInCode(ID, newSignInCode()), i % 3 ? null : changeRecovery('old@example.com'),
      ]).flat());
      expect(await count('password_reset_tokens')).toBeLessThanOrEqual(1);
      expect(await count('email_otp_tokens')).toBeLessThanOrEqual(1);
    }
  });

  it('drops what was sent to an address, or for a password, replaced while it was on its way', async () => {
    const sentFor = { recovery_email: 'old@example.com', password_hash: 'hash' };
    expect(await saveResetLink(ID, newResetLink(), sentFor)).toBe(true);
    await changeRecovery('new@example.com');
    expect(await saveResetLink(ID, newResetLink(), sentFor)).toBe(false);
    expect(await storeSignInCode(ID, newSignInCode(), sentFor)).toBe(false);
    expect([await count('password_reset_tokens'), await count('email_otp_tokens')]).toEqual([0, 0]);
    await boundary.pool.query("UPDATE users SET password_hash = 'newer'");
    expect(await saveResetLink(ID, newResetLink(), { ...sentFor, recovery_email: 'new@example.com' })).toBe(false);
    expect(await storeSignInCode(ID, newSignInCode(), { ...sentFor, recovery_email: 'new@example.com' })).toBe(false);
    expect(await storeSignInCode(ID, newSignInCode(), { recovery_email: 'new@example.com', password_hash: 'newer' })).toBe(true);
  });
});
