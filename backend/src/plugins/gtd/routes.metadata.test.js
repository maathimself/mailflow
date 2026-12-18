import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';

vi.mock('../../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../../middleware/auth.js', () => ({
  requireAuth: (req, _res, next) => { req.session = { userId: 'u1' }; next(); },
}));
vi.mock('./gtdConfig.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, getGtdConfig: vi.fn() };
});

import express from 'express';
import { query } from '../../services/db.js';
import { getGtdConfig, DEFAULT_GTD_FOLDERS } from './gtdConfig.js';
import gtdRoutes from './routes.js';

const ACCOUNT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const M1 = '11111111-1111-4111-8111-111111111111';
const M2 = '22222222-2222-4222-8222-222222222222';
let server;
let base;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/gtd', gtdRoutes);
  await new Promise(resolve => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => new Promise(resolve => server.close(resolve)));

beforeEach(() => {
  query.mockReset();
  getGtdConfig.mockReset();
  getGtdConfig.mockResolvedValue({ enabled: true, folders: DEFAULT_GTD_FOLDERS });
  query.mockImplementation(async sql => {
    if (sql.startsWith('SELECT * FROM email_accounts')) return { rows: [{ id: ACCOUNT, user_id: 'u1' }] };
    if (sql.includes('FROM messages target')) return { rows: [
      { message_id: M1, thread_key: 'thread-1', folder: 'Watch', date: new Date('2026-07-01T00:00:00.000Z') },
      { message_id: M1, thread_key: 'thread-1', folder: 'Todo', date: new Date('2026-08-01T00:00:00.000Z') },
      { message_id: M2, thread_key: 'thread-2', folder: 'Reference', date: null },
    ] };
    return { rows: [] };
  });
});

const metadata = body => fetch(`${base}/api/gtd/metadata`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

describe('POST /api/gtd/metadata', () => {
  it.each([
    { accountId: 'bad', messageIds: [M1] },
    { accountId: [ACCOUNT], messageIds: [M1] },
    { accountId: ACCOUNT, messageIds: [] },
    { accountId: ACCOUNT, messageIds: ['bad'] },
    { accountId: ACCOUNT, messageIds: Array.from({ length: 101 }, (_, i) => `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`) },
  ])('rejects malformed or unbounded input before capability calls', async body => {
    const res = await metadata(body);
    expect(res.status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('returns 404 when the account is not owned by the session user', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const res = await metadata({ accountId: ACCOUNT, messageIds: [M1] });
    expect(res.status).toBe(404);
  });

  it('returns no metadata when GTD is disabled without reading label copies', async () => {
    getGtdConfig.mockResolvedValueOnce({ enabled: false, folders: DEFAULT_GTD_FOLDERS });
    const res = await metadata({ accountId: ACCOUNT, messageIds: [M1] });
    expect(await res.json()).toEqual({ messages: {} });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('deduplicates ids and returns canonical states with per-state and oldest dates', async () => {
    const res = await metadata({ accountId: ACCOUNT, messageIds: [M1, M1, M2] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messages: {
      [M1]: {
        states: ['todo', 'watch'],
        dates: { todo: '2026-08-01T00:00:00.000Z', watch: '2026-07-01T00:00:00.000Z' },
        date: '2026-07-01T00:00:00.000Z',
        delegation: null,
      },
      [M2]: { states: ['reference'], dates: { reference: null }, date: null, delegation: null },
    } });
    const labelCall = query.mock.calls.find(([sql]) => sql.includes('FROM messages target'));
    expect(labelCall[1][1]).toEqual([M1, M2]);
  });

  it('honors configured folder overrides', async () => {
    getGtdConfig.mockResolvedValueOnce({
      enabled: true,
      folders: { ...DEFAULT_GTD_FOLDERS, todo: 'Next Actions' },
    });
    query.mockImplementation(async sql => {
      if (sql.startsWith('SELECT * FROM email_accounts')) return { rows: [{ id: ACCOUNT, user_id: 'u1' }] };
      if (sql.includes('FROM messages target')) return { rows: [
        { message_id: M1, thread_key: 'thread-1', folder: 'Next Actions', date: new Date('2026-08-02T00:00:00.000Z') },
      ] };
      return { rows: [] };
    });
    const res = await metadata({ accountId: ACCOUNT, messageIds: [M1] });
    expect((await res.json()).messages[M1].states).toEqual(['todo']);
  });
  it('keeps every state when legacy folder fallback maps two states to one label', async () => {
    getGtdConfig.mockResolvedValueOnce({ enabled: true, folders: { ...DEFAULT_GTD_FOLDERS, watch: 'Todo' } });
    const res = await metadata({ accountId: ACCOUNT, messageIds: [M1] });
    const entry = (await res.json()).messages[M1];
    expect(entry.states).toEqual(['todo', 'watch']);
    expect(entry.dates).toEqual({ todo: '2026-08-01T00:00:00.000Z', watch: '2026-08-01T00:00:00.000Z' });
  });

  it('returns each delegated row\'s person from one storage read, and null for the rest', async () => {
    const contact = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Ada', email: null };
    const M3 = '33333333-3333-4333-8333-333333333333';
    query.mockImplementation(async sql => {
      if (sql.startsWith('SELECT * FROM email_accounts')) return { rows: [{ id: ACCOUNT, user_id: 'u1' }] };
      if (sql.includes('FROM messages target')) return { rows: [
        { message_id: M1, thread_key: 'thread-1', folder: 'Delegated', date: null },
        { message_id: M2, thread_key: 'thread-2', folder: 'Todo', date: null },
        { message_id: M3, thread_key: 'thread-3', folder: 'Delegated', date: null },
      ] };
      if (sql.includes('FROM plugin_data')) return { rows: [
        { key: `delegation:${ACCOUNT}:thread-1`, owner_id: 'u1', value: { version: 1, contact, delegatedAt: '2026-11-01T00:00:00.000Z' } },
        { key: `delegation:${ACCOUNT}:thread-3`, owner_id: 'someone-else', value: { version: 1, contact, delegatedAt: '2026-11-01T00:00:00.000Z' } },
      ] };
      return { rows: [] };
    });
    const { messages } = await (await metadata({ accountId: ACCOUNT, messageIds: [M1, M2, M3] })).json();
    expect(messages[M1].delegation).toEqual({ contact, delegatedAt: '2026-11-01T00:00:00.000Z' });
    expect(messages[M2].delegation).toBeNull();
    expect(messages[M3].delegation).toBeNull();
    const reads = query.mock.calls.filter(([sql]) => sql.includes('FROM plugin_data'));
    expect(reads).toHaveLength(1);
    expect(reads[0][1]).toEqual(['gtd', [`delegation:${ACCOUNT}:thread-1`, `delegation:${ACCOUNT}:thread-3`]]);
  });

  it.each([['newer', 2], ['missing', undefined]])('does not interpret a delegation with a %s version', async (_, version) => {
    query.mockImplementation(async sql => {
      if (sql.startsWith('SELECT * FROM email_accounts')) return { rows: [{ id: ACCOUNT, user_id: 'u1' }] };
      if (sql.includes('FROM messages target')) return { rows: [{ message_id: M1, thread_key: 'thread-1', folder: 'Delegated', date: null }] };
      if (sql.includes('FROM plugin_data')) return { rows: [{ key: `delegation:${ACCOUNT}:thread-1`, owner_id: 'u1', value: { ...(version === undefined ? {} : { version }), contact: { name: 'Ada' } } }] };
      return { rows: [] };
    });
    const { messages } = await (await metadata({ accountId: ACCOUNT, messageIds: [M1] })).json();
    expect(messages[M1].delegation).toBeNull();
  });

  it('reads no delegation when no row is delegated', async () => {
    await metadata({ accountId: ACCOUNT, messageIds: [M1, M2] });
    expect(query.mock.calls.some(([sql]) => sql.includes('FROM plugin_data'))).toBe(false);
  });
});
