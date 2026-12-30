import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../api.js', async () => ({
  UUID_RE: (await import('../../utils/uuid.js')).UUID_RE,
  storage: { listKeys: vi.fn(), getValues: vi.fn(), put: vi.fn(), del: vi.fn() },
  logger: { debug: vi.fn(), info: vi.fn() },
  folderCacheMatchesServer: vi.fn(),
  getThreadKeysInFolders: vi.fn(),
  getThreadKeysForMessageIdHeaders: vi.fn(),
  getMessagesByThreadKeys: vi.fn(),
}));

import { storage, folderCacheMatchesServer, getThreadKeysInFolders, getThreadKeysForMessageIdHeaders, getMessagesByThreadKeys } from '../api.js';
import { parseContact, clearUndelegated, sweepDelegations } from './delegations.js';

const ACCT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const account = { id: ACCT, user_id: 'u1' };
const key = threadKey => `delegation:${ACCT}:${threadKey}`;
const SYNC_STARTED = Date.parse('2026-12-01T12:00:00.000Z');
const OLD = '2026-12-01T11:00:00.000Z';
const NEW = '2026-12-01T12:00:01.000Z';
const record = (threadKey, delegatedAt = OLD) => ({ key: key(threadKey), owner_id: 'u1', value: { version: 1, contact: null, delegatedAt } });

// records: the stored records. live: thread keys in the Delegated folder. rows: messages by thread
// key for the rename lookup, each { message_id, thread_key }.
function stub({ records = [], live = [], rows = [] }) {
  folderCacheMatchesServer.mockResolvedValue(true);
  storage.listKeys.mockResolvedValue(records.map(r => r.key));
  storage.getValues.mockImplementation(async (_, keys) => records.filter(r => keys.includes(r.key)));
  getThreadKeysInFolders.mockResolvedValue(live);
  getThreadKeysForMessageIdHeaders.mockImplementation(async (_, ids) => [...new Set(rows.filter(r => ids.includes(r.message_id)).map(r => r.thread_key))]);
  getMessagesByThreadKeys.mockImplementation(async (_, keys) => rows.filter(r => keys.includes(r.thread_key)).map(r => ({ folder: 'Delegated', ...r })));
}

beforeEach(() => {
  vi.clearAllMocks();
  storage.put.mockResolvedValue();
  storage.del.mockResolvedValue();
});
afterEach(() => vi.restoreAllMocks());

const deletedKeys = () => storage.del.mock.calls.map(([, k]) => k);

describe('sweepDelegations', () => {
  it('does nothing when the Delegated folder cache does not match the server', async () => {
    stub({ records: [record('gone')] });
    folderCacheMatchesServer.mockResolvedValue(false);
    await sweepDelegations(account, 'Delegated', SYNC_STARTED);
    expect(folderCacheMatchesServer).toHaveBeenCalledWith(ACCT, 'Delegated');
    expect(storage.listKeys).not.toHaveBeenCalled();
    expect(storage.del).not.toHaveBeenCalled();
  });

  it('lists the owner\'s keys and deletes old orphans, keeping live, recent ones', async () => {
    stub({
      records: [record('gone'), record('recent', NEW), record('live'), record('unreadable', 'not a date'), { ...record('future'), value: { version: 2, delegatedAt: OLD } }, { ...record('unversioned'), value: { delegatedAt: OLD } }],
      live: ['live'],
    });
    await sweepDelegations(account, 'Delegated', SYNC_STARTED);
    expect(storage.listKeys).toHaveBeenCalledWith('gtd', `delegation:${ACCT}:`, 'u1');
    expect(deletedKeys().sort()).toEqual([key('gone')]);
    expect(storage.put).not.toHaveBeenCalled();
  });

  it('moves a record whose thread key sync rewrote, reading every record in one call', async () => {
    stub({
      records: [record('<child@x>')],
      live: ['<root@x>'],
      rows: [{ message_id: '<child@x>', thread_key: '<root@x>' }, { message_id: '<root@x>', thread_key: '<root@x>' }],
    });
    await sweepDelegations(account, 'Delegated', SYNC_STARTED);
    expect(storage.getValues).toHaveBeenCalledTimes(1);
    expect(storage.getValues).toHaveBeenCalledWith('gtd', [key('<child@x>'), key('<root@x>')]);
    expect(storage.put).toHaveBeenCalledWith('gtd', key('<root@x>'), { value: record('<child@x>').value, ownerId: 'u1' });
    expect(deletedKeys()).toEqual([key('<child@x>')]);
  });

  it('does not overwrite a record already at the new key', async () => {
    stub({
      records: [record('<child@x>'), record('<root@x>', '2026-11-01T00:00:00.000Z')],
      live: ['<root@x>'],
      rows: [{ message_id: '<child@x>', thread_key: '<root@x>' }],
    });
    await sweepDelegations(account, 'Delegated', SYNC_STARTED);
    expect(storage.put).not.toHaveBeenCalled();
    expect(deletedKeys()).toEqual([key('<child@x>')]);
  });

  it('deletes, not moves, an orphan whose new key would be over 255 characters', async () => {
    const long = `<${'r'.repeat(300)}@x>`;
    stub({ records: [record('<child@x>')], live: [long], rows: [{ message_id: '<child@x>', thread_key: long }] });
    await sweepDelegations(account, 'Delegated', SYNC_STARTED);
    expect(storage.put).not.toHaveBeenCalled();
    expect(deletedKeys()).toEqual([key('<child@x>')]);
  });

  it('deletes an orphan whose key now names a thread outside the folder', async () => {
    stub({ records: [record('<child@x>')], live: [], rows: [{ message_id: '<child@x>', thread_key: '<elsewhere@x>' }] });
    await sweepDelegations(account, 'Delegated', SYNC_STARTED);
    expect(getMessagesByThreadKeys).not.toHaveBeenCalled();
    expect(storage.put).not.toHaveBeenCalled();
    expect(deletedKeys()).toEqual([key('<child@x>')]);
  });

  it('goes on with the other orphans when one move fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub({
      records: [record('<child@x>'), record('gone')],
      live: ['<root@x>'],
      rows: [{ message_id: '<child@x>', thread_key: '<root@x>' }],
    });
    storage.put.mockRejectedValueOnce(new Error('db down'));
    await sweepDelegations(account, 'Delegated', SYNC_STARTED);
    expect(deletedKeys()).toEqual([key('gone')]);
    expect(warn).toHaveBeenCalledWith(`GTD delegation sweep failed for ${ACCT}:`, 'db down');
  });
});

describe('clearUndelegated', () => {
  it('deletes the record of a thread with no row left in the folder and keeps one that has a row', async () => {
    stub({ records: [record('gone'), record('kept')] });
    getMessagesByThreadKeys.mockResolvedValue([
      { thread_key: 'kept', folder: 'Delegated' },
      { thread_key: 'gone', folder: 'INBOX' },
    ]);
    await clearUndelegated(account, 'Delegated', ['kept', 'gone']);
    expect(getMessagesByThreadKeys).toHaveBeenCalledWith(ACCT, ['kept', 'gone']);
    expect(deletedKeys()).toEqual([key('gone')]);
    expect(storage.del).not.toHaveBeenCalledWith('gtd', key('kept'));
  });
  it('keeps records in an unknown format or with an unreadable timestamp', async () => {
    stub({ records: [{ ...record('future'), value: { version: 2, delegatedAt: OLD } }, { ...record('unversioned'), value: { delegatedAt: OLD } }, record('bad', 'bad')] });
    await clearUndelegated(account, 'Delegated', ['future', 'unversioned', 'bad']);
    expect(deletedKeys()).toEqual([]);
  });

});

describe('parseContact', () => {
  const id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  it.each([
    { name: 'Ada', email: null }, { id: 'x', name: 'Ada' },
    { id, name: '  ', email: null }, { id, name: 5 },
    { id, name: 'a'.repeat(256) }, { id, email: 'a'.repeat(321) }, [],
  ])('rejects invalid contact %j', value => { expect(parseContact(value)).toBeUndefined(); });
  it('trims the contact', () => {
    expect(parseContact({ id, name: '  Ada ', email: '' })).toEqual({ id, name: 'Ada', email: null });
  });
});
