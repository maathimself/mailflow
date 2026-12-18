import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';

// POST /api/gtd/delegations end-to-end over the classify harness: db and the mail engine are
// stubbed, plugin storage is mocked at its module so each write can be asserted or made to fail.
vi.mock('../../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../../middleware/auth.js', () => ({
  requireAuth: (req, _res, next) => { req.session = { userId: 'u1' }; next(); },
}));
vi.mock('./gtdConfig.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, getGtdConfig: vi.fn() };
});
vi.mock('../storage.js', () => ({ put: vi.fn(), getValues: vi.fn(), listKeys: vi.fn(), deleteByPrefix: vi.fn(), del: vi.fn(), getValue: vi.fn(), listValues: vi.fn(), getBlob: vi.fn() }));

import express from 'express';
import { query } from '../../services/db.js';
import { setMailEngine } from '../mailEngine.js';
import * as storage from '../storage.js';
import { getGtdConfig, DEFAULT_GTD_FOLDERS } from './gtdConfig.js';
import gtdRoutes from './routes.js';

const engine = {
  ensureFolder: vi.fn(),
  copyMessage: vi.fn(),
  hasMessageCopy: vi.fn(),
  removeMessageCopy: vi.fn(),
  broadcast: vi.fn(),
  isLabelStore: vi.fn(),
};
setMailEngine(engine);

const ACCT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const M1 = '11111111-1111-4111-8111-111111111111';
const M2 = '22222222-2222-4222-8222-222222222222';
const M3 = '33333333-3333-4333-8333-333333333333';
const CONTACT = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Ada', email: 'ada@example.test' };
const message = (id, overrides = {}) => ({
  id, account_id: ACCT, uid: Number(id[0]) * 10, folder: 'INBOX',
  message_id: `<${id[0]}@x>`, thread_key: 'thread-1', is_read: true, ...overrides,
});
const KEY = `delegation:${ACCT}:thread-1`;

// messages: id -> row (absent = not owned). threadCopies: rows for the switch lookup. labelled:
// folders where resolveLabelCopyUid finds a copy. exact: whether removeExactLabelCopy finds its row.
let fixture;
function stub() {
  query.mockImplementation(async (sql, params) => {
    if (sql.includes('FROM messages m') && sql.includes('JOIN email_accounts')) {
      const row = fixture.messages[params[0]];
      return { rows: row ? [row] : [] };
    }
    if (sql.startsWith('SELECT * FROM email_accounts')) return { rows: [{ id: ACCT, user_id: 'u1', folder_mappings: {} }] };
    if (sql.includes('thread_key = ANY($2::text[])')) return { rows: fixture.threadCopies };
    if (sql.startsWith('SELECT DISTINCT folder FROM messages')) return { rows: [] };
    if (sql.includes('message_id = $4')) return { rows: fixture.exact ? [{ uid: params[2] }] : [] };
    if (sql.startsWith('SELECT uid FROM messages')) return { rows: fixture.labelled.includes(params[1]) ? [{ uid: 900 }] : [] };
    return { rows: [] };
  });
}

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
  Object.values(engine).forEach(fn => fn.mockReset());
  Object.values(storage).forEach(fn => fn.mockReset());
  getGtdConfig.mockReset();
  getGtdConfig.mockResolvedValue({ enabled: true, folders: DEFAULT_GTD_FOLDERS });
  engine.copyMessage.mockResolvedValue(77);
  engine.hasMessageCopy.mockResolvedValue(true);
  engine.isLabelStore.mockReturnValue(false);
  storage.put.mockResolvedValue();
  fixture = { messages: { [M1]: message(M1), [M2]: message(M2) }, threadCopies: [], labelled: [], exact: true };
  stub();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const delegate = body => fetch(`${base}/api/gtd/delegations`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const results = async res => (await res.json()).results;

describe('POST /api/gtd/delegations — validation', () => {
  const many = n => Array.from({ length: n }, (_, i) => `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`);
  it.each([
    ['no ids', { messageIds: [], contact: null }],
    ['101 ids', { messageIds: many(101), contact: null }],
    ['a bad id', { messageIds: ['bad'], contact: null }],
    ['a missing contact', { messageIds: [M1] }],
    ['a contact without an id', { messageIds: [M1], contact: { name: 'Ada', email: null } }],
  ])('rejects %s with 400 before any lookup', async (_, body) => {
    const res = await delegate(body);
    expect(res.status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('POST /api/gtd/delegations', () => {
  it('names the account and thread in a successful result', async () => {
    const [item] = await results(await delegate({ messageIds: [M1], contact: CONTACT }));
    expect(item).toMatchObject({ ok: true, accountId: ACCT, threadKey: 'thread-1' });
  });

  it('returns an undo token for a new copy with a known uid', async () => {
    const [item] = await results(await delegate({ messageIds: [M1], contact: CONTACT }));
    expect(item.undoToken).toEqual({ messageId: M1, state: 'delegated', folder: 'Delegated', uid: 77 });
  });

  it('returns no undo token for a state switch', async () => {
    fixture.threadCopies = [message(M1, { folder: 'Todo', uid: 5 })];
    const [item] = await results(await delegate({ messageIds: [M1], contact: CONTACT }));
    expect(item.undoToken).toBeNull();
  });

  it('returns no undo token when the new copy uid is unknown', async () => {
    engine.copyMessage.mockResolvedValueOnce(null);
    const [item] = await results(await delegate({ messageIds: [M1], contact: CONTACT }));
    expect(item.undoToken).toBeNull();
  });

  it('returns one result for each repeated message id', async () => {
    const items = await results(await delegate({ messageIds: [M1, M1], contact: CONTACT }));
    expect(items.map(item => item.messageId)).toEqual([M1, M1]);
  });

  it('saves each message on its own and reports a per-item error for the one that fails', async () => {
    const res = await delegate({ messageIds: [M1, M3, M2], contact: CONTACT });
    expect(res.status).toBe(200);
    const items = await results(res);
    expect(items.map(item => [item.messageId, item.ok, item.error])).toEqual([
      [M1, true, undefined], [M3, false, 'not_found'], [M2, true, undefined],
    ]);
    expect(items[0].delegation).toEqual({ contact: CONTACT, delegatedAt: expect.any(String) });
    // Two messages of one thread write the same key twice.
    expect(storage.put.mock.calls.map(([plugin, key]) => [plugin, key])).toEqual([['gtd', KEY], ['gtd', KEY]]);
    expect(storage.put.mock.calls[0][2]).toEqual({ value: { version: 1, contact: CONTACT, delegatedAt: items[0].delegation.delegatedAt }, ownerId: 'u1' });
  });

  it('copies nothing on a retry that finds the label and rewrites the record', async () => {
    fixture.labelled = ['Delegated'];
    const items = await results(await delegate({ messageIds: [M1], contact: CONTACT }));
    expect(items[0].ok).toBe(true);
    expect(items[0].undoToken).toBeNull();
    expect(engine.copyMessage).not.toHaveBeenCalled();
    expect(storage.put).toHaveBeenCalledWith('gtd', KEY, expect.objectContaining({ ownerId: 'u1' }));
  });

  it('stores a delegation to nobody with contact null', async () => {
    const items = await results(await delegate({ messageIds: [M1], contact: null }));
    expect(items[0]).toEqual({ messageId: M1, accountId: ACCT, threadKey: 'thread-1', ok: true, delegation: { contact: null, delegatedAt: expect.any(String) }, sourceRemoved: false, undoToken: { messageId: M1, state: 'delegated', folder: 'Delegated', uid: 77 } });
    expect(storage.put.mock.calls[0][2].value).toEqual({ version: 1, contact: null, delegatedAt: items[0].delegation.delegatedAt });
  });

  it('reports not_enabled when GTD is off for the account', async () => {
    getGtdConfig.mockResolvedValue({ enabled: false, folders: DEFAULT_GTD_FOLDERS });
    const items = await results(await delegate({ messageIds: [M1], contact: CONTACT }));
    expect(items[0]).toEqual({ messageId: M1, ok: false, error: 'not_enabled' });
    expect(engine.copyMessage).not.toHaveBeenCalled();
  });

  it('reports failed when the copy throws, and changed when an old label named another message', async () => {
    engine.copyMessage.mockRejectedValueOnce(new Error('imap down'));
    expect((await results(await delegate({ messageIds: [M1], contact: CONTACT })))[0]).toEqual({ messageId: M1, ok: false, error: 'failed' });
    fixture.threadCopies = [{ ...message(M2), folder: 'Todo', uid: 5 }];
    engine.removeMessageCopy.mockRejectedValueOnce(Object.assign(new Error('changed'), { copyChanged: true }));
    expect((await results(await delegate({ messageIds: [M1], contact: CONTACT })))[0]).toEqual({ messageId: M1, ok: false, error: 'changed' });
    // The record was stored before the old-label removal reported changed.
    expect(storage.put).toHaveBeenCalledTimes(1);
  });

  it('removes the exact copy it made when saving fails after a UIDPLUS copy', async () => {
    storage.put.mockRejectedValueOnce(new Error('db down'));
    const items = await results(await delegate({ messageIds: [M1], contact: CONTACT }));
    expect(items[0]).toEqual({ messageId: M1, ok: false, error: 'save_failed', rolledBack: true });
    expect(engine.removeMessageCopy).toHaveBeenCalledWith(ACCT, 77, 'Delegated');
  });

  it('says whether a switch removed the selected message\'s own copy', async () => {
    fixture.messages[M1] = message(M1, { folder: 'Todo', uid: 5 });
    fixture.threadCopies = [{ ...message(M1), folder: 'Todo', uid: 5 }];
    const [selected] = await results(await delegate({ messageIds: [M1], contact: CONTACT }));
    expect(selected).toMatchObject({ messageId: M1, ok: true, sourceRemoved: true });
    fixture.messages[M1] = message(M1);
    fixture.threadCopies = [{ ...message(M2), folder: 'Todo', uid: 6 }];
    const [sibling] = await results(await delegate({ messageIds: [M1], contact: CONTACT }));
    expect(sibling).toMatchObject({ messageId: M1, ok: true, sourceRemoved: false });
  });

  it('keeps the old state and rolls back the new copy when saving fails during a switch', async () => {
    fixture.threadCopies = [{ ...message(M1), folder: 'Todo', uid: 5 }];
    storage.put.mockRejectedValueOnce(new Error('db down'));
    const items = await results(await delegate({ messageIds: [M1], contact: CONTACT }));
    expect(items[0]).toEqual({ messageId: M1, ok: false, error: 'save_failed', rolledBack: true });
    expect(engine.removeMessageCopy.mock.calls).toEqual([[ACCT, 77, 'Delegated']]);
  });

  it('rolls back every new copy when saving fails during a multi-message switch', async () => {
    fixture.threadCopies = [
      message(M2, { folder: 'Todo', uid: 5 }),
      message(M3, { folder: 'Watch', uid: 6 }),
    ];
    engine.copyMessage.mockResolvedValueOnce(77).mockResolvedValueOnce(78).mockResolvedValueOnce(79);
    storage.put.mockRejectedValueOnce(new Error('db down'));
    const items = await results(await delegate({ messageIds: [M1], contact: CONTACT }));
    expect(items[0]).toEqual({ messageId: M1, ok: false, error: 'save_failed', rolledBack: true });
    expect(engine.removeMessageCopy.mock.calls).toEqual([
      [ACCT, 77, 'Delegated'], [ACCT, 78, 'Delegated'], [ACCT, 79, 'Delegated'],
    ]);
  });

  it('continues rollback after a removal fails and reports the partial rollback', async () => {
    fixture.threadCopies = [message(M2, { folder: 'Todo', uid: 5 }), message(M3, { folder: 'Watch', uid: 6 })];
    engine.copyMessage.mockResolvedValueOnce(77).mockResolvedValueOnce(78).mockResolvedValueOnce(79);
    engine.removeMessageCopy.mockRejectedValueOnce(new Error('imap down'));
    storage.put.mockRejectedValueOnce(new Error('db down'));
    const items = await results(await delegate({ messageIds: [M1], contact: CONTACT }));
    expect(items[0]).toEqual({ messageId: M1, ok: false, error: 'save_failed', rolledBack: false });
    expect(engine.removeMessageCopy.mock.calls).toEqual([
      [ACCT, 77, 'Delegated'], [ACCT, 78, 'Delegated'], [ACCT, 79, 'Delegated'],
    ]);
  });

  it('removes known copies but reports a partial rollback when another uid is unknown', async () => {
    fixture.threadCopies = [message(M2, { folder: 'Todo', uid: 5 })];
    engine.copyMessage.mockResolvedValueOnce(77).mockResolvedValueOnce(null);
    storage.put.mockRejectedValueOnce(new Error('db down'));
    const items = await results(await delegate({ messageIds: [M1], contact: CONTACT }));
    expect(items[0]).toEqual({ messageId: M1, ok: false, error: 'save_failed', rolledBack: false });
    expect(engine.removeMessageCopy.mock.calls).toEqual([[ACCT, 77, 'Delegated']]);
  });

  it('removes nothing when saving fails after a copy with no uid', async () => {
    engine.copyMessage.mockResolvedValueOnce(null);
    storage.put.mockRejectedValueOnce(new Error('db down'));
    const items = await results(await delegate({ messageIds: [M1], contact: CONTACT }));
    expect(items[0]).toEqual({ messageId: M1, ok: false, error: 'save_failed', rolledBack: false });
    expect(engine.removeMessageCopy).not.toHaveBeenCalled();
  });

  it('reports rolledBack false when the rollback finds no copy to remove', async () => {
    fixture.exact = false;
    storage.put.mockRejectedValueOnce(new Error('db down'));
    const items = await results(await delegate({ messageIds: [M1], contact: CONTACT }));
    expect(items[0]).toEqual({ messageId: M1, ok: false, error: 'save_failed', rolledBack: false });
    expect(engine.removeMessageCopy).not.toHaveBeenCalled();
  });

  it('reports rolledBack false when the rollback itself throws', async () => {
    storage.put.mockRejectedValueOnce(new Error('db down'));
    engine.removeMessageCopy.mockRejectedValueOnce(new Error('imap down'));
    const items = await results(await delegate({ messageIds: [M1], contact: CONTACT }));
    expect(items[0]).toEqual({ messageId: M1, ok: false, error: 'save_failed', rolledBack: false });
  });

  it.each([
    ['a thread key over 255 characters', { thread_key: 't'.repeat(300) }],
    ['no Message-ID', { message_id: null }],
  ])('refuses a person for a message with %s before any copy', async (_, overrides) => {
    fixture.messages[M1] = message(M1, overrides);
    const items = await results(await delegate({ messageIds: [M1], contact: CONTACT }));
    expect(items[0]).toEqual({ messageId: M1, ok: false, error: 'unsupported' });
    expect(engine.copyMessage).not.toHaveBeenCalled();
    expect(storage.put).not.toHaveBeenCalled();
  });

  it.each([
    ['a thread key over 255 characters', { thread_key: 't'.repeat(300) }],
    ['no Message-ID', { message_id: null }],
  ])('labels a message with %s for nobody and stores nothing', async (_, overrides) => {
    fixture.messages[M1] = message(M1, overrides);
    const items = await results(await delegate({ messageIds: [M1], contact: null }));
    expect(items[0]).toEqual({ messageId: M1, accountId: ACCT, threadKey: overrides.thread_key ?? 'thread-1', ok: true, delegation: null, sourceRemoved: false, undoToken: overrides.message_id === null ? null : { messageId: M1, state: 'delegated', folder: 'Delegated', uid: 77 } });
    expect(engine.copyMessage).toHaveBeenCalledWith(ACCT, 10, 'INBOX', 'Delegated');
    expect(storage.put).not.toHaveBeenCalled();
  });

  it('broadcasts one section refresh after a batch that saved, and none after a batch of failures', async () => {
    await delegate({ messageIds: [M1, M2], contact: CONTACT });
    const refreshes = () => engine.broadcast.mock.calls.filter(([, user]) => user === 'u1');
    // The copy hook is not registered here, so every broadcast comes from the route.
    expect(refreshes()).toEqual([[{ type: 'gtd_sections_updated', accountId: ACCT }, 'u1']]);
    engine.broadcast.mockReset();
    await delegate({ messageIds: [M3], contact: CONTACT });
    expect(engine.broadcast).not.toHaveBeenCalled();
  });
});
